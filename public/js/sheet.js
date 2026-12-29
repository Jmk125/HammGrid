import * as pdfjsLib from '/vendor/pdfjs/pdf.min.mjs';
import { initMarkups, parseFeetInches } from '/js/markups.js';
import {
  getCachedAsset,
  getCachedSheets,
  updateCachedSheetMetadata,
  getCachedTakeoffItems,
  getCachedTakeoffAssemblies,
  getCachedTakeoffInstancesForSheet,
  putPaneImage,
  getPaneImage,
  deletePaneImage,
  cacheSheetLinks,
  getCachedSheetLinks,
  cachePinImage,
  getCachedPinImage,
} from '/js/offline-store.js';
import { createPinnedDetails } from '/js/pinnedDetails.js';
import { renderShell, setPageTitle, openModal, closeModal, showToast, promptModal, confirmModal } from '/js/shell.js';
import { setupZoomPan as setupSharedZoomPan } from '/js/zoomPan.js';
import { setupAdvancedFields, wireNamePreview } from '/js/takeoffAdvancedFields.js';
import { bindRuleColor, parseColorRule, templateSwatchStyle } from '/js/takeoffColorRuleUI.js';
import { getDefaultTakeoffFolderId, setDefaultTakeoffFolderId } from '/js/takeoffDefaultFolder.js';
import { createScalePrompt, recentScales, rememberScale } from '/js/scalePrompt.js';
import { computeTakeoffOutput, parseTakeoffProperties, resolveTakeoffName } from '/js/takeoffFormula.js';
import { openFragmentPicker } from '/js/fragmentPicker.js';
import { resolvePaneOrder } from '/js/paneOrder.js';
import { createEarthwork } from '/js/earthwork.js';
import { computeOmitHoles } from '/js/takeoffOmit.js';
import { createTakeoffHistory } from '/js/takeoffHistory.js';
import { createSheetFind } from '/js/sheetFind.js';
import { createScheduleTool } from '/js/schedule.js';
import { createAlternates } from '/js/takeoffAlternates.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';

const RENDER_SCALE = 2.5; // PDF points -> canvas pixels, for normal-sized sheets
// Large-format sheets (ARCH E1/E and bigger, common for full-building or
// civil/site plans) would otherwise render at 8000-16000+ px per side at
// RENDER_SCALE - a canvas that large is exactly the kind of thing that
// silently fails (blank canvas, or only partially painted) on memory-
// constrained browsers, especially iPad Safari, which is the actual
// field-use target per CLAUDE.md. Cap the longest side instead of always
// multiplying blindly, same pattern already used server-side for OCR
// rendering (see pyproc/ocr_region.py) after that exact failure mode hit a
// large sheet there too.
const MAX_RENDER_PX = 6000;
// Composite sheets get a higher ceiling than an ordinary uploaded sheet: the
// 6000px cap above exists because an ordinary sheet is one giant scanned
// raster page, where "large page" and "large amount of raster data" are the
// same thing. A composite isn't - compose.py already resolutions each
// fragment independently (RENDER_SCALE, capped per-fragment - see its own
// module docstring on why a shared canvas-wide budget was the wrong model),
// so the PDF page itself stays a handful of moderate embedded images
// regardless of how large the page is. Capping composites at the SAME 6000px
// as an ordinary sheet was throwing away resolution PDF.js already had to
// work with the instant the page grew past ~33in (2400pt) - which the
// default blank-canvas floor (44in/3168pt, see compositePipeline.js) already
// does - producing exactly the "sharp while editing, blurry once flattened"
// mismatch this constant fixes: editing shows each fragment's own preview
// asset at full RENDER_SCALE, and this lets the flattened page's client-side
// render reach that same RENDER_SCALE instead of silently downscaling below
// it. Still bounded, just to a size no realistic composite should exceed.
const MAX_RENDER_PX_COMPOSITE = 9000;
let currentRenderScale = RENDER_SCALE; // set per-render below; measurement math must use this, not the constant, once large sheets scale it down

const params = new URLSearchParams(window.location.search);
const projectId = params.get('projectId');
const sheetId = params.get('sheetId');
const flagIdParam = params.get('flagId');
// Set only when this sheet was opened FROM a "View Multiple" combined view
// (see viewer.js/flags.js appending it to their sheet.html links) - passed
// through to renderShell so the sidebar's Sheets/Documents/Flags links
// return to that combined view instead of this sheet's own single project.
const combinedProjectIds = params.get('combinedProjectIds');

// Every same-tab sheet.html -> sheet.html jump within this file (tab strip,
// prev/next, sheet-links, composite fragment jump) stays within this same
// project, so it just needs combinedProjectIds carried along unchanged -
// otherwise the very first "next sheet" click after arriving from a
// combined view would silently drop back to single-project mode.
function sheetUrl(targetSheetId) {
  const url = `/sheet.html?projectId=${encodeURIComponent(projectId)}&sheetId=${encodeURIComponent(targetSheetId)}`;
  return combinedProjectIds ? `${url}&combinedProjectIds=${encodeURIComponent(combinedProjectIds)}` : url;
}

let markupsController = null;
let currentSheet = null;
let sheetLinkLoadToken = 0;
let currentUserId = null; // cached link data is only trusted for the user it was saved for
const pinnedDetails = createPinnedDetails({
  projectId,
  targetUrl: sheetUrl,
  onChanged: () => loadSheetLinks(displayedVersionId),
  keepOpen: keepPinnedDetailOpen,
});
let canManage = false;
let canTakeoff = false;
let earthwork = null; // experimental cut/fill tool (earthwork.js); null unless the user has access
let isAdmin = false;
let magnifierLens = null; // set up by setupMagnifierLens() - see its return value
let magnifierCorner = 'bottom-left'; // from user settings, read in init()
let allVersions = [];
let displayedVersionId = null;

// ---------- Composite drawing "Edit Layout" mode ----------
// Only reachable for currentSheet.is_composite - a workspace for stitching
// crops of other sheets together (see fragmentPicker.js and the
// composite-drawings plan). While active, the markup/measure/take-off panes
// are hidden and their tools disarmed (deactivateTakeoff/clearMeasure/
// forceSelectTool, same disarm sequence armFreezePane already uses) rather
// than each tool separately checking an editLayoutMode flag - there is no
// other UI surface to re-arm them while their panes aren't shown, so that's
// sufficient without threading a guard through every existing handler.
let editLayoutMode = false;
// Every fragment mutation during a session runs with ?regenerate=0 (see
// compositeNeedsRefreshOnExit below) for instant feedback, so the SVG's
// viewBox - normally tied 1:1 to the last-flattened composite PDF's own page
// size (see syncSheetLinkLayer) - never grows mid-session; dragging a
// fragment past whatever that page size happened to be at last regenerate
// used to push it past the viewBox's own rect, which SVGs clip to by
// default, making it silently vanish instead of "growing to fit" like it
// seemed to before this deferred-regenerate design. enterEditLayoutMode
// adds the 'composite-edit-active' class (see style.css) to stop the SVG
// clipping at all for the duration of the session - genuinely unlimited
// canvas, not just a bigger fixed one - while the actual output page size
// is still auto-fit-to-content by computeCanvasSize server-side at
// finalize. Left as the plain viewBox-tied size the rest of the time so
// every constant-screen-size stroke-width (`.../scale`) calculation
// elsewhere keeps assuming 1 viewBox unit == 1 pre-zoom CSS px, which only
// holds when the SVG's own physical box matches its viewBox exactly.
let compositeFragments = [];
let selectedFragmentId = null;
let fragmentDrag = null; // {fragmentId, startPt (render-px), origPlaceX, origPlaceY (pdf-pt)}
let fragmentRotateDrag = null; // {fragmentId, centerPt (render-px), startAngle, origRotation} - dragging the selected fragment's rotate handle
let fragmentClickCycle = null; // {x, y, ids, index} - repeated clicks at the same spot cycle through overlapping fragments
// True once any fragment mutation ran with ?regenerate=0 (place, rotation,
// lock, visibility, z-order, bring-in, delete - see patchFragment/
// commitFragmentTransform/deleteFragment/openBringInFragmentFlow) - the
// underlying flattened PDF is behind what Edit Layout mode is showing live
// via each fragment's own preview <image>; exitEditLayoutMode() calls
// finalizeCompositeLayout() once so the take-off-ready PDF catches up
// before you leave, regardless of how many edits happened in between.
let compositeNeedsRefreshOnExit = false;
let overlayActive = false;
let overlayLayers = { a: null, b: null, showA: true, showB: true };
// Cached <img> elements so drag-align/rotate only re-composites pixels
// instead of re-fetching both preview images from the network every frame.
let overlayImages = { a: null, b: null };
let overlayTransform = { a: { tx: 0, ty: 0, rotation: 0 }, b: { tx: 0, ty: 0, rotation: 0 } };
let overlayTintedCache = {};
let overlayTransparent = false; // "on top" mode: other sheet's white keyed out
let overlayHiRes = {}; // layer key -> canvas: the sheet's PDF rendered at its displayed size (see updateOverlayHiRes)
let overlayHiResToken = 0;
let overlayOpacity = 1;
let overlayLineColor = '0,0,0';
let overlayAlignActive = false;
let overlayAlignTarget = 'b';
let overlayDrag = null;
let overlayRecomputeQueued = false;
// Snapshotted from #pdf-canvas at enterOverlay() time - the canonical
// RENDER_SCALE/MAX_RENDER_PX-derived pixel size normal single-sheet viewing
// uses (see renderPdfAttempt/syncSheetLinkLayer), which #markup-svg's
// viewBox stays pinned to at all times (including during overlay - see
// computeOverlay). Take-off/markup/measurement geometry is stored in that
// same space, so keeping it constant across the overlay transition is what
// makes traced points land in the same spot whether or not overlay is
// active. The overlay preview images almost never share this resolution
// (see computeOverlay's imgScale), which is exactly the mismatch this exists
// to paper over.
let overlayCanonicalWidth = 0;
let overlayCanonicalHeight = 0;
let currentRenderTask = null;
let userHasZoomedOrPanned = false;
// Set at the end of every successful render, so the search-highlight step
// (and any other future feature needing the raw pdf.js page/viewport) can
// re-derive positions without re-rendering.
let currentPdfPage = null;
let currentPdfVersionId = null; // version currentPdfPage belongs to - lags displayedVersionId while a new one loads
let currentPdfDoc = null; // owner of currentPdfPage - destroyed once a newer render replaces it, see renderPdfAttempt
let currentViewport = null;
let activeSearchTerm = localStorage.getItem(searchStorageKey()) || '';

// ---------- Frozen reference panes ("press P") ----------
// Session-only scratch space - never persisted, never sent to the server.
// A pane is a screen-anchored (not sheet-anchored) snapshot of the PDF
// render, so panning/zooming the main drawing never moves it.
let freezeArmed = false;
let freezeDragStart = null;
let freezePanes = [];
// Which overlay layer ('a' or 'b') the pin tool is capturing from - only set
// while armed during overlay compare (see armFreezePane's overlay gate
// below), null otherwise. Captured at arm time rather than re-derived at
// drag-release so it can't change mid-drag if the A/B chips get clicked.
let freezeOverlaySourceLayer = null;

function searchStorageKey() {
  return `hammgrid-sheet-search:${projectId}`;
}

// ---------- In-page tab strip ----------
// sessionStorage (not localStorage, unlike every other key in this file) -
// deliberately scoped to THIS real browser tab, so each browser tab/window
// gets its own independent set of open sheets. The list only ever grows via
// the sheet-link context menu's "open as tab" action, which is just a plain
// navigation - ensureCurrentSheetInOpenTabs() (called on every load) is what
// actually appends/relabels, so ordinary navigation elsewhere (sheet-nav
// arrows, take-off/flag "go to drawing" links) never silently adds tabs.
function openTabsKey() {
  return `hammgrid-open-tabs:${projectId}`;
}

function loadOpenTabs() {
  try {
    return JSON.parse(sessionStorage.getItem(openTabsKey())) || [];
  } catch (err) {
    return [];
  }
}

function saveOpenTabs(list) {
  sessionStorage.setItem(openTabsKey(), JSON.stringify(list));
}

function ensureCurrentSheetInOpenTabs() {
  const tabs = loadOpenTabs();
  if (tabs.length === 0) {
    saveOpenTabs([{ sheetId, label: currentSheet.sheet_number }]);
    return;
  }
  const idx = tabs.findIndex((t) => String(t.sheetId) === String(sheetId));
  if (idx !== -1) {
    tabs[idx].label = currentSheet.sheet_number;
    saveOpenTabs(tabs);
  }
  // else: current sheet isn't part of any open-tab set (ordinary
  // navigation) - leave the list untouched.
}

function renderTabStrip() {
  const strip = document.getElementById('sheet-tab-strip');
  const tabs = loadOpenTabs();
  strip.style.display = tabs.length > 1 ? 'flex' : 'none';
  strip.innerHTML = '';
  tabs.forEach((tab, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sheet-tab';
    if (String(tab.sheetId) === String(sheetId)) btn.classList.add('active');
    btn.innerHTML = `<span>${tab.label || '…'}</span>`;
    if (i > 0) {
      const closeBtn = document.createElement('span');
      closeBtn.className = 'sheet-tab-close';
      closeBtn.innerHTML = '&times;';
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeTab(i);
      });
      btn.appendChild(closeBtn);
    }
    btn.addEventListener('click', () => {
      if (String(tab.sheetId) === String(sheetId)) return;
      window.location.href = sheetUrl(tab.sheetId);
    });
    strip.appendChild(btn);
  });
}

function closeTab(index) {
  const tabs = loadOpenTabs();
  const wasActive = String(tabs[index].sheetId) === String(sheetId);
  tabs.splice(index, 1);
  saveOpenTabs(tabs);
  if (wasActive) {
    const prev = tabs[Math.max(0, index - 1)];
    window.location.href = sheetUrl(prev.sheetId);
  } else {
    renderTabStrip();
  }
}

// ---------- Right pane: collapse + accordion sections ----------
const PANE_WIDTH_KEY = 'hammgrid-pane-width';
const PANE_MIN_WIDTH = 260;
const PANE_MAX_WIDTH = 640;

// A saved custom width is applied as an inline style, which naturally wins
// over the fixed 360px .pane-wide class (see setupTakeoffTools) once the
// user has resized at least once - no extra bookkeeping needed to keep them
// in sync. That same inline style also wins over .collapsed's 32px rule
// though (inline beats a class selector), which is exactly what silently
// broke collapsing after a resize - see setupPaneToggle/setupPaneResize
// below for where this gets applied/cleared to keep both working together.
function applySavedPaneWidth() {
  const pane = document.getElementById('sheet-pane');
  const saved = parseInt(localStorage.getItem(PANE_WIDTH_KEY), 10);
  if (saved >= PANE_MIN_WIDTH && saved <= PANE_MAX_WIDTH) pane.style.width = `${saved}px`;
}

(function setupPaneToggle() {
  const pane = document.getElementById('sheet-pane');
  const btn = document.getElementById('pane-toggle-btn');
  const key = 'sheet-pane-collapsed';
  if (localStorage.getItem(key) === '1') pane.classList.add('collapsed');
  btn.addEventListener('click', () => {
    pane.classList.toggle('collapsed');
    localStorage.setItem(key, pane.classList.contains('collapsed') ? '1' : '0');
    if (pane.classList.contains('collapsed')) {
      // Clear the resize-drag's inline width - otherwise it keeps
      // outranking .collapsed's 32px rule and the pane never visibly
      // shrinks, even though its body still hides.
      pane.style.width = '';
    } else {
      // Expanding again - restore whatever custom width was last dragged to,
      // rather than snapping back to the default .pane-wide width.
      applySavedPaneWidth();
    }
  });
})();

// ---------- Right pane: drag-to-resize ----------
(function setupPaneResize() {
  const pane = document.getElementById('sheet-pane');
  const handle = document.getElementById('pane-resize-handle');
  const key = PANE_WIDTH_KEY;
  const MIN_WIDTH = PANE_MIN_WIDTH;
  const MAX_WIDTH = PANE_MAX_WIDTH;

  // Skip on a page load that starts collapsed - applying the saved width
  // here too would immediately override .collapsed's 32px rule the same
  // way a live toggle used to (see setupPaneToggle above).
  if (!pane.classList.contains('collapsed')) applySavedPaneWidth();

  let dragging = false;
  let startX = 0;
  let startWidth = 0;
  let currentWidth = 0;
  handle.addEventListener('mousedown', (e) => {
    if (pane.classList.contains('collapsed')) return;
    dragging = true;
    startX = e.clientX;
    startWidth = pane.getBoundingClientRect().width;
    currentWidth = startWidth;
    handle.classList.add('dragging');
    // .sheet-pane has a width transition for the collapse/expand toggle -
    // during an active drag that just makes the pane visibly lag behind the
    // cursor (and, worse, means a getBoundingClientRect() read right at
    // mouseup can catch a mid-animation value instead of the drop target).
    // Suspend it for the duration of the drag.
    pane.style.transition = 'none';
    document.body.style.userSelect = 'none';
    e.preventDefault();
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    // Handle sits on the pane's LEFT edge, so moving the mouse left (negative
    // dx) is what widens the pane.
    const dx = startX - e.clientX;
    currentWidth = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, startWidth + dx));
    pane.style.width = `${currentWidth}px`;
  });
  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    handle.classList.remove('dragging');
    pane.style.transition = '';
    document.body.style.userSelect = '';
    // Saved from the tracked drag target, not a fresh getBoundingClientRect()
    // read - immediately after re-enabling the transition above, a layout
    // query here could still catch a value mid-animation back toward it.
    localStorage.setItem(key, String(Math.round(currentWidth)));
  });
})();

document.querySelectorAll('.pane-section-header').forEach((header) => {
  const section = header.closest('.pane-section');
  const collapseKey = `hammgrid-pane-section-collapsed:${header.dataset.section}`;
  if (localStorage.getItem(collapseKey) === '1') section.classList.add('collapsed');
  header.addEventListener('click', () => {
    section.classList.toggle('collapsed');
    localStorage.setItem(collapseKey, section.classList.contains('collapsed') ? '1' : '0');
  });
});

// ---------- Right pane: section order (per-user, saved to settings) ----------
// Order comes from user settings (editable in Settings too); dragging a
// section's grip here reorders live and saves. Composite Layout always stays
// last - it only appears in edit-layout mode.
function setupPaneSectionOrder(me) {
  const body = document.getElementById('pane-body');
  const composite = document.getElementById('section-composite');
  const canTakeoffs = me.role === 'admin' || !!me.can_takeoff;
  const canEarthworks = me.role === 'admin' || !!me.can_earthwork;
  const order = resolvePaneOrder(me.settings && me.settings.paneSectionOrder, canTakeoffs, canEarthworks);
  for (const id of order) body.insertBefore(document.getElementById(`section-${id}`), composite);

  const sections = () => order.map((id) => document.getElementById(`section-${id}`));
  for (const id of order) {
    const section = document.getElementById(`section-${id}`);
    const grip = document.createElement('button');
    grip.type = 'button';
    grip.className = 'pane-grip';
    grip.title = 'Drag to reorder';
    grip.innerHTML = '&#8942;';
    section.appendChild(grip);

    grip.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      grip.setPointerCapture(e.pointerId);
      section.classList.add('pane-dragging');
      let moved = false;
      const onMove = (ev) => {
        for (const other of sections()) {
          if (other === section || other.style.display === 'none') continue;
          const r = other.getBoundingClientRect();
          if (ev.clientY < r.top || ev.clientY > r.bottom) continue;
          const before = ev.clientY < r.top + r.height / 2;
          const ref = before ? other : other.nextSibling;
          if (ref !== section && ref !== section.nextSibling) {
            body.insertBefore(section, ref);
            moved = true;
          }
          break;
        }
      };
      const onEnd = async () => {
        grip.removeEventListener('pointermove', onMove);
        grip.removeEventListener('pointerup', onEnd);
        grip.removeEventListener('pointercancel', onEnd);
        section.classList.remove('pane-dragging');
        if (!moved) return;
        const next = [...body.children]
          .map((el) => el.id.replace(/^section-/, ''))
          .filter((sid) => order.includes(sid));
        try {
          const { user } = await api('PUT', '/api/auth/settings', { paneSectionOrder: next });
          setCachedSessionUser(user);
        } catch (err) {
          showToast('Could not save pane order - it will reset on reload');
        }
      };
      grip.addEventListener('pointermove', onMove);
      grip.addEventListener('pointerup', onEnd);
      grip.addEventListener('pointercancel', onEnd);
    });
  }
}

// ---------- Zoom / pan (shared module - see zoomPan.js) ----------
let zoomPan = null;
let suppressInteractionFlag = false;

let lastTakeoffRenderScale = null;
// True when the last mouse press-drag-release travelled far enough to count
// as a pan rather than a click - the take-off shapes' click/contextmenu
// handlers check it so panning over a shape doesn't also open edit mode/menu.
let takeoffDragMoved = false;
function setupZoomPan() {
  const wrapEl = document.getElementById('zoom-wrap');
  let dragStart = null;
  wrapEl.addEventListener('mousedown', (e) => {
    dragStart = { x: e.clientX, y: e.clientY };
    takeoffDragMoved = false;
  }, true);
  window.addEventListener('mousemove', (e) => {
    if (dragStart && Math.hypot(e.clientX - dragStart.x, e.clientY - dragStart.y) > 4) takeoffDragMoved = true;
  });
  window.addEventListener('mouseup', () => {
    dragStart = null;
  });
  zoomPan = setupSharedZoomPan({
    wrapEl,
    innerEl: document.getElementById('zoom-pan-inner'),
    // Left or right both pan when idle; a take-off tool reserves left for
    // placing points and pans on right only; measure/markup fully block
    // panning (unchanged) since neither tool has a spare button to pan with.
    isButtonAllowed: (e) => e.button === 0 || e.button === 2,
    isPanBlocked: (e) => {
      if (overlayAlignActive) return true;
      if (freezeArmed || freezeDragStart) return true;
      // Boxing a schedule uses the left button only; right-drag still pans.
      if (e.target.classList && e.target.classList.contains('schedule-capture')) return e.button !== 2;
      // Select-several only needs the left button, so right-drag still pans.
      if (markupsController && markupsController.isMultiSelecting()) return e.button !== 2;
      if (markupsController && markupsController.isToolActive()) return true;
      if (measureTool) return true;
      // Earthwork export: the calculations box being positioned is dragged, not panned.
      if (e.target.closest && e.target.closest('#earthwork-place-layer')) return e.button !== 2;
      // Earthwork tracing: left places points, right-drag pans (same as take-offs).
      if (earthwork && earthwork.isArmed()) return e.button !== 2;
      // Earthwork shapes: dragging a point's handle edits it, anything else on the layer still pans.
      if (e.target.closest && e.target.closest('#earthwork-layer')) {
        return e.target.classList.contains('earthwork-handle') && e.button !== 2;
      }
      // Same rule as takeoffTool below - left is reserved for point/segment/
      // marquee/brush interaction, but right-click has nothing else claiming
      // it during editing (it opens "Copy selection to new item" on a
      // release-without-drag), so it should still pan like everywhere else.
      if (editingInstance) return e.button !== 2;
      // Only block when the target is actual floating UI chrome sitting on
      // top of the canvas (version badge, take-off toolbar buttons, etc.) -
      // not the drawing surface itself. Large/non-square sheets don't fill
      // the wrap at fit-to-view zoom, so the empty letterbox margin around
      // the drawing is still the bare wrap element (e.target === wrapEl),
      // and that must stay pannable too, not just the exact svg/canvas
      // pixels - otherwise a drag started in that margin (very easy to do,
      // especially near the bottom where floating toolbars dock) silently
      // does nothing.
      // Composite Edit Layout renders every fragment as its own <image>
      // (plus a page-background <rect>, rotate-handle <circle>/<line>, etc.
      // - see renderCompositeFragmentsOverlay) sitting on top of the bare
      // svg, so hovering an actual fragment hits one of those, not 'svg'
      // itself - same tag mismatch as any other chrome. Left-click there is
      // already spoken for (select/drag/rotate the fragment, handled by
      // setupCompositeLayoutInteraction's own mousedown listener), but
      // right-click has nothing else claiming it in this mode, so it should
      // still pan like everywhere else instead of being silently dead the
      // instant the cursor is over a drawing.
      // Committed take-off shapes sit on top of the drawing too, but they're
      // part of the drawing surface, not chrome - dragging that starts on one
      // should pan (a plain click/right-click still opens edit/menu, see
      // takeoffDragMoved).
      if (e.target.closest && e.target.closest('#takeoff-instances-layer')) {
        if (takeoffTool) return e.button !== 2;
        return false;
      }
      const tag = (e.target.tagName || '').toLowerCase();
      if (tag !== 'svg' && tag !== 'canvas' && e.target !== wrapEl) return editLayoutMode ? e.button !== 2 : true;
      if (takeoffTool) return e.button !== 2;
      return false;
    },
    onChange: (state) => {
      if (!suppressInteractionFlag) userHasZoomedOrPanned = true;
      if (markupsController) {
        markupsController.setZoomScale(state.scale);
        markupsController.repositionPopup();
      }
      // Measurement's own overlay (points/lines already placed) also needs
      // its stroke width / marker radius recomputed for the new scale - a
      // scroll-zoom mid-measurement is possible even though drag-pan is
      // blocked while a measure tool is active.
      if (measureTool && measurePoints.length > 0) redrawMeasure();
      if (takeoffTool && takeoffPoints.length > 0) redrawTakeoff();
      // Committed take-off geometry bakes stroke-width/radius as an absolute
      // SVG-unit value computed from the scale at render time (same
      // constant-on-screen-size trick markups.js uses via setZoomScale
      // above) - unlike markups, nothing was re-running that computation on
      // later zoom changes, so a line's on-screen thickness would drift
      // instead of staying constant. Re-render on every zoom/pan tick to
      // match.
      // Only the scale matters for that, so pure pans skip the rebuild.
      const scaleChanged = state.scale !== lastTakeoffRenderScale;
      lastTakeoffRenderScale = state.scale;
      if (scaleChanged && sheetTakeoffInstances.length > 0) renderTakeoffInstances();
      if (editingInstance) renderTakeoffEditOverlay();
      if (scaleChanged && earthwork) earthwork.resync();
      if (scaleChanged && alternatesController) alternatesController.renderOverlay();
    },
  });

  // The initial fitToView() (in renderPdf) runs as soon as the page render
  // resolves, but the wrap's actual on-screen size can still change after
  // that - late-loading webfonts, the right pane's collapsed state applying
  // from localStorage, etc. Re-fit whenever the wrap's size changes, but
  // only until the user has actually touched zoom/pan themselves, so this
  // never fights a deliberate manual zoom.
  const resizeObserver = new ResizeObserver(() => {
    if (userHasZoomedOrPanned) return;
    const canvas = document.getElementById('pdf-canvas');
    if (canvas.width > 0) fitToView();
  });
  resizeObserver.observe(wrapEl);
}

// Pans/zooms in on a single rect (fractional 0..1 sheet coordinates, e.g. a
// flag's geometry) instead of fitting the whole sheet - used when arriving
// via a ?flagId= link. Pads the rect generously so the flag has surrounding
// context, same fit-to-rect math as fitToView() but scoped to a sub-rect.
function panToRect(fracX, fracY, fracW, fracH) {
  const canvas = document.getElementById('pdf-canvas');
  const wrapEl = document.getElementById('zoom-wrap');
  if (!canvas.width || !zoomPan) return;
  const rect = wrapEl.getBoundingClientRect();
  if (!rect.width) return;
  const rectPxX = fracX * canvas.width;
  const rectPxY = fracY * canvas.height;
  const rectPxW = fracW * canvas.width;
  const rectPxH = fracH * canvas.height;
  const PAD = 4;
  const targetW = Math.max(rectPxW * PAD, 300);
  const targetH = Math.max(rectPxH * PAD, 300);
  const scale = Math.min(rect.width / targetW, rect.height / targetH, 4);
  const cx = rectPxX + rectPxW / 2;
  const cy = rectPxY + rectPxH / 2;
  suppressInteractionFlag = true;
  zoomPan.state.scale = scale;
  zoomPan.state.x = rect.width / 2 - cx * scale;
  zoomPan.state.y = rect.height / 2 - cy * scale;
  zoomPan.apply();
  suppressInteractionFlag = false;
}

// Fills the viewport with a region given as 0-1 fractions of the page.
function focusPageRegion(x, y, w, h) {
  const canvas = document.getElementById('pdf-canvas');
  const wrap = document.getElementById('zoom-wrap').getBoundingClientRect();
  const scale = Math.min(6, 0.95 * Math.min(wrap.width / (w * canvas.width), wrap.height / (h * canvas.height)));
  userHasZoomedOrPanned = true; // stop the resize observer re-fitting over this
  zoomPan.state.scale = scale;
  zoomPan.state.x = wrap.width / 2 - (x + w / 2) * canvas.width * scale;
  zoomPan.state.y = wrap.height / 2 - (y + h / 2) * canvas.height * scale;
  zoomPan.apply();
}

// Fits the whole rendered page inside the viewport on load / version switch,
// instead of opening at native (very zoomed-in) resolution.
function fitToView() {
  const canvas = document.getElementById('pdf-canvas');
  suppressInteractionFlag = true;
  zoomPan.fitToView(canvas.width, canvas.height);
  suppressInteractionFlag = false;
  if (markupsController) markupsController.repositionPopup();
}

// ---------- Topbar sheet label ----------
function insertSheetLabel(sheet, title) {
  let label = document.querySelector('.sheet-label');
  if (!label) {
    label = document.createElement('div');
    label.className = 'sheet-label';
    label.innerHTML = '<span class="num"></span><span class="title"></span>';
    document.querySelector('#topbar > .row:first-child').appendChild(label);
  }
  label.querySelector('.num').textContent = sheet.sheet_number;
  label.querySelector('.title').textContent = title || '';
}

// Shows the active drawing-search term (carried over from viewer.js's grid
// search, persisted in localStorage) with an explicit way to clear it - the
// highlight otherwise has no other affordance to turn off.
function renderSearchTermChip() {
  const existing = document.getElementById('search-term-chip');
  if (existing) existing.remove();
  if (!activeSearchTerm) return;
  const row = document.querySelector('#topbar > .row:first-child');
  if (!row) return;
  const chip = document.createElement('span');
  chip.id = 'search-term-chip';
  chip.className = 'search-term-chip';
  chip.innerHTML = `Search: "${escapeHtml(activeSearchTerm)}" <button type="button" id="clear-search-chip-btn">&times;</button>`;
  row.appendChild(chip);
  document.getElementById('clear-search-chip-btn').addEventListener('click', () => {
    activeSearchTerm = '';
    localStorage.removeItem(searchStorageKey());
    sheetFind.redraw();
    renderSearchTermChip();
  });
}


function openDownloadPicker() {
  openModal(`
    <h2>Download drawing</h2>
    <label class="permission-option">
      <input type="checkbox" id="dl-published" checked>
      <span><b>Published markups</b><small>Include markups any user has published to this sheet.</small></span>
    </label>
    <label class="permission-option">
      <input type="checkbox" id="dl-personal" checked>
      <span><b>My personal markups</b><small>Include your own private markups on this sheet.</small></span>
    </label>
    <div class="modal-actions">
      <button type="button" id="modal-cancel">Cancel</button>
      <button class="primary" type="button" id="modal-ok">Download</button>
    </div>
  `);
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('modal-ok').addEventListener('click', async () => {
    const includePublished = document.getElementById('dl-published').checked;
    const includePersonal = document.getElementById('dl-personal').checked;
    // The plain markups-only case keeps the old simple GET/navigation
    // (unchanged behavior, zero risk for anyone not using the legend
    // toggle) - only take-off shapes + a legend push this into a POST with
    // a JSON body, since their geometry can easily be too much data for a
    // URL's length limit.
    const takeoffPayload = takeoffLegendEnabled ? buildTakeoffExportPayload() : null;
    if (!takeoffPayload) {
      const qs = new URLSearchParams({ published: includePublished ? '1' : '0', personal: includePersonal ? '1' : '0' });
      window.location.href = `/api/sheet-versions/${displayedVersionId}/download?${qs}`;
      closeModal();
      return;
    }
    const okBtn = document.getElementById('modal-ok');
    okBtn.disabled = true;
    okBtn.textContent = 'Preparing...';
    try {
      const res = await fetch(`/api/sheet-versions/${displayedVersionId}/download`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          published: includePublished,
          personal: includePersonal,
          takeoffs: takeoffPayload.shapes,
          legend: takeoffPayload.legend,
        }),
      });
      if (!res.ok) throw new Error(`Download failed (${res.status})`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${currentSheet.sheet_number || 'sheet'}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      closeModal();
    } catch (err) {
      showToast(`Download failed: ${err.message}`, 'error');
      okBtn.disabled = false;
      okBtn.textContent = 'Download';
    }
  });
}

// Normalizes this sheet's currently-visible (non-hidden) take-off instances
// into 0-1 page fractions - same convention markups.js already uses (see
// its geometry.x1 = pt.x / w) - for the export route to draw. Only called
// when the legend toggle is on (see openDownloadPicker above); returns null
// otherwise so a plain markups-only download never pays for this at all.
function buildTakeoffExportPayload() {
  const canvas = document.getElementById('pdf-canvas');
  const w = canvas.width;
  const h = canvas.height;
  if (!w || !h) return null;
  const normPt = (p) => ({ x: p.x / w, y: p.y / h });
  const shapes = [];
  for (const inst of sheetTakeoffInstances) {
    if (hiddenTakeoffItemIds.has(inst.item_id)) continue;
    const pts = inst.geometry && inst.geometry.points;
    if (!pts || pts.length === 0) continue;
    const shape = { type: inst.item_type, shape: inst.item_shape, color: inst.item_color, fill_opacity: inst.item_fill_opacity, points: pts.map(normPt) };
    if (inst.item_type === 'area' && inst.geometry.holes && inst.geometry.holes.length) {
      shape.holes = inst.geometry.holes.map((hole) => hole.map(normPt));
    }
    shapes.push(shape);
  }
  return {
    shapes,
    legend: { ...takeoffLegendRect, items: visibleTakeoffLegendItems().map((i) => ({ name: i.name, color: i.color, quantity: i.quantity })) },
  };
}

function setupDownloadButton() {
  const overlayBtn = document.getElementById('overlay-btn');
  const row = overlayBtn ? overlayBtn.parentElement : document.querySelector('#topbar > .row');
  if (!row || document.getElementById('download-sheet-btn')) return;
  const btn = document.createElement('button');
  btn.id = 'download-sheet-btn';
  btn.className = 'topbar-tool-btn'; // same square-cornered look as the other header buttons
  btn.type = 'button';
  btn.title = 'Download drawing';
  btn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg>';
  btn.addEventListener('click', openDownloadPicker);
  if (overlayBtn) overlayBtn.after(btn);
  else row.prepend(btn);
}

function openEditSheetModal() {
  openModal(`
    <h2>Edit sheet</h2>
    <div class="field">
      <label>Sheet number</label>
      <input id="edit-sheet-number" autocomplete="off">
    </div>
    <div class="field">
      <label>Name</label>
      <input id="edit-sheet-title" autocomplete="off">
    </div>
    <div class="field">
      <label>Discipline</label>
      <input id="edit-sheet-discipline" placeholder="e.g. Architectural" autocomplete="off">
    </div>
    <p class="error" id="edit-sheet-error" style="display:none;"></p>
    <div class="modal-actions">
      ${isAdmin ? '<button type="button" id="edit-sheet-delete" class="danger" style="margin-right:auto;">Delete sheet&hellip;</button>' : ''}
      <button type="button" id="modal-cancel">Cancel</button>
      <button class="primary" type="button" id="modal-save">Save</button>
    </div>
  `);
  // Set via JS rather than interpolated into the template - sheet numbers
  // are OCR/user-entered free text, and setting .value sidesteps any
  // attribute-escaping concern entirely.
  document.getElementById('edit-sheet-number').value = currentSheet.sheet_number;
  document.getElementById('edit-sheet-discipline').value = currentSheet.discipline || '';
  const labelTitleEl = document.querySelector('.sheet-label .title');
  document.getElementById('edit-sheet-title').value = labelTitleEl ? labelTitleEl.textContent : '';
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  if (isAdmin) {
    document.getElementById('edit-sheet-delete').addEventListener('click', deleteCurrentSheet);
  }
  document.getElementById('modal-save').addEventListener('click', async () => {
    const saveBtn = document.getElementById('modal-save');
    saveBtn.disabled = true;
    try {
      const { sheet } = await api('PATCH', `/api/projects/${projectId}/sheets/${sheetId}`, {
        sheet_number: document.getElementById('edit-sheet-number').value,
        discipline: document.getElementById('edit-sheet-discipline').value.trim(),
        title: document.getElementById('edit-sheet-title').value,
      });
      currentSheet.sheet_number = sheet.sheet_number;
      currentSheet.discipline = sheet.discipline;
      await updateCachedSheetMetadata(projectId, sheet);
      insertSheetLabel(currentSheet, sheet.current_title || '');
      closeModal();
      showToast('Sheet updated.', 'success');
    } catch (err) {
      const errEl = document.getElementById('edit-sheet-error');
      errEl.textContent = err.message;
      errEl.style.display = 'block';
      saveBtn.disabled = false;
    }
  });
}

// Permanent - every version, markup, take-off, and (for a composite) every
// fragment goes with it. confirmModal replaces this same modal's content
// with the confirmation prompt rather than stacking a second one (see
// deleteFragment's identical pattern) - closeModal already ran by the time
// the awaited promise resolves true, so there's nothing left to close here.
async function deleteCurrentSheet() {
  const ok = await confirmModal({
    title: `Delete "${currentSheet.sheet_number}"?`,
    message: currentSheet.is_composite
      ? 'This permanently deletes this composite drawing, its fragments, and any markups or take-offs on it. The sheets it was built from are not affected. This cannot be undone.'
      : 'This permanently deletes this sheet, every version of it, and any markups, take-offs, or flags on it. This cannot be undone.',
    confirmLabel: 'Delete',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('DELETE', `/api/projects/${projectId}/sheets/${sheetId}`);
    showToast('Sheet deleted.', 'success');
    window.location.href = `/viewer.html?projectId=${projectId}`;
  } catch (err) {
    showToast(`Failed to delete: ${err.message}`, 'error');
  }
}

function setupEditSheetButton() {
  if (!canManage) return;
  const downloadBtn = document.getElementById('download-sheet-btn');
  const row = downloadBtn ? downloadBtn.parentElement : document.querySelector('#topbar > .row');
  if (!row || document.getElementById('edit-sheet-btn')) return;
  const btn = document.createElement('button');
  btn.id = 'edit-sheet-btn';
  btn.className = 'topbar-tool-btn';
  btn.type = 'button';
  btn.title = 'Edit sheet';
  btn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>';
  btn.addEventListener('click', openEditSheetModal);
  if (downloadBtn) downloadBtn.after(btn);
  else row.prepend(btn);
}

function setupCompositeLayoutButton() {
  if (!canManage || !currentSheet.is_composite) return;
  const editSheetBtn = document.getElementById('edit-sheet-btn');
  const downloadBtn = document.getElementById('download-sheet-btn');
  const anchor = editSheetBtn || downloadBtn;
  const row = anchor ? anchor.parentElement : document.querySelector('#topbar > .row');
  if (!row || document.getElementById('edit-layout-btn')) return;
  const btn = document.createElement('button');
  btn.id = 'edit-layout-btn';
  btn.type = 'button';
  btn.title = 'Arrange the fragments making up this composite drawing';
  btn.textContent = 'Edit Layout';
  btn.addEventListener('click', toggleEditLayoutMode);
  if (anchor) anchor.after(btn);
  else row.prepend(btn);
}

async function toggleEditLayoutMode() {
  if (editLayoutMode) {
    await exitEditLayoutMode();
  } else {
    await enterEditLayoutMode();
  }
}

async function enterEditLayoutMode() {
  // Same disarm sequence armFreezePane already uses - stopping every other
  // tool before this one takes over the canvas.
  deactivateTakeoff();
  exitTakeoffEditMode();
  clearMeasure();
  stopMeasureTool();
  if (markupsController) markupsController.forceSelectTool();
  if (freezeArmed) disarmFreezePane();

  editLayoutMode = true;
  document.getElementById('edit-layout-btn').classList.add('active');
  document.getElementById('edit-layout-btn').textContent = 'Done Editing Layout';
  for (const id of ['section-markup', 'section-measure', 'section-takeoffs', 'section-reference']) {
    const el = document.getElementById(id);
    if (el) el.style.display = 'none';
  }
  document.getElementById('section-composite').style.display = '';
  document.getElementById('markup-svg').style.cursor = 'default';
  document.getElementById('markup-svg').classList.add('composite-edit-active');

  await loadCompositeFragments();
  fitEditLayoutView();
}

// Frames the view on whatever's actually placed (fixed-origin, so this is
// just the current fragments' bounding box) - "centered" here means
// centered on the real content, not on some literal midpoint of an
// unbounded plane. Falls back to the server's blank-canvas default size
// (see compositePipeline.js) when there's nothing placed yet, so a
// brand-new composite doesn't open zoomed to an arbitrary point.
const COMPOSITE_BLANK_CANVAS_PT = { width: 3168, height: 2448 };
function fitEditLayoutView() {
  if (!zoomPan) return;
  const wrapEl = document.getElementById('zoom-wrap');
  const rect = wrapEl.getBoundingClientRect();
  if (!rect.width) return;

  let bbox;
  if (compositeFragments.length > 0) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const f of compositeFragments) {
      const rad = ((f.rotation || 0) * Math.PI) / 180;
      const bw = Math.abs(f.place_width * Math.cos(rad)) + Math.abs(f.place_height * Math.sin(rad));
      const bh = Math.abs(f.place_width * Math.sin(rad)) + Math.abs(f.place_height * Math.cos(rad));
      const cx = f.place_x + f.place_width / 2;
      const cy = f.place_y + f.place_height / 2;
      minX = Math.min(minX, cx - bw / 2);
      minY = Math.min(minY, cy - bh / 2);
      maxX = Math.max(maxX, cx + bw / 2);
      maxY = Math.max(maxY, cy + bh / 2);
    }
    bbox = { x: minX * currentRenderScale, y: minY * currentRenderScale, width: (maxX - minX) * currentRenderScale, height: (maxY - minY) * currentRenderScale };
  } else {
    bbox = { x: 0, y: 0, width: COMPOSITE_BLANK_CANVAS_PT.width * currentRenderScale, height: COMPOSITE_BLANK_CANVAS_PT.height * currentRenderScale };
  }

  const PAD = 1.15; // a little breathing room around the content, not panToRect's aggressive zoom-in padding
  const targetW = Math.max(bbox.width * PAD, 300);
  const targetH = Math.max(bbox.height * PAD, 300);
  const scale = Math.min(rect.width / targetW, rect.height / targetH);
  const cx = bbox.x + bbox.width / 2;
  const cy = bbox.y + bbox.height / 2;
  suppressInteractionFlag = true;
  zoomPan.state.scale = scale;
  zoomPan.state.x = rect.width / 2 - cx * scale;
  zoomPan.state.y = rect.height / 2 - cy * scale;
  zoomPan.apply();
  suppressInteractionFlag = false;
  userHasZoomedOrPanned = false;
}

async function exitEditLayoutMode() {
  editLayoutMode = false;
  selectedFragmentId = null;
  fragmentDrag = null;
  fragmentRotateDrag = null;
  fragmentClickCycle = null;
  const btn = document.getElementById('edit-layout-btn');
  if (btn) {
    btn.classList.remove('active');
    btn.textContent = 'Edit Layout';
  }
  for (const id of ['section-markup', 'section-measure', 'section-takeoffs', 'section-reference']) {
    const el = document.getElementById(id);
    if (el) el.style.display = '';
  }
  const compositeSection = document.getElementById('section-composite');
  if (compositeSection) compositeSection.style.display = 'none';
  document.getElementById('markup-svg').classList.remove('composite-edit-active');
  renderCompositeFragmentsOverlay();

  // Every mutation during this session ran with ?regenerate=0 - skipping the
  // expensive re-flatten + PDF.js re-render for instant feedback (see
  // commitFragmentTransform/patchFragment/deleteFragment/
  // openBringInFragmentFlow) - so the actual viewer/take-off-facing PDF is
  // still showing whatever it was BEFORE this session started. Catch it up
  // now, exactly once, regardless of how many edits happened.
  if (compositeNeedsRefreshOnExit) {
    compositeNeedsRefreshOnExit = false;
    const statusEl = document.getElementById('pdf-status');
    const prevStatus = statusEl ? statusEl.textContent : '';
    if (statusEl) statusEl.textContent = 'Updating composite...';
    try {
      await finalizeCompositeLayout();
    } catch (err) {
      showToast(`Failed to refresh composite: ${err.message}`, 'error');
      if (statusEl) statusEl.textContent = prevStatus;
    }
  } else {
    // Nothing changed this session, so finalizeCompositeLayout (which would
    // otherwise re-render the real PDF and naturally re-fit the view) never
    // ran - fitEditLayoutView left zoomPan framing just the fragments'
    // bounding box rather than the whole page, so restore the normal
    // whole-page fit by hand.
    fitToView();
  }
}

// The one eager regenerate a whole Edit Layout session actually needs -
// every individual mutation during the session skipped this (see
// shouldRegenerate in compositeFragments.routes.js) for instant feedback, so
// nothing server-side has re-flattened the composite yet. Triggers that
// flatten, then loads and displays whatever version it produced - same
// "fetch sheet, show its current_version_id" shape as refreshCompositeSheet,
// just preceded by the regenerate call that shape assumed had already
// happened per-edit before this deferred-regenerate design.
async function finalizeCompositeLayout() {
  await api('POST', `/api/projects/${projectId}/sheets/${sheetId}/composite-fragments/regenerate`);
  await refreshCompositeSheet();
}

async function loadCompositeFragments() {
  try {
    const { fragments } = await api('GET', `/api/projects/${projectId}/sheets/${sheetId}/composite-fragments`);
    compositeFragments = fragments;
  } catch (err) {
    showToast(`Failed to load fragments: ${err.message}`, 'error');
    compositeFragments = [];
  }
  renderFragmentList();
  renderCompositeFragmentsOverlay();
}

// Re-fetches the composite sheet + its (single, ever-replaced) version after
// any fragment mutation, so allVersions/currentSheet stay in sync with the
// fresh sheet_versions row the server just created, then shows it via the
// same showVersion() path manual version-switching already uses - no new
// rendering code needed on the "display the result" side.
async function refreshCompositeSheet() {
  const { sheet, versions } = await api('GET', `/api/projects/${projectId}/sheets/${sheetId}`);
  currentSheet = sheet;
  allVersions = versions;
  await showVersion(sheet.current_version_id);
  // renderPdf (inside showVersion) may have just changed currentRenderScale
  // (a different-sized flattened page renders at a different point->pixel
  // ratio) - re-run the overlay so its rects use the current ratio, not
  // whatever was current when loadCompositeFragments last drew it.
  renderCompositeFragmentsOverlay();
}

function ensureCompositeFragmentsLayer() {
  const svg = document.getElementById('markup-svg');
  let g = svg.querySelector('#composite-fragments-layer');
  if (!g) {
    g = measureSvgNs('g');
    g.id = 'composite-fragments-layer';
    svg.appendChild(g);
  }
  return g;
}

// Fragment place_x/y/width/height are stored in the composite's own PDF-
// point space (same convention as the flattened page itself) - the render
// pixel / viewBox space getMeasureSvgPoint() and every overlay layer already
// work in is that times currentRenderScale, exactly the same relationship
// pixelsToFeet() already divides out for take-off geometry.
function fragmentRectPx(fragment) {
  return {
    x: fragment.place_x * currentRenderScale,
    y: fragment.place_y * currentRenderScale,
    width: fragment.place_width * currentRenderScale,
    height: fragment.place_height * currentRenderScale,
  };
}

function fragmentPreviewUrl(fragment) {
  return `/api/projects/${projectId}/sheets/${sheetId}/composite-fragments/${fragment.id}/preview`;
}

function normalizeRotationDegrees(deg) {
  return ((deg % 360) + 360) % 360;
}

// Screen px (compensated by zoom below) the rotate handle sits above the
// selected fragment's own top edge.
const ROTATE_HANDLE_OFFSET_PX = 30;

// Renders every visible fragment as an actual positioned/rotated <image>
// (its own full-res preview asset - see fragmentPreviewUrl), not just an
// outline - this is what makes dragging/rotating feel instant (see
// setupCompositeLayoutInteraction): the browser repositions/retransforms an
// already-loaded image on every mousemove, zero server round-trip, same
// live feel as the version-overlay comparison tool. Called on every
// mousemove during a drag/rotate, so this stays cheap - a handful of SVG
// attribute writes, no network activity.
// Mirrors compositePipeline.js's computeCanvasSize exactly (fixed origin,
// same margin/floor) so the white "page" drawn behind the fragments below
// always matches what the next flatten will actually produce - otherwise
// the overflow-visible workspace (see the composite-edit-active comment
// above) would show fragments sitting on the bare grey wrap background
// past whatever the last real flatten's page size happened to be, instead
// of looking like part of the page they're about to become.
const COMPOSITE_CANVAS_MARGIN_PT = 36;
function computeLiveCompositeCanvasSizePt() {
  let maxX = 0;
  let maxY = 0;
  for (const f of compositeFragments) {
    const rad = ((f.rotation || 0) * Math.PI) / 180;
    const bw = Math.abs(f.place_width * Math.cos(rad)) + Math.abs(f.place_height * Math.sin(rad));
    const bh = Math.abs(f.place_width * Math.sin(rad)) + Math.abs(f.place_height * Math.cos(rad));
    const cx = f.place_x + f.place_width / 2;
    const cy = f.place_y + f.place_height / 2;
    maxX = Math.max(maxX, cx + bw / 2);
    maxY = Math.max(maxY, cy + bh / 2);
  }
  return {
    width: Math.max(COMPOSITE_BLANK_CANVAS_PT.width, maxX + COMPOSITE_CANVAS_MARGIN_PT),
    height: Math.max(COMPOSITE_BLANK_CANVAS_PT.height, maxY + COMPOSITE_CANVAS_MARGIN_PT),
  };
}

function renderCompositeFragmentsOverlay() {
  const g = ensureCompositeFragmentsLayer();
  g.innerHTML = '';
  if (!editLayoutMode) return;
  const scale = zoomPan ? zoomPan.state.scale : 1;

  const pageSizePt = computeLiveCompositeCanvasSizePt();
  const pageBg = measureSvgNs('rect');
  pageBg.setAttribute('x', 0);
  pageBg.setAttribute('y', 0);
  pageBg.setAttribute('width', pageSizePt.width * currentRenderScale);
  pageBg.setAttribute('height', pageSizePt.height * currentRenderScale);
  pageBg.setAttribute('fill', '#ffffff');
  g.appendChild(pageBg);

  // Higher z_order drawn last (on top), matching compose.py's own paint
  // order - what you see selected here is what's actually on top visually.
  const sorted = [...compositeFragments].sort((a, b) => a.z_order - b.z_order);
  for (const fragment of sorted) {
    if (!fragment.visible) continue;
    const r = fragmentRectPx(fragment);
    const cx = r.x + r.width / 2;
    const cy = r.y + r.height / 2;
    const isSelected = fragment.id === selectedFragmentId;
    const rotation = fragment.rotation || 0;

    // One group per fragment sharing a single rotate transform - SVG's own
    // rotate(deg, cx, cy) is clockwise-positive around (cx,cy) in this
    // y-down coordinate space, exactly the convention compose.py's
    // rotate_fragment() and the drag-to-rotate math below both use, so
    // nothing needs re-deriving here.
    const group = measureSvgNs('g');
    group.setAttribute('transform', `rotate(${rotation} ${cx} ${cy})`);

    const image = measureSvgNs('image');
    image.setAttribute('x', r.x);
    image.setAttribute('y', r.y);
    image.setAttribute('width', r.width);
    image.setAttribute('height', r.height);
    // Stretch to exactly fill the place rect - the preview asset's own
    // pixel aspect ratio matches crop_width/height, which can differ
    // slightly from place_width/height after independent scale-reconcile
    // rounding; compose.py itself resizes the same way, so this matches.
    image.setAttribute('preserveAspectRatio', 'none');
    image.setAttribute('href', fragmentPreviewUrl(fragment));
    image.setAttributeNS('http://www.w3.org/1999/xlink', 'href', fragmentPreviewUrl(fragment));
    if (fragment.locked) image.style.opacity = '0.85';
    group.appendChild(image);

    const outline = measureSvgNs('rect');
    outline.setAttribute('x', r.x);
    outline.setAttribute('y', r.y);
    outline.setAttribute('width', r.width);
    outline.setAttribute('height', r.height);
    outline.setAttribute('fill', 'none');
    outline.setAttribute('stroke', isSelected ? '#2563eb' : 'rgba(37,99,235,0.4)');
    outline.setAttribute('stroke-width', (isSelected ? 2.5 : 1) / scale);
    if (fragment.locked) outline.setAttribute('stroke-dasharray', `${4 / scale} ${4 / scale}`);
    group.appendChild(outline);

    if (isSelected && !fragment.locked) {
      // Capped relative to the fragment's own on-screen height - a fixed
      // screen-px offset compensated by 1/scale alone would place the
      // handle absurdly far above (even off-canvas) at a heavily zoomed-out
      // view, e.g. right after fitToView() fits an entire multi-fragment
      // composite into the viewport at once.
      const handleOffset = Math.min(ROTATE_HANDLE_OFFSET_PX / scale, r.height * 0.4 + 10 / scale);
      const handleLine = measureSvgNs('line');
      handleLine.setAttribute('x1', cx);
      handleLine.setAttribute('y1', r.y);
      handleLine.setAttribute('x2', cx);
      handleLine.setAttribute('y2', r.y - handleOffset);
      handleLine.setAttribute('stroke', '#2563eb');
      handleLine.setAttribute('stroke-width', 1.5 / scale);
      group.appendChild(handleLine);

      const handle = measureSvgNs('circle');
      handle.setAttribute('cx', cx);
      handle.setAttribute('cy', r.y - handleOffset);
      handle.setAttribute('r', 7 / scale);
      handle.setAttribute('fill', '#2563eb');
      handle.setAttribute('stroke', '#fff');
      handle.setAttribute('stroke-width', 1.5 / scale);
      handle.style.cursor = 'grab';
      handle.dataset.role = 'rotate-handle';
      handle.dataset.fragmentId = String(fragment.id);
      group.appendChild(handle);
    }

    g.appendChild(group);
  }
}

function renderFragmentList() {
  const list = document.getElementById('fragment-list');
  if (!list) return;
  if (compositeFragments.length === 0) {
    list.innerHTML = '<p class="muted">No fragments yet - bring one in above.</p>';
    return;
  }
  const sorted = [...compositeFragments].sort((a, b) => b.z_order - a.z_order); // top-of-stack first in the list
  list.innerHTML = '';
  for (const fragment of sorted) {
    const row = document.createElement('div');
    row.className = 'takeoff-item-row fragment-row' + (fragment.id === selectedFragmentId ? ' active' : '');
    // Two lines, not one - a single row cramming the thumbnail, sheet
    // number, rotation input, and 4 icon buttons into the pane's width
    // (280px by default, sometimes dragged narrower) left the flexible
    // name span squeezed to near zero, silently ellipsis-truncating sheet
    // numbers like "A101-C" down to just "A". Splitting the controls onto
    // their own line gives the name the full row width instead.
    row.innerHTML = `
      <div class="fragment-row-top">
        <img class="fragment-thumb" src="/api/projects/${projectId}/sheets/${sheetId}/composite-fragments/${fragment.id}/thumb" alt="">
        <span class="takeoff-item-name" title="${escapeHtml(fragment.source_sheet_number)}">${escapeHtml(fragment.source_sheet_number)}</span>
      </div>
      <div class="fragment-row-controls">
        <input type="number" class="fragment-rotation-input" data-action="rotation" step="0.1" title="Rotation, degrees clockwise"
          value="${(fragment.rotation || 0).toFixed(1)}" ${fragment.locked ? 'disabled' : ''}>
        <button type="button" class="icon-btn" data-action="lock" title="${fragment.locked ? 'Unlock' : 'Lock'}">${fragment.locked ? '&#128274;' : '&#128275;'}</button>
        <button type="button" class="icon-btn" data-action="visible" title="${fragment.visible ? 'Hide' : 'Show'}">${fragment.visible ? '&#128065;' : EYE_OFF_SVG}</button>
        <button type="button" class="icon-btn" data-action="front" title="Bring to front">&#8593;</button>
        <button type="button" class="icon-btn" data-action="back" title="Send to back">&#8595;</button>
        <button type="button" class="icon-btn" data-action="delete" title="Remove fragment">&#128465;</button>
      </div>
    `;
    row.addEventListener('click', (e) => {
      if (e.target.closest('button') || e.target.closest('input')) return;
      selectFragment(fragment.id);
    });
    const rotationInput = row.querySelector('[data-action="rotation"]');
    rotationInput.addEventListener('click', (e) => e.stopPropagation());
    rotationInput.addEventListener('change', () => {
      const deg = Number(rotationInput.value);
      if (!Number.isFinite(deg)) return;
      const normalized = normalizeRotationDegrees(deg);
      fragment.rotation = normalized;
      rotationInput.value = normalized.toFixed(1);
      renderCompositeFragmentsOverlay();
      commitFragmentTransform(fragment.id, { rotation: normalized });
    });
    row.querySelector('[data-action="lock"]').addEventListener('click', () => patchFragment(fragment.id, { locked: !fragment.locked }));
    row.querySelector('[data-action="visible"]').addEventListener('click', () => patchFragment(fragment.id, { visible: !fragment.visible }));
    row.querySelector('[data-action="front"]').addEventListener('click', () => {
      const maxZ = Math.max(...compositeFragments.map((f) => f.z_order));
      patchFragment(fragment.id, { z_order: maxZ + 1 });
    });
    row.querySelector('[data-action="back"]').addEventListener('click', () => {
      const minZ = Math.min(...compositeFragments.map((f) => f.z_order));
      patchFragment(fragment.id, { z_order: minZ - 1 });
    });
    row.querySelector('[data-action="delete"]').addEventListener('click', () => deleteFragment(fragment.id));
    list.appendChild(row);
  }
}

function selectFragment(fragmentId) {
  selectedFragmentId = fragmentId;
  renderFragmentList();
  renderCompositeFragmentsOverlay();
}

// Every fragment mutation function below passes ?regenerate=0 (see
// shouldRegenerate in compositeFragments.routes.js) and sets
// compositeNeedsRefreshOnExit instead of eagerly re-flattening - Edit Layout
// mode's live SVG-image view already shows the correct result the instant
// the local compositeFragments array + a render call updates, so there's
// nothing for the user to gain by waiting on a real PDF re-render for every
// single lock toggle, reorder, bring-in, or delete. finalizeCompositeLayout
// (called once, on exit) is what actually catches the real PDF up.
async function patchFragment(fragmentId, body) {
  try {
    const { fragment } = await api(
      'PATCH',
      `/api/projects/${projectId}/sheets/${sheetId}/composite-fragments/${fragmentId}?regenerate=0`,
      body
    );
    const idx = compositeFragments.findIndex((f) => f.id === fragmentId);
    if (idx !== -1) compositeFragments[idx] = fragment;
    compositeNeedsRefreshOnExit = true;
    renderFragmentList();
    renderCompositeFragmentsOverlay();
  } catch (err) {
    showToast(`Failed to update fragment: ${err.message}`, 'error');
  }
}

// The drag/rotate-end-specific sibling of patchFragment - functionally
// identical (see the shared comment above), kept separate mainly because its
// callers already have the fragment's new place/rotation computed locally
// and don't need a full loadCompositeFragments() round-trip to know it.
async function commitFragmentTransform(fragmentId, body) {
  try {
    const { fragment } = await api(
      'PATCH',
      `/api/projects/${projectId}/sheets/${sheetId}/composite-fragments/${fragmentId}?regenerate=0`,
      body
    );
    const idx = compositeFragments.findIndex((f) => f.id === fragmentId);
    if (idx !== -1) compositeFragments[idx] = fragment;
    compositeNeedsRefreshOnExit = true;
    renderFragmentList();
    renderCompositeFragmentsOverlay();
  } catch (err) {
    showToast(`Failed to update fragment: ${err.message}`, 'error');
    await loadCompositeFragments(); // snap back to the server's last-known layout
  }
}

async function deleteFragment(fragmentId) {
  const ok = await confirmModal({
    title: 'Remove this fragment?',
    message: 'It will be removed from the composite drawing. This does not affect the source sheet it was cropped from.',
    confirmLabel: 'Remove',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('DELETE', `/api/projects/${projectId}/sheets/${sheetId}/composite-fragments/${fragmentId}?regenerate=0`);
    if (selectedFragmentId === fragmentId) selectedFragmentId = null;
    compositeFragments = compositeFragments.filter((f) => f.id !== fragmentId);
    compositeNeedsRefreshOnExit = true;
    renderFragmentList();
    renderCompositeFragmentsOverlay();
  } catch (err) {
    showToast(`Failed to remove fragment: ${err.message}`, 'error');
  }
}

async function openBringInFragmentFlow() {
  const result = await openFragmentPicker(projectId, currentSheet.scale_feet_per_inch);
  if (!result) return;
  // Drop the new fragment just outside whatever's already placed, along the
  // same fixed-origin/grows-only convention the canvas itself uses - the
  // user drags it into its real position afterward.
  let offsetY = 0;
  for (const f of compositeFragments) {
    offsetY = Math.max(offsetY, f.place_y + f.place_height);
  }
  result.place.x = 0;
  result.place.y = offsetY > 0 ? offsetY + 20 : 0;
  try {
    await api('POST', `/api/projects/${projectId}/sheets/${sheetId}/composite-fragments?regenerate=0`, result);
    await loadCompositeFragments(); // a brand-new fragment needs its full row (thumb/preview paths etc.) from the server, unlike the other mutations above
    compositeNeedsRefreshOnExit = true;
    showToast('Fragment brought in.', 'success');
  } catch (err) {
    showToast(`Failed to bring in fragment: ${err.message}`, 'error');
  }
}

// Click-to-select-topmost (by z_order) with click-again-to-cycle-down
// through whatever else overlaps the same point, drag-to-reposition a
// selected/unlocked fragment, and drag-the-rotate-handle to spin it around
// its own center at an arbitrary angle. Registered once at init; internally
// gated on editLayoutMode so it's inert the rest of the time (see the
// module-level comment above editLayoutMode).
function setupCompositeLayoutInteraction() {
  const svg = document.getElementById('markup-svg');

  // Inverse-rotates pdfPt back into each fragment's own unrotated local
  // space before the plain bbox test - a rotated fragment's actual visual
  // footprint isn't its axis-aligned place rect, so hit-testing against
  // that directly would miss/false-hit near rotated corners.
  function fragmentsAt(pdfPt) {
    return compositeFragments
      .filter((f) => {
        if (!f.visible) return false;
        const cx = f.place_x + f.place_width / 2;
        const cy = f.place_y + f.place_height / 2;
        const rad = ((f.rotation || 0) * Math.PI) / 180;
        const dx = pdfPt.x - cx;
        const dy = pdfPt.y - cy;
        const localX = dx * Math.cos(rad) + dy * Math.sin(rad) + cx;
        const localY = -dx * Math.sin(rad) + dy * Math.cos(rad) + cy;
        return localX >= f.place_x && localX <= f.place_x + f.place_width && localY >= f.place_y && localY <= f.place_y + f.place_height;
      })
      .sort((a, b) => b.z_order - a.z_order);
  }

  // Angle (degrees, clockwise-positive from straight up) of `pt` around
  // `centerPt`, both in render-px space - matches SVG's own rotate(deg)
  // convention exactly (see renderCompositeFragmentsOverlay's comment), so
  // this can be written straight into a fragment's rotation with no sign
  // flip anywhere in the round trip from drag to render to compose.py.
  function angleFromCenter(centerPt, pt) {
    const dx = pt.x - centerPt.x;
    const dy = pt.y - centerPt.y;
    return Math.atan2(dx, -dy) * (180 / Math.PI);
  }

  svg.addEventListener(
    'mousedown',
    (e) => {
      if (!editLayoutMode || e.button !== 0) return;

      const handleEl = e.target.closest && e.target.closest('[data-role="rotate-handle"]');
      if (handleEl) {
        const fragment = compositeFragments.find((f) => f.id === Number(handleEl.dataset.fragmentId));
        if (!fragment || fragment.locked) return;
        const r = fragmentRectPx(fragment);
        const centerPt = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        const renderPt = getMeasureSvgPoint(e);
        fragmentRotateDrag = {
          fragmentId: fragment.id,
          centerPt,
          lastAngle: angleFromCenter(centerPt, renderPt),
        };
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      const renderPt = getMeasureSvgPoint(e);
      const pdfPt = { x: renderPt.x / currentRenderScale, y: renderPt.y / currentRenderScale };
      const hits = fragmentsAt(pdfPt);

      if (hits.length === 0) {
        selectedFragmentId = null;
        fragmentClickCycle = null;
        renderFragmentList();
        renderCompositeFragmentsOverlay();
        return;
      }

      let target;
      const sameSpot =
        fragmentClickCycle && Math.hypot(fragmentClickCycle.x - pdfPt.x, fragmentClickCycle.y - pdfPt.y) < 4 / currentRenderScale;
      if (sameSpot && hits.some((f) => f.id === fragmentClickCycle.ids[fragmentClickCycle.index])) {
        fragmentClickCycle.index = (fragmentClickCycle.index + 1) % fragmentClickCycle.ids.length;
        target = hits.find((f) => f.id === fragmentClickCycle.ids[fragmentClickCycle.index]);
      } else {
        fragmentClickCycle = { x: pdfPt.x, y: pdfPt.y, ids: hits.map((f) => f.id), index: 0 };
        target = hits[0];
      }
      selectedFragmentId = target.id;
      renderFragmentList();
      renderCompositeFragmentsOverlay();

      if (target.locked) return; // selectable, just not draggable
      fragmentDrag = { fragmentId: target.id, lastPt: renderPt };
      e.preventDefault();
    },
    true
  );

  svg.addEventListener('mousemove', (e) => {
    if (!editLayoutMode) return;
    if (fragmentRotateDrag) {
      const renderPt = getMeasureSvgPoint(e);
      const angle = angleFromCenter(fragmentRotateDrag.centerPt, renderPt);
      // Incremental (from the PREVIOUS mousemove's angle, not the drag's
      // start angle) - same reasoning as the position drag above: it's what
      // lets the Shift fine-factor change moment to moment with no jump,
      // and as a side effect also makes a full-circle drag accumulate
      // correctly instead of the old raw start-to-now angle difference
      // silently wrapping at +/-180.
      let delta = angle - fragmentRotateDrag.lastAngle;
      delta = ((delta + 180) % 360 + 360) % 360 - 180; // normalize into (-180, 180]
      fragmentRotateDrag.lastAngle = angle;
      const fragment = compositeFragments.find((f) => f.id === fragmentRotateDrag.fragmentId);
      if (!fragment) return;
      const fineFactor = e.shiftKey ? 0.1 : 1; // Shift = fine adjustment, 1/10th speed
      fragment.rotation = normalizeRotationDegrees((fragment.rotation || 0) + delta * fineFactor);
      renderCompositeFragmentsOverlay();
      renderFragmentList(); // keeps the numeric rotation input live in sync while dragging
      return;
    }
    if (!fragmentDrag) return;
    const renderPt = getMeasureSvgPoint(e);
    // Incremental (from the PREVIOUS mousemove, not the drag's start point)
    // so the fine-drag factor below can change moment to moment - toggling
    // Shift mid-drag just changes how much the next bit of mouse movement
    // is worth, with no retroactive jump from rescaling the whole drag's
    // total delta the instant the key state changes.
    const dxPt = (renderPt.x - fragmentDrag.lastPt.x) / currentRenderScale;
    const dyPt = (renderPt.y - fragmentDrag.lastPt.y) / currentRenderScale;
    fragmentDrag.lastPt = renderPt;
    const fragment = compositeFragments.find((f) => f.id === fragmentDrag.fragmentId);
    if (!fragment) return;
    const fineFactor = e.shiftKey ? 0.1 : 1; // Shift = fine adjustment, 1/10th speed
    fragment.place_x = Math.max(0, fragment.place_x + dxPt * fineFactor);
    fragment.place_y = Math.max(0, fragment.place_y + dyPt * fineFactor);
    renderCompositeFragmentsOverlay();
  });

  document.addEventListener('mouseup', async () => {
    if (fragmentRotateDrag) {
      const { fragmentId } = fragmentRotateDrag;
      fragmentRotateDrag = null;
      const fragment = compositeFragments.find((f) => f.id === fragmentId);
      if (fragment) await commitFragmentTransform(fragmentId, { rotation: fragment.rotation });
      return;
    }
    if (!fragmentDrag) return;
    const { fragmentId } = fragmentDrag;
    fragmentDrag = null;
    const fragment = compositeFragments.find((f) => f.id === fragmentId);
    if (!fragment) return;
    await commitFragmentTransform(fragmentId, {
      place: { x: fragment.place_x, y: fragment.place_y, width: fragment.place_width, height: fragment.place_height },
    });
  });
}

// ---------- PDF rendering ----------
// Reads the PDF from OPFS if this version has been synced - no network in
// the path of viewing a sheet, per CLAUDE.md - falling back to the
// authenticated network endpoint for versions that were never synced.
async function renderPdf(versionId) {
  exitTakeoffEditMode(); // avoid a stale edit session surviving a version switch
  const statusEl = document.getElementById('pdf-status');
  statusEl.textContent = 'Loading...';
  const canvas = document.getElementById('pdf-canvas');
  const ctx = canvas.getContext('2d');
  // Renders can take a while on complex large-format sheets - if the user
  // switches versions again before this one finishes, the old render task
  // must not paint over the new one. renderToken makes any in-flight render
  // check "is this still the version we're supposed to be showing?" before
  // touching the canvas or status text.
  const renderToken = Symbol();
  currentRenderTask = renderToken;
  // Separate from currentRenderTask (which means "a NEWER render superseded
  // this one") - this means "we gave up waiting on THIS one specifically",
  // via the timeout race below. Kept distinct so an abandoned attempt that
  // does eventually resolve knows not to paint stale content over whatever
  // the timeout's own error message put on screen, without that check ALSO
  // suppressing the timeout error itself in the catch block.
  let timedOut = false;
  try {
    await Promise.race([
      renderPdfAttempt(versionId, renderToken, () => timedOut, canvas, ctx, statusEl),
      new Promise((_, reject) =>
        setTimeout(() => {
          timedOut = true;
          // A PDF.js load/render that neither resolves nor rejects (as
          // opposed to throwing, which the catch below already handled)
          // used to leave the page stuck on "Loading..." forever with no
          // way out - seen specifically on an iOS home-screen (Add to Home
          // Screen) launch, where a background rendering worker can fail
          // to start without the main thread ever hearing back at all.
          // Working theory, not confirmed - this makes the failure visible
          // and recoverable either way instead of an invisible stall.
          reject(new Error('Timed out loading the PDF after 30s.'));
        }, 30000)
      ),
    ]);
  } catch (err) {
    if (currentRenderTask !== renderToken) return; // a newer render already took over
    // Clear rather than leave whatever partially painted before the failure -
    // a blank canvas plus a visible error is much less confusing than a
    // handful of stray lines that look like a rendering glitch.
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    statusEl.innerHTML = `Failed to render PDF: ${escapeHtml(err.message)} <button type="button" id="pdf-retry-btn">Retry</button>`;
    document.getElementById('pdf-retry-btn').addEventListener('click', () => renderPdf(versionId));
  }
}

// Paints the pre-generated preview WebP (burst.py, generated once at
// upload/publish time) as an instant placeholder before the real PDF.js
// vector render starts. Most sheets render fast enough that this never even
// gets to paint before the real render supersedes it, but some sheets -
// seen on a civil sheet with dense hatch/dash linetypes exploded into tens
// of thousands of individual line segments by the CAD plot driver - hand
// PDF.js an operator list so long it has to time-slice execution across
// frames, which visibly paints in over several seconds ("prints" line by
// line) instead of popping in at once. Only checks the LOCAL cache (never
// fetches over the network): the point is a synchronous-ish local read that
// beats the real render to the screen, and per CLAUDE.md's offline design
// the sheets a field user is actually looking at are the ones already
// synced locally anyway - a network fetch here would just add a serial
// round trip ahead of the real PDF fetch for a sheet that has nothing to
// show locally regardless.
// Returns true if it actually painted a placeholder (canvas now holds THIS
// sheet's preview, at the preview's pixel dimensions - or at finalViewport's,
// see below) so the caller can later rescale the view onto the final render
// instead of blindly resetting it - see the comment above the rescale step
// in renderPdfAttempt.
//
// finalViewport, when the caller already knows it (see computeFinalViewport
// in renderPdfAttempt), is the real PDF render's eventual pixel size. When
// given, the canvas is pre-sized to THAT instead of the preview image's own
// (almost always different) resolution, stretching the lower-res preview to
// fill it via drawImage - purely a raster scale, imperceptible for a
// placeholder. This matters because #markup-svg's on-screen box is CSS-tied
// to #pdf-canvas's own width/height (.markup-stage in style.css sizes to its
// canvas child), not just whatever its viewBox claims - so syncing the
// viewBox to finalViewport without ALSO sizing the canvas to match would
// still misplace take-off geometry (stored in raw final-render pixels - see
// getMeasureSvgPoint) even though the numbers look right on paper. Passing
// finalViewport up front is what lets everything be correctly positioned
// from this function's very first paint instead of jumping once the real
// render replaces it.
async function paintCachedPreviewPlaceholder(versionId, renderToken, isTimedOut, canvas, ctx, statusEl, finalViewport) {
  const cachedPreview = await getCachedAsset(versionId, 'preview');
  if (!cachedPreview || isTimedOut() || currentRenderTask !== renderToken) return false;
  let previewUrl;
  try {
    previewUrl = URL.createObjectURL(cachedPreview);
    const img = await loadImage(previewUrl);
    if (isTimedOut() || currentRenderTask !== renderToken) return false; // superseded while the placeholder itself was decoding
    if (finalViewport) {
      canvas.width = finalViewport.width;
      canvas.height = finalViewport.height;
      ctx.drawImage(img, 0, 0, finalViewport.width, finalViewport.height);
      syncOverlayToFinalViewport(finalViewport);
    } else {
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      ctx.drawImage(img, 0, 0);
    }
    statusEl.textContent = 'Loading full detail...';
    userHasZoomedOrPanned = false;
    fitToView();
    return true;
  } catch {
    // Best-effort only - the real render below is what actually matters.
    return false;
  } finally {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
  }
}

// True for sheets the PlanSwift importer built (file is v<rev>_planswift.pdf).
function isPlanswiftRaster(versionId) {
  const v = allVersions.find((x) => x.id === versionId);
  return !!(v && /_planswift/.test(v.pdf_path || ''));
}

function computeFinalViewport(page) {
  const unitViewport = page.getViewport({ scale: 1 });
  const longestPt = Math.max(unitViewport.width, unitViewport.height);
  const maxRenderPx = currentSheet && currentSheet.is_composite ? MAX_RENDER_PX_COMPOSITE : MAX_RENDER_PX;
  currentRenderScale = Math.min(RENDER_SCALE, maxRenderPx / longestPt);
  return page.getViewport({ scale: currentRenderScale });
}

// Take-off geometry is stored in raw pixels of whatever #markup-svg's
// viewBox was at draw time (see getMeasureSvgPoint), which has always been
// the *final* render's pixel dimensions - never any placeholder's differing
// resolution - so this is the only viewBox it's ever correctly positioned
// against. Markups tolerate either since their geometry is normalized 0-1
// fractions. Caller must have already sized #pdf-canvas to the same
// dimensions (see the comment on paintCachedPreviewPlaceholder) - this only
// sets the SVG side of that pairing.
function syncOverlayToFinalViewport(viewport) {
  document.getElementById('markup-svg').setAttribute('viewBox', `0 0 ${viewport.width} ${viewport.height}`);
  if (canTakeoff) renderTakeoffInstances();
  if (earthwork) earthwork.resync();
  if (markupsController) markupsController.resync();
}

// Wraps the real attempt so every exit path - success, supersede, timeout,
// throw - frees what it allocated. Neither of these is released promptly on
// its own: a PDF.js document keeps its parsed page/image caches alive in the
// worker until destroy() (and nothing ever called it, so every sheet or
// version viewed in this tab stayed resident), and iOS Safari holds a
// canvas's backing store - ~100MB for a 6000px sheet render - until GC gets
// around to it, which under pan/zoom pressure on an older iPad is how the
// tab ends up killed and reloaded (the "grey flash") instead.
async function renderPdfAttempt(versionId, renderToken, isTimedOut, canvas, ctx, statusEl) {
  const scratch = { pdf: null, offscreen: null };
  try {
    await renderPdfAttemptInner(versionId, renderToken, isTimedOut, canvas, ctx, statusEl, scratch);
  } finally {
    if (scratch.offscreen) {
      scratch.offscreen.width = 0;
      scratch.offscreen.height = 0;
    }
    if (scratch.pdf && scratch.pdf !== currentPdfDoc) scratch.pdf.destroy();
  }
}

async function renderPdfAttemptInner(versionId, renderToken, isTimedOut, canvas, ctx, statusEl, scratch) {
  const cachedFile = await getCachedAsset(versionId, 'pdf');
  // A fresh object each call, not shared/reused - pdfjsLib.getDocument({data})
  // transfers (detaches) that ArrayBuffer to its worker, so a second
  // getDocument() call against the same buffer object would fail. Blob's
  // own arrayBuffer() is a cheap local re-read each time, unaffected by any
  // prior transfer.
  const loadPdfSource = () =>
    cachedFile ? cachedFile.arrayBuffer().then((data) => ({ data })) : Promise.resolve({ url: `/api/sheet-versions/${versionId}/pdf` });

  // When the PDF is already cached locally, its final render dimensions can
  // be learned right away via a fast structural parse - getViewport() reads
  // the page's mediabox, it doesn't run the content stream, so this is cheap
  // even for the pathological sheets that make the real page.render() below
  // slow (see paintCachedPreviewPlaceholder's comment). Knowing this before
  // painting any placeholder is what lets the placeholder be pre-sized
  // correctly from its first frame. An uncached PDF needs the network fetch
  // below regardless, so there's no fast path available there - falls
  // through to the older behavior (placeholder at its own resolution, no
  // early overlay sync) for that rarer, non-field-ready case.
  let pdf = null;
  let page, viewport;
  if (cachedFile) {
    try {
      pdf = await pdfjsLib.getDocument(await loadPdfSource()).promise;
      scratch.pdf = pdf;
      page = await pdf.getPage(1);
      if (isTimedOut() || currentRenderTask !== renderToken) return;
      viewport = computeFinalViewport(page);
    } catch {
      if (pdf) pdf.destroy();
      pdf = null; // fall through to the normal load path below
      scratch.pdf = null;
    }
  }

  const viewportKnownEarly = !!viewport; // placeholder is then sized to the final render
  const placeholderShown = await paintCachedPreviewPlaceholder(
    versionId,
    renderToken,
    isTimedOut,
    canvas,
    ctx,
    statusEl,
    viewport
  );

  if (!pdf) {
    pdf = await pdfjsLib.getDocument(await loadPdfSource()).promise;
    scratch.pdf = pdf;
    page = await pdf.getPage(1);
    if (isTimedOut() || currentRenderTask !== renderToken) return; // gave up waiting, or superseded while loading
    viewport = computeFinalViewport(page);
  }

  // Render into an offscreen canvas rather than the visible one. This is
  // the same canvas paintCachedPreviewPlaceholder just painted the instant
  // placeholder onto - resizing/drawing into it directly would wipe that
  // placeholder the moment rendering starts (a canvas resize clears its
  // content) and replace it with PDF.js's own slow incremental paint,
  // which is exactly the thing the placeholder exists to hide. Keeping the
  // work off the visible canvas means the placeholder stays up, unbroken,
  // until the real image is fully ready to swap in in one atomic step.
  // Image-only imports (PlanSwift TIFFs wrapped in a PDF) are a single ~30MP
  // raster. Having PDF.js decode that (~110MB RGBA) into a second ~100MB
  // offscreen canvas, on top of the visible canvas, is what kills the tab on
  // an old iPad. The 4000px preview WebP is already on the canvas at the
  // final render size from the placeholder step, so for these sheets that is
  // the render: no decode, no offscreen buffer, same coordinate space.
  const useStretchedPreview = placeholderShown && viewportKnownEarly && isPlanswiftRaster(versionId);
  if (!useStretchedPreview) {
    const offscreen = document.createElement('canvas');
    scratch.offscreen = offscreen;
    offscreen.width = viewport.width;
    offscreen.height = viewport.height;
    const offscreenCtx = offscreen.getContext('2d');
    offscreenCtx.imageSmoothingEnabled = true;
    offscreenCtx.imageSmoothingQuality = 'high';
    await page.render({ canvasContext: offscreenCtx, viewport }).promise;
  }
  if (isTimedOut() || currentRenderTask !== renderToken) return; // gave up waiting, or superseded while rendering

  // Capture the placeholder's view before resizing the canvas out from
  // under it - a canvas resize also resets its CSS layout box, and
  // zoomPan's scale/x/y are expressed against THAT box (see zoomPan.js's
  // fitToView), so swapping to a higher-res canvas without correcting for
  // it would suddenly blow the view up by the resolution ratio. Only valid
  // when a placeholder was actually painted for this sheet this pass -
  // otherwise canvas.width still reflects the previous sheet (or nothing),
  // and the ordinary reset-to-fit below is correct instead.
  const priorScale = zoomPan ? zoomPan.state.scale : null;
  const priorX = zoomPan ? zoomPan.state.x : null;
  const priorY = zoomPan ? zoomPan.state.y : null;
  const priorWidth = canvas.width;

  if (!useStretchedPreview) {
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    ctx.drawImage(scratch.offscreen, 0, 0);
  }

  const priorPdfDoc = currentPdfDoc;
  currentPdfDoc = pdf;
  if (priorPdfDoc && priorPdfDoc !== pdf) priorPdfDoc.destroy();
  currentPdfPage = page;
  currentPdfVersionId = versionId;
  currentViewport = viewport;
  statusEl.textContent = cachedFile ? '(from local cache)' : '';
  syncSheetLinkLayer();
  loadSheetLinks(versionId);
  sheetFind.redraw();
  if (canTakeoff) loadSheetTakeoffInstances();
  if (markupsController) markupsController.resync();

  if (placeholderShown && zoomPan && priorWidth) {
    // Same page, just a higher-resolution canvas - rescale the existing
    // transform by the resolution ratio instead of re-fitting, so whatever
    // the user was looking at (including the default fit-to-view the
    // placeholder itself set up) lands in the exact same screen position
    // rather than snapping back to centered/reset.
    const resolutionRatio = viewport.width / priorWidth;
    zoomPan.state.scale = priorScale / resolutionRatio;
    zoomPan.state.x = priorX;
    zoomPan.state.y = priorY;
    suppressInteractionFlag = true;
    zoomPan.apply();
    suppressInteractionFlag = false;
    if (markupsController) markupsController.repositionPopup();
  } else {
    userHasZoomedOrPanned = false;
    fitToView();
  }
}

function escapeHtml(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;');
}

function syncSheetLinkLayer() {
  const canvas = document.getElementById('pdf-canvas');
  const svg = document.getElementById('markup-svg');
  if (!svg) return;
  svg.setAttribute('viewBox', `0 0 ${canvas.width} ${canvas.height}`);
}

function ensureSheetLinkLayer() {
  const svg = document.getElementById('markup-svg');
  if (!svg) return null;
  let layer = svg.querySelector('#sheet-link-layer');
  if (!layer) {
    layer = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    layer.id = 'sheet-link-layer';
  }
  // Keep links in the same SVG as markups/measure/take-offs so they can
  // actually receive pointer events, but always on TOP of that geometry -
  // a take-off drawn over a link used to sit above it in z-order and both
  // visually cover it and steal its clicks, even though only the hotspot
  // rects themselves have pointer-events enabled (style.css) so this can't
  // shadow clicks meant for a tool anywhere except right on top of a link.
  // appendChild moves an already-present node rather than duplicating it,
  // so re-asserting this on every render keeps it last (topmost) even as
  // other layers get created after it.
  if (svg.lastChild !== layer) svg.appendChild(layer);
  return layer;
}

function renderSheetLinks(links, token) {
  if (token !== sheetLinkLoadToken) return;
  const layer = ensureSheetLinkLayer();
  const canvas = document.getElementById('pdf-canvas');
  if (!layer || !canvas.width || !canvas.height) return;
  layer.innerHTML = '';
  syncSheetLinkLayer();
  pinnedDetails.resetHotspots();

  for (const link of links) {
    const rect = link.rect || {};
    const x = Number(rect.x) * canvas.width;
    const y = Number(rect.y) * canvas.height;
    const w = Number(rect.w) * canvas.width;
    const h = Number(rect.h) * canvas.height;
    if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) continue;

    const hotspot = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    hotspot.classList.add('sheet-link-hotspot');
    hotspot.setAttribute('x', x);
    hotspot.setAttribute('y', y);
    hotspot.setAttribute('width', w);
    hotspot.setAttribute('height', h);
    hotspot.setAttribute('rx', Math.min(8, Math.max(2, Math.min(w, h) * 0.08)));
    hotspot.setAttribute(
      'aria-label',
      `Open ${link.target_sheet_number || 'linked sheet'}${link.target_title ? ` - ${link.target_title}` : ''}`
    );
    if (link.pin) {
      hotspot.classList.add('pinned');
      if (link.pin.check) hotspot.classList.add('pin-check');
    }
    // A mouse hovers for the pinned detail and clicks through to the sheet;
    // touch and pen have no hover, so a tap opens the detail instead.
    let pointerType = 'mouse';
    hotspot.addEventListener('pointerdown', (e) => {
      pointerType = e.pointerType;
    });
    if (link.pin) {
      hotspot.addEventListener('pointerenter', (e) => {
        if (e.pointerType === 'mouse' && e.buttons === 0) pinnedDetails.hoverStart(link, hotspot);
      });
      hotspot.addEventListener('pointerleave', (e) => {
        if (e.pointerType === 'mouse') pinnedDetails.hoverEnd();
      });
    }
    hotspot.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (takeoffLongPressSuppressClick) return; // the long-press just opened the menu
      if (pinnedDetails.pasteClick(link)) return;
      if (!link.pin) window.location.href = sheetUrl(link.target_sheet_id);
      else if (pointerType === 'mouse') window.location.href = pinnedDetails.focusUrl(link.target_sheet_id, link.pin.region);
      else pinnedDetails.openPeek(link, hotspot, { hover: false });
    });
    // Right-click (long-press on iPad) for pinning, or for opening the linked
    // sheet without navigating away from this one.
    hotspot.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!pinnedDetails.isPasting()) showSheetLinkContextMenu(e.clientX, e.clientY, link, hotspot);
    });
    addLongPressContextMenu(hotspot, (x, y) => {
      if (pinnedDetails.isPasting()) return;
      pinnedDetails.closePeek();
      showSheetLinkContextMenu(x, y, link, hotspot);
    });
    layer.appendChild(hotspot);
    pinnedDetails.addHotspot(link, hotspot);
  }
}

// Turns a pinned detail's pop-up into an ordinary floating reference pane.
function keepPinnedDetailOpen({ img, left, top, width, height, versionId, label }) {
  const pane = buildFreezePaneEl({
    id: `${Date.now()}-${++freezePaneIdCounter}`,
    contentEl: img,
    left,
    top,
    pinState: 'off',
    label,
    displayWidth: width,
    displayHeight: height,
    versionId,
  });
  pane.setPinState('sheet');
}

async function loadSheetLinks(versionId) {
  const token = ++sheetLinkLoadToken;
  const layer = ensureSheetLinkLayer();
  if (layer) layer.innerHTML = '';
  pinnedDetails.closePeek();
  pinnedDetails.showLost([]);
  const show = ({ links, lost }) => {
    if (token !== sheetLinkLoadToken) return;
    renderSheetLinks(links, token);
    pinnedDetails.showLost(lost);
  };
  try {
    // Saved copy first so hotspots work with no network, then refresh.
    const cached = await getCachedSheetLinks(projectId, sheetId).catch(() => null);
    if (cached && cached.version_id === versionId) {
      const mine = cached.user_id === currentUserId;
      show(mine ? cached : { links: cached.links.map((l) => ({ ...l, pin: null })), lost: [] });
    }
    // Scope auto-links to the version actually on screen - see the matching
    // comment in sheetLinks.routes.js for why this can't just default to
    // "current" here.
    const qs = versionId ? `?versionId=${encodeURIComponent(versionId)}` : '';
    const data = await api('GET', `/api/projects/${projectId}/sheets/${sheetId}/links${qs}`);
    if (token !== sheetLinkLoadToken) return;
    show(data);
    if (versionId === currentSheet.current_version_id) {
      await cacheSheetLinks(projectId, sheetId, { ...data, version_id: versionId });
      cachePinImages(data.links);
    }
  } catch (err) {
    // Links are helpful navigation sugar, not a blocker for opening a drawing.
    // Keep failures out of the critical render path so sheets stay fast.
    console.warn('Failed to load sheet links', err);
  }
}

// So a detail pinned just before losing signal still opens without it.
async function cachePinImages(links) {
  for (const { pin } of links) {
    if (!pin) continue;
    try {
      if (await getCachedPinImage(pin.image_key)) continue;
      const res = await fetch(pin.image_url, { credentials: 'same-origin' });
      if (res.ok) await cachePinImage(pin.image_key, await res.blob());
    } catch (err) {
      return; // offline - the next load or sync picks it up
    }
  }
}

async function showVersion(versionId) {
  pinnedDetails.endPaste(); // the selected links belong to the version being left
  displayedVersionId = versionId;
  exitOverlay(false);
  await renderPdf(versionId);
  updateVersionBadge();
}

// ---------- Version badge + watermark ----------
function updateVersionBadge() {
  const v = allVersions.find((x) => x.id === displayedVersionId);
  document.getElementById('version-badge-btn').innerHTML = `${v ? v.revision_title : 'Current'} &#9662;`;
  insertSheetLabel(currentSheet, v ? v.title : '');

  const dropdown = document.getElementById('version-dropdown');
  dropdown.innerHTML = '';
  for (const ver of allVersions) {
    const a = document.createElement('a');
    a.href = '#';
    const isCurrent = ver.id === currentSheet.current_version_id;
    a.className = ver.id === displayedVersionId ? 'current' : '';
    a.textContent = `${ver.revision_title}${isCurrent ? ' (current)' : ''}`;
    a.addEventListener('click', (e) => {
      e.preventDefault();
      dropdown.style.display = 'none';
      showVersion(ver.id);
    });
    dropdown.appendChild(a);
  }

  document.getElementById('stale-watermark').style.display =
    displayedVersionId !== currentSheet.current_version_id ? 'block' : 'none';
}

document.getElementById('version-badge-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  const dropdown = document.getElementById('version-dropdown');
  dropdown.style.display = dropdown.style.display === 'none' ? 'block' : 'none';
});
document.addEventListener('click', () => {
  document.getElementById('version-dropdown').style.display = 'none';
});

// ---------- Forward/back through the grid's filtered/searched sheet order ----------
// Distinct from shell.js's visit-history back button (browser-style "where
// I've been") - this steps through whatever order the grid was last filtered
// to, written by viewer.js's renderGrid() into localStorage.
function filteredOrderKey() {
  return `hammgrid-filtered-order:${projectId}`;
}

function setupSheetNavButtons() {
  const backBtn = document.getElementById('sheet-nav-back-btn');
  const forwardBtn = document.getElementById('sheet-nav-forward-btn');
  let order = [];
  try {
    order = JSON.parse(localStorage.getItem(filteredOrderKey())) || [];
  } catch (err) {
    order = [];
  }
  const idx = order.findIndex((id) => String(id) === String(sheetId));
  if (idx === -1) {
    backBtn.disabled = true;
    forwardBtn.disabled = true;
    return;
  }
  backBtn.disabled = idx <= 0;
  forwardBtn.disabled = idx >= order.length - 1;
  backBtn.addEventListener('click', () => {
    if (idx > 0) window.location.href = sheetUrl(order[idx - 1]);
  });
  forwardBtn.addEventListener('click', () => {
    if (idx < order.length - 1) window.location.href = sheetUrl(order[idx + 1]);
  });
}

// ---------- Overlay (replaces the main canvas view in place) ----------
function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('failed to load image'));
    img.src = src;
  });
}

// Fetched once per enterOverlay() call, not on every recompute - align-drag
// and rotate need to re-composite many times per second, and re-fetching two
// preview images from the network on every mousemove would make dragging
// feel laggy for no benefit (the images themselves never change mid-session).
async function loadOverlayImages() {
  const [imgA, imgB] = await Promise.all([
    loadImage(`/api/sheet-versions/${overlayLayers.a}/preview`),
    loadImage(`/api/sheet-versions/${overlayLayers.b}/preview`),
  ]);
  overlayImages = { a: imgA, b: imgB };
  overlayTintedCache = { a: null, b: null };
}

// Grayscale + tint is the expensive part of compositing and never changes
// while dragging, so it's done once per layer here (at the preview's native
// size) and reused every frame. Opaque: white is baked in, so the 'darken'
// composite in computeOverlay behaves exactly as before.
// What a layer is drawn from: normally its preview image, resampled to the
// canonical width. When the layer has been enlarged/reduced to match another
// sheet's scale, a PDF render at the size it's actually shown (overlayHiRes)
// replaces it, and keeps its own pixel width instead.
function layerSource(key) {
  const hi = overlayHiRes[key];
  if (hi) return { img: hi, nw: hi.width, nh: hi.height, width: hi.width };
  const img = overlayImages[key];
  return { img, nw: img.naturalWidth, nh: img.naturalHeight, width: overlayCanonicalWidth || img.naturalWidth };
}

function buildLayerCanvas(key) {
  const { img, nw, nh, width } = layerSource(key);
  // Pre-scaled to the canonical width once (high-quality resample), so each
  // drag frame is a plain 1:1 pixel copy with no resampling.
  const c = document.createElement('canvas');
  c.width = width;
  c.height = Math.round((c.width * nh) / nw);
  const cx = c.getContext('2d');
  cx.fillStyle = 'white';
  cx.fillRect(0, 0, c.width, c.height);
  cx.imageSmoothingEnabled = true;
  cx.imageSmoothingQuality = 'high';
  cx.filter = 'grayscale(1)';
  cx.drawImage(img, 0, 0, c.width, c.height);
  cx.filter = 'none';
  return { c, cx };
}

function getTintedLayer(key, rgb) {
  if (overlayTintedCache[key]) return overlayTintedCache[key];
  const { c, cx } = buildLayerCanvas(key);
  cx.globalCompositeOperation = 'lighten';
  cx.fillStyle = rgb;
  cx.fillRect(0, 0, c.width, c.height);
  cx.globalCompositeOperation = 'source-over';
  overlayTintedCache[key] = c;
  return c;
}

function getGrayLayer(key) {
  const cacheKey = `${key}-gray`;
  if (!overlayTintedCache[cacheKey]) overlayTintedCache[cacheKey] = buildLayerCanvas(key).c;
  return overlayTintedCache[cacheKey];
}

// Transparent ("on top") mode helpers. Same canonical-width pre-scaling as
// buildLayerCanvas, cached per layer in overlayTintedCache.
function scaledLayerCanvas(key) {
  const { img, nw, nh, width } = layerSource(key);
  const c = document.createElement('canvas');
  c.width = width;
  c.height = Math.round((c.width * nh) / nw);
  const cx = c.getContext('2d', { willReadFrequently: true });
  cx.fillStyle = 'white';
  cx.fillRect(0, 0, c.width, c.height);
  cx.imageSmoothingEnabled = true;
  cx.imageSmoothingQuality = 'high';
  return { c, cx, img };
}

// The layer in its own colors (e.g. the map/aerial), opaque.
function getColorLayer(key) {
  const cacheKey = `${key}-color`;
  if (!overlayTintedCache[cacheKey]) {
    const { c, cx, img } = scaledLayerCanvas(key);
    cx.drawImage(img, 0, 0, c.width, c.height);
    overlayTintedCache[cacheKey] = c;
  }
  return overlayTintedCache[cacheKey];
}

// The layer's linework only: darkness becomes opacity, white becomes fully
// transparent, and the lines are painted in `rgb` ("r,g,b").
function getKeyedLayer(key, rgb) {
  const cacheKey = `${key}-keyed-${rgb}`;
  if (!overlayTintedCache[cacheKey]) {
    const { c, cx, img } = scaledLayerCanvas(key);
    cx.drawImage(img, 0, 0, c.width, c.height);
    const [r, g, b] = rgb.split(',').map(Number);
    const data = cx.getImageData(0, 0, c.width, c.height);
    const px = data.data;
    for (let i = 0; i < px.length; i += 4) {
      const gray = (px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) >> 8;
      // Light grays (anti-aliasing fringe, paper tint) fade out fast.
      px[i + 3] = Math.min(255, Math.max(0, (255 - gray) * 1.4 - 10));
      px[i] = r;
      px[i + 1] = g;
      px[i + 2] = b;
    }
    cx.putImageData(data, 0, 0);
    // putImageData replaces pixels, so the white fill is gone: alpha holds.
    overlayTintedCache[cacheKey] = c;
  }
  return overlayTintedCache[cacheKey];
}

function overlayBaseKey() {
  return overlayLayers.b === displayedVersionId ? 'b' : 'a';
}

function rotateVector(x, y, degrees) {
  const r = (degrees * Math.PI) / 180;
  return { x: x * Math.cos(r) - y * Math.sin(r), y: x * Math.sin(r) + y * Math.cos(r) };
}

// Where `other` lands once both layers are moved together so that `base`
// returns to its original position. The lineup between them is unchanged.
function relativeTransform(other, base) {
  const bs = base.scale || 1;
  const d = rotateVector((other.tx - base.tx) / bs, (other.ty - base.ty) / bs, -base.rotation);
  return { tx: d.x, ty: d.y, rotation: other.rotation - base.rotation, scale: (other.scale || 1) / bs };
}

// A -> red, B -> blue, shared -> black, blank -> white. Mirrors
// pyproc/overlay.py's formula exactly (R=gB, G=min(gA,gB), B=gA).
// `fit` re-fits the zoom/pan to the composite - only wanted right after
// entering overlay or toggling A/B visibility, NOT during align-drag or
// rotate, which must preserve whatever zoom/pan the user has dialed in while
// lining things up.
function computeOverlay({ fit = false } = {}) {
  const { showA, showB } = overlayLayers;
  const canvas = document.getElementById('pdf-canvas');
  const imgA = overlayImages.a;
  const imgB = overlayImages.b;
  if (!imgA || !imgB) return;

  // Composite into the SAME pixel space normal single-sheet viewing uses
  // (snapshotted at enterOverlay() time - see overlayCanonicalWidth's own
  // comment), not the overlay preview images' own native resolution. Falls
  // back to the old images-native sizing only defensively, in case this ever
  // runs before enterOverlay() has snapshotted anything.
  const width = overlayCanonicalWidth || Math.max(imgA.naturalWidth, imgB.naturalWidth);
  const height = overlayCanonicalHeight || Math.max(imgA.naturalHeight, imgB.naturalHeight);
  // Assigning width/height reallocates the canvas even when unchanged, which
  // is costly every drag frame - only touch them when the size really differs.
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  // #markup-svg's viewBox is intentionally left untouched here - it should
  // already equal these same canonical dimensions from the last normal
  // renderPdf()/syncSheetLinkLayer() call, and every #markup-svg-based
  // coordinate conversion depends on it staying that way.

  // Draws a cached (already grayscaled/tinted) layer centered, offset by the
  // layer's (tx,ty) and rotated about its own center, scaled from the
  // preview's native size into canonical units.
  function drawLayer(ctx, layerCanvas, transform) {
    // Whole-pixel offsets keep this a straight blit (rotation is always a
    // multiple of 90 degrees); the stored tx/ty stay fractional.
    ctx.save();
    // A scaled layer (sheets drawn at different scales) must be resampled;
    // the unscaled straight blit stays unsmoothed.
    // (A hi-res layer has its own pixel width, so fold that ratio in.)
    let layerScale = (transform.scale || 1) * (width / layerCanvas.width);
    if (Math.abs(layerScale - 1) < 0.002) layerScale = 1;
    ctx.imageSmoothingEnabled = layerScale !== 1;
    ctx.imageSmoothingQuality = 'high';
    ctx.translate(Math.round(width / 2 + transform.tx), Math.round(height / 2 + transform.ty));
    ctx.rotate((transform.rotation * Math.PI) / 180);
    if (layerScale !== 1) ctx.scale(layerScale, layerScale);
    ctx.drawImage(layerCanvas, -Math.round(layerCanvas.width / 2), -Math.round(layerCanvas.height / 2));
    ctx.restore();
  }

  // The base layer (the version that was on screen when overlay started)
  // always draws untransformed, because take-off geometry lives in its
  // coordinate space and never moves. The other layer is placed relative to
  // it, and keeps that placement when viewed alone, so take-offs traced on
  // the base sheet stay lined up over the other drawing. Parts of it shifted
  // past the base page's edges are clipped.
  const baseKey = overlayBaseKey();
  const otherKey = baseKey === 'a' ? 'b' : 'a';
  const placement = {
    [baseKey]: { tx: 0, ty: 0, rotation: 0 },
    [otherKey]: relativeTransform(overlayTransform[otherKey], overlayTransform[baseKey]),
  };

  const ctx = canvas.getContext('2d');
  ctx.filter = 'none';
  ctx.globalCompositeOperation = 'source-over';
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, width, height);

  if (overlayTransparent) {
    // "On top" mode: the base sheet (the one you started on) keeps its own
    // colors, and the other sheet's white is keyed out so only its linework
    // lands on top. Use for a floor plan over a map/aerial.
    const baseShown = baseKey === 'a' ? showA : showB;
    const otherShown = baseKey === 'a' ? showB : showA;
    if (baseShown) drawLayer(ctx, getColorLayer(baseKey), placement[baseKey]);
    if (otherShown) {
      ctx.globalAlpha = overlayOpacity;
      drawLayer(ctx, getKeyedLayer(otherKey, overlayLineColor), placement[otherKey]);
      ctx.globalAlpha = 1;
    }
  } else if (showA && showB) {
    // tinted A = (255, gA, gA), tinted B = (gB, gB, 255); darken (per-channel
    // min) of B over A yields (gB, min(gA,gB), gA) - same as before, but the
    // grayscale/tint work is cached per layer.
    drawLayer(ctx, getTintedLayer('a', 'rgb(255,0,0)'), placement.a);
    ctx.globalCompositeOperation = 'darken';
    drawLayer(ctx, getTintedLayer('b', 'rgb(0,0,255)'), placement.b);
    ctx.globalCompositeOperation = 'source-over';
  } else if (showA) {
    drawLayer(ctx, getGrayLayer('a'), placement.a);
  } else if (showB) {
    drawLayer(ctx, getGrayLayer('b'), placement.b);
  }
  document.getElementById('pdf-status').textContent = '';
  if (fit) fitToView();
}

// Drag-align and rotate can fire many times a second (mousemove, or a user
// rapid-clicking rotation angles) - a full-resolution pixel composite on
// every single event would visibly lag, so recomputes are coalesced to at
// most one per animation frame.
function scheduleOverlayRecompute() {
  if (overlayRecomputeQueued) return;
  overlayRecomputeQueued = true;
  requestAnimationFrame(() => {
    overlayRecomputeQueued = false;
    computeOverlay();
  });
}

function setupOverlayAlignDrag() {
  const wrapEl = document.getElementById('zoom-wrap');
  function startAlignDrag(e) {
    if (!overlayActive || !overlayAlignActive) return;
    // Single-finger only, same convention as every other touch-drag in this
    // file - a second finger resting down mid-drag shouldn't jump the
    // tracked point to a different touch.
    if (e.touches && e.touches.length > 1) return;
    e.preventDefault();
    const p = clientPointFromEvent(e);
    const t = overlayTransform[overlayAlignTarget];
    overlayDrag = { startX: p.x, startY: p.y, origTx: t.tx, origTy: t.ty };
  }
  function moveAlignDrag(e) {
    if (!overlayDrag) return;
    if (e.touches && e.touches.length > 1) return;
    e.preventDefault();
    const p = clientPointFromEvent(e);
    const scale = zoomPan ? zoomPan.state.scale : 1;
    const t = overlayTransform[overlayAlignTarget];
    let dx = (p.x - overlayDrag.startX) / scale;
    let dy = (p.y - overlayDrag.startY) / scale;
    // The base layer is pinned on screen, so adjusting it moves the other
    // layer exactly opposite the drag - even if the base has a saved rotation.
    if (overlayAlignTarget === overlayBaseKey()) ({ x: dx, y: dy } = rotateVector(dx, dy, t.rotation));
    else {
      // The other layer is placed relative to a (normally untouched) base:
      // undo the base's rotation/scale so it follows the pointer exactly.
      const base = overlayTransform[overlayBaseKey()];
      ({ x: dx, y: dy } = rotateVector(dx, dy, base.rotation));
      dx *= base.scale || 1;
      dy *= base.scale || 1;
    }
    t.tx = overlayDrag.origTx + dx;
    t.ty = overlayDrag.origTy + dy;
    scheduleOverlayRecompute();
  }
  function endAlignDrag() {
    if (!overlayDrag) return;
    const t = overlayTransform[overlayAlignTarget];
    const moved = t.tx !== overlayDrag.origTx || t.ty !== overlayDrag.origTy;
    overlayDrag = null;
    if (moved) saveOverlayAlignment();
  }
  wrapEl.addEventListener('mousedown', startAlignDrag);
  window.addEventListener('mousemove', moveAlignDrag);
  window.addEventListener('mouseup', endAlignDrag);
  // Touch equivalents - zoomPan.js's own touch pan/pinch already checks
  // isPanBlocked() (see setupZoomPan's isPanBlocked, which returns true
  // whenever overlayAlignActive is set) and bails out entirely while align
  // mode is on, so a one-finger touch here is free to mean "drag to align"
  // instead of competing with panning the whole sheet.
  wrapEl.addEventListener('touchstart', startAlignDrag, { passive: false });
  window.addEventListener('touchmove', moveAlignDrag, { passive: false });
  window.addEventListener('touchend', (e) => {
    if (e.touches.length > 0) return; // wait for every finger to lift, same as the take-off edit tools' touchend handling
    endAlignDrag();
  });
}

function syncOverlayRotateGroup() {
  const rotation = overlayTransform[overlayAlignTarget].rotation;
  document.querySelectorAll('#overlay-rotate-group button').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.rotation) === rotation);
  });
}

function wireOverlayControls() {
  const aChip = document.getElementById('overlay-toggle-a-chip');
  const bChip = document.getElementById('overlay-toggle-b-chip');
  document.getElementById('overlay-toggle-a').addEventListener('change', (e) => {
    // A stray toggle mid-arm would leave freezeOverlaySourceLayer pointing
    // at a layer that's no longer the single visible one - disarm rather
    // than let a capture get mislabeled/ambiguous.
    if (freezeArmed) disarmFreezePane();
    overlayLayers.showA = e.target.checked;
    aChip.classList.toggle('checked', e.target.checked);
    computeOverlay({ fit: true });
  });
  document.getElementById('overlay-toggle-b').addEventListener('change', (e) => {
    if (freezeArmed) disarmFreezePane();
    overlayLayers.showB = e.target.checked;
    bChip.classList.toggle('checked', e.target.checked);
    computeOverlay({ fit: true });
  });

  const targetGroup = document.getElementById('overlay-target-group');
  targetGroup.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      overlayAlignTarget = btn.dataset.target;
      targetGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
      syncOverlayRotateGroup();
    });
  });

  const rotateGroup = document.getElementById('overlay-rotate-group');
  rotateGroup.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      overlayTransform[overlayAlignTarget].rotation = Number(btn.dataset.rotation);
      rotateGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
      computeOverlay();
      saveOverlayAlignment();
    });
  });

  const alignBtn = document.getElementById('overlay-align-btn');
  alignBtn.addEventListener('click', () => {
    // Align and Flag both claim a drag on the drawing.
    if (!overlayAlignActive && markupsController) markupsController.forceSelectTool();
    overlayAlignActive = !overlayAlignActive;
    alignBtn.classList.toggle('active', overlayAlignActive);
    document.getElementById('zoom-wrap').classList.toggle('align-active', overlayAlignActive);
    document.getElementById('overlay-adjusting-group').hidden = !overlayAlignActive;
  });

  const transChip = document.getElementById('overlay-transparent-chip');
  const transOpts = document.getElementById('overlay-transparent-opts');
  document.getElementById('overlay-transparent').addEventListener('change', (e) => {
    overlayTransparent = e.target.checked;
    if (overlayTransparent) {
      // Dragging should move the sheet that's on top, not the one underneath.
      overlayAlignTarget = overlayBaseKey() === 'a' ? 'b' : 'a';
      targetGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.target === overlayAlignTarget));
      syncOverlayRotateGroup();
    }
    transChip.classList.toggle('checked', overlayTransparent);
    transOpts.style.display = overlayTransparent ? 'inline-flex' : 'none';
    computeOverlay();
  });
  document.getElementById('overlay-match-scale-btn').addEventListener('click', () => matchOverlayScale());
  document.getElementById('overlay-scale-pct').addEventListener('change', (e) => {
    const pct = Number(e.target.value);
    if (!(pct > 0)) return syncOverlayScaleInput();
    const baseKey = overlayBaseKey();
    overlayTransform[baseKey === 'a' ? 'b' : 'a'].scale = (pct / 100) * (overlayTransform[baseKey].scale || 1);
    computeOverlay();
    saveOverlayAlignment();
    updateOverlayHiRes();
  });
  document.getElementById('overlay-opacity').addEventListener('input', (e) => {
    overlayOpacity = Number(e.target.value) / 100;
    scheduleOverlayRecompute();
  });
  document.getElementById('overlay-line-color').addEventListener('change', (e) => {
    overlayLineColor = e.target.value;
    computeOverlay();
  });

  document.getElementById('overlay-reset-btn').addEventListener('click', () => {
    // Position and rotation only - the scale comes from the sheets' own
    // scales (Match scale), so it isn't thrown away here.
    overlayTransform[overlayAlignTarget] = { tx: 0, ty: 0, rotation: 0, scale: overlayTransform[overlayAlignTarget].scale || 1 };
    syncOverlayRotateGroup();
    computeOverlay();
    saveOverlayAlignment();
  });

  document.getElementById('overlay-exit-btn').addEventListener('click', () => exitOverlay(true));

  document.getElementById('overlay-export-btn').addEventListener('click', exportOverlayImage);
}

// Downloads exactly what's on screen - the same canvas computeOverlay just
// composited into, at whatever alignment/rotation is currently dialed in -
// as a flat PNG. Lossless rather than WebP: this is meant to be dropped
// into a submittal/RFI or printed, not stored, so file size matters less
// than avoiding another lossy generation on top of the preview it's already
// composited from.
function exportOverlayImage() {
  const canvas = document.getElementById('pdf-canvas');
  if (!overlayActive || !canvas.width) return;
  const versionLabel = (id) => {
    const v = allVersions.find((ver) => ver.id === id);
    return v ? v.revision_title : overlayExtraVersionLabels.get(id) || String(id);
  };
  const safe = (s) => String(s).replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '');
  const filename = `overlay-${safe(currentSheet.sheet_number)}-${safe(versionLabel(overlayLayers.a))}-vs-${safe(versionLabel(overlayLayers.b))}.png`;
  canvas.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }, 'image/png');
}

async function enterOverlay(aVersionId, bVersionId) {
  if (freezeArmed) disarmFreezePane();
  pinnedDetails.endPaste(); // links are hidden during overlay
  overlayActive = true;
  // #pdf-canvas still holds whatever normal renderPdf() last rendered here
  // (showVersion always calls renderPdf() right after exitOverlay(), so this
  // is never stale overlay-session state) - snapshot it as this session's
  // canonical coordinate space before computeOverlay() ever touches the
  // canvas. See overlayCanonicalWidth's own comment for why this matters.
  const canonicalCanvas = document.getElementById('pdf-canvas');
  overlayCanonicalWidth = canonicalCanvas.width;
  overlayCanonicalHeight = canonicalCanvas.height;
  overlayLayers = { a: aVersionId, b: bVersionId, showA: true, showB: true };
  overlayTransform = { a: { tx: 0, ty: 0, rotation: 0, scale: 1 }, b: { tx: 0, ty: 0, rotation: 0, scale: 1 } };
  overlayAlignTarget = 'b';
  overlayAlignActive = false;
  overlayTransparent = false;
  overlayOpacity = 1;
  overlayLineColor = '0,0,0';
  overlayHiRes = {};
  overlayHiResToken++;
  document.getElementById('markup-svg').style.display = 'none';
  // Re-show immediately if a take-off tool/edit was already armed coming
  // into overlay - unlike freeze pane (disarmed above), take-off should
  // survive the transition since its geometry isn't version-specific.
  syncTakeoffOverlaySvgVisibility();
  clearMeasure();
  // Any already-pinned pane whose captured version happens to be one side of
  // THIS pairing should light up immediately, not just ones captured while
  // already overlaying.
  refreshFreezePaneOverlayColors();

  let bar = document.getElementById('overlay-controls-bar');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'overlay-controls-bar';
    bar.className = 'card';
    bar.style.margin = '10px 12px 0';
    document.querySelector('.sheet-canvas-area').insertBefore(bar, document.getElementById('zoom-wrap'));
  }
  bar.innerHTML = `
    <div class="overlay-controls">
      <div class="overlay-controls-group">
        <label class="chip-toggle checked" id="overlay-toggle-a-chip"><input type="checkbox" id="overlay-toggle-a" checked><span class="dot"></span>A (red)</label>
        <label class="chip-toggle checked" id="overlay-toggle-b-chip"><input type="checkbox" id="overlay-toggle-b" checked><span class="dot"></span>B (blue)</label>
      </div>
      <div class="overlay-controls-group" id="overlay-adjusting-group" hidden>
        <span class="overlay-controls-label">Adjusting</span>
        <div class="segmented" id="overlay-target-group">
          <button type="button" data-target="a">A</button>
          <button type="button" data-target="b" class="active">B</button>
        </div>
      </div>
      <div class="overlay-controls-group">
        <button type="button" id="overlay-align-btn" title="Drag the drawing to align it">Align</button>
        <div class="segmented" id="overlay-rotate-group">
          <button type="button" data-rotation="0" class="active">0&deg;</button>
          <button type="button" data-rotation="90">90&deg;</button>
          <button type="button" data-rotation="180">180&deg;</button>
          <button type="button" data-rotation="270">270&deg;</button>
        </div>
        <button type="button" id="overlay-reset-btn">Reset</button>
      </div>
      <div class="overlay-controls-group" id="overlay-scale-group" hidden>
        <button type="button" id="overlay-match-scale-btn" title="Resize the overlaid sheet so both drawings are at the same real-world scale, using each sheet's set scale">Match scale</button>
        <label class="overlay-controls-label" title="Size of the overlaid sheet relative to the one you started on">Size <input type="number" id="overlay-scale-pct" min="0.1" step="any" style="width:70px"> %</label>
      </div>
      <div class="overlay-controls-group">
        <label class="chip-toggle" id="overlay-transparent-chip" title="Keep this sheet as is and lay the other sheet's linework on top, with its white made transparent"><input type="checkbox" id="overlay-transparent"><span class="dot"></span>On top</label>
        <span id="overlay-transparent-opts" style="display:none;align-items:center;gap:6px;">
          <input type="range" id="overlay-opacity" min="20" max="100" value="100" title="Opacity of the overlaid linework">
          <select id="overlay-line-color" title="Color of the overlaid linework">
            <option value="0,0,0">Black</option>
            <option value="255,0,0">Red</option>
            <option value="0,80,255">Blue</option>
            <option value="255,255,255">White</option>
          </select>
        </span>
      </div>
      <div class="overlay-controls-group">
        <button type="button" id="overlay-export-btn" title="Download the current overlay as an image">Export</button>
      </div>
      <button type="button" id="overlay-exit-btn">Exit overlay</button>
    </div>
  `;
  wireOverlayControls();
  nameOverlayChips(aVersionId, bVersionId);

  const statusEl = document.getElementById('pdf-status');
  statusEl.textContent = 'Loading overlay...';
  const [, saved] = await Promise.all([loadOverlayImages(), loadOverlayAlignment(aVersionId, bVersionId)]);
  // Exited or switched to a different pair while loading - don't clobber it.
  if (!overlayActive || overlayLayers.a !== aVersionId || overlayLayers.b !== bVersionId) return;
  if (saved) {
    overlayTransform = { a: saved[aVersionId], b: saved[bVersionId] };
    syncOverlayRotateGroup();
  }
  computeOverlay({ fit: true });
  syncOverlayScaleInput();
  if (saved && [saved[aVersionId], saved[bVersionId]].some((t) => t.tx || t.ty || t.rotation || t.scale !== 1)) {
    showToast('Applied saved alignment. Use Reset to clear it.');
  }
  // First time these two sheets are overlaid: bring the other one to the
  // same real-world scale as the sheet you started on.
  if (!saved) matchOverlayScale({ auto: true });
  else updateOverlayHiRes();
}

// Largest hi-res layer, in pixels (width x height) - keeps iPad memory sane.
const OVERLAY_HIRES_MAX_PIXELS = 12e6;

// When the overlaid sheet is shown larger or smaller than its preview image
// (Match scale / Size %), redraw it from its PDF at the size it's displayed so
// its linework stays crisp. A failed render (e.g. offline) leaves the preview.
async function updateOverlayHiRes() {
  if (!overlayActive) return;
  const token = ++overlayHiResToken;
  const baseKey = overlayBaseKey();
  const otherKey = baseKey === 'a' ? 'b' : 'a';
  const rel = (overlayTransform[otherKey].scale || 1) / (overlayTransform[baseKey].scale || 1);
  if (Math.abs(rel - 1) < 0.002) {
    if (overlayHiRes[otherKey]) {
      delete overlayHiRes[otherKey];
      overlayTintedCache = {};
      computeOverlay();
    }
    return;
  }
  const layers = { ...overlayLayers };
  const statusEl = document.getElementById('pdf-status');
  statusEl.textContent = 'Sharpening overlay...';
  let pdf;
  try {
    pdf = await pdfjsLib.getDocument({ url: `/api/sheet-versions/${layers[otherKey]}/pdf` }).promise;
    const page = await pdf.getPage(1);
    const unit = page.getViewport({ scale: 1 });
    let width = Math.max(200, overlayCanonicalWidth * rel);
    const pixels = width * (width * unit.height / unit.width);
    if (pixels > OVERLAY_HIRES_MAX_PIXELS) width *= Math.sqrt(OVERLAY_HIRES_MAX_PIXELS / pixels);
    const viewport = page.getViewport({ scale: width / unit.width });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const cx = canvas.getContext('2d');
    cx.fillStyle = 'white';
    cx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: cx, viewport }).promise;
    // Superseded (another scale change, exit, or a different pair) - drop it.
    if (token !== overlayHiResToken || !overlayActive || overlayLayers.a !== layers.a || overlayLayers.b !== layers.b) return;
    overlayHiRes[otherKey] = canvas;
    overlayTintedCache = {};
    computeOverlay();
  } catch (err) {
    if (token === overlayHiResToken) statusEl.textContent = '';
  } finally {
    if (pdf) pdf.destroy();
  }
}

// Whether the layer that isn't the base is a different sheet (so its scale can
// differ). Two versions of the same sheet share one scale.
function overlayOtherSheetInfo() {
  const info = overlayExtraVersionSheets.get(overlayLayers[overlayBaseKey() === 'a' ? 'b' : 'a']);
  if (!info || (info.sheetId === Number(sheetId) && String(info.projectId) === String(projectId))) return null;
  return info;
}

function syncOverlayScaleInput() {
  const group = document.getElementById('overlay-scale-group');
  if (!group) return;
  group.hidden = !overlayOtherSheetInfo();
  const baseKey = overlayBaseKey();
  const rel = (overlayTransform[baseKey === 'a' ? 'b' : 'a'].scale || 1) / (overlayTransform[baseKey].scale || 1);
  document.getElementById('overlay-scale-pct').value = Math.round(rel * 10000) / 100;
}

const overlayPageWidthCache = new Map(); // version id -> page width in PDF points
async function overlayPageWidthPt(versionId) {
  if (overlayPageWidthCache.has(versionId)) return overlayPageWidthCache.get(versionId);
  const pdf = await pdfjsLib.getDocument({ url: `/api/sheet-versions/${versionId}/pdf` }).promise;
  try {
    const page = await pdf.getPage(1);
    const width = page.getViewport({ scale: 1 }).width;
    overlayPageWidthCache.set(versionId, width);
    return width;
  } finally {
    pdf.destroy();
  }
}

// Sizes the overlaid sheet so a foot on it is the same length as a foot on the
// base sheet, from each sheet's own set scale (ft per paper inch) and page size.
async function matchOverlayScale({ auto = false } = {}) {
  if (!overlayActive) return;
  const info = overlayOtherSheetInfo();
  if (!info) {
    if (!auto) showToast('Both layers are the same sheet, so they already share a scale.');
    return;
  }
  const baseFpi = scaleFeetPerInch;
  const otherFpi = info.scaleFeetPerInch;
  if (!(baseFpi > 0) || !(otherFpi > 0)) {
    if (!auto) showToast(`Set a scale on ${baseFpi > 0 ? 'the overlaid sheet' : 'this sheet'} first, then Match scale.`, 'error');
    return;
  }
  const layers = { ...overlayLayers };
  const baseKey = overlayBaseKey();
  const otherKey = baseKey === 'a' ? 'b' : 'a';
  let otherPts;
  try {
    otherPts = await overlayPageWidthPt(layers[otherKey]);
  } catch (err) {
    if (!auto) showToast("Couldn't read the overlaid sheet's page size.", 'error');
    return;
  }
  // Exited or switched pair while the PDF loaded.
  if (!overlayActive || overlayLayers.a !== layers.a || overlayLayers.b !== layers.b) return;
  const basePts = overlayCanonicalWidth / currentRenderScale;
  let ratio = (otherPts * otherFpi) / (basePts * baseFpi);
  if (Math.abs(ratio - 1) < 0.001) ratio = 1;
  overlayTransform[otherKey].scale = ratio * (overlayTransform[baseKey].scale || 1);
  computeOverlay({ fit: true });
  syncOverlayScaleInput();
  saveOverlayAlignment();
  updateOverlayHiRes();
  showToast(
    ratio === 1
      ? 'Both sheets are already at the same scale.'
      : `Sized to match: ${scaleLabelFor(otherFpi)} sheet at ${Math.round(ratio * 10000) / 100}% against ${scaleLabelFor(baseFpi)}.`
  );
}

// With a layer from another project, "A"/"B" alone doesn't say which drawing
// is which color (the order follows publish date), so name both chips.
function nameOverlayChips(aVersionId, bVersionId) {
  if (![aVersionId, bVersionId].some((id) => overlayOtherProjectVersionIds.has(id))) return;
  for (const [key, versionId] of [['a', aVersionId], ['b', bVersionId]]) {
    const name = overlayOtherProjectVersionIds.has(versionId)
      ? overlayExtraVersionLabels.get(versionId)
      : `${currentSheet.sheet_number} (this project)`;
    document.getElementById(`overlay-toggle-${key}-chip`).append(`: ${name}`);
  }
}

// ---------- Flagging during overlay ----------
// A flag belongs to one sheet, so the user says which of the two drawings it's
// for. Names the color next to the letter since that's the easy thing to forget.
const OVERLAY_SIDES = [
  { key: 'a', name: 'A (Red)' },
  { key: 'b', name: 'B (Blue)' },
];

function overlayVersionInfo(versionId) {
  const own = allVersions.find((v) => v.id === versionId);
  if (own) {
    return { sheetId: Number(sheetId), projectId, label: `${currentSheet.sheet_number} - ${own.revision_title}` };
  }
  const other = overlayExtraVersionSheets.get(versionId);
  return other && { ...other, label: overlayExtraVersionLabels.get(versionId) };
}

// A box drawn on screen is in the base layer's coordinates. This converts it
// (normalized 0-1) to where it falls on the other layer's own page, undoing
// that layer's alignment shift and rotation - see computeOverlay.
function overlayRectOnLayer(rect, key) {
  const baseKey = overlayBaseKey();
  if (key === baseKey) return rect;
  const place = relativeTransform(overlayTransform[key], overlayTransform[baseKey]);
  const img = overlayImages[key];
  const width = overlayCanonicalWidth;
  const height = overlayCanonicalHeight;
  const layerHeight = (width * img.naturalHeight) / img.naturalWidth;
  const corners = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([cx, cy]) => {
    const d = rotateVector(
      (rect.x + cx * rect.w) * width - width / 2 - place.tx,
      (rect.y + cy * rect.h) * height - height / 2 - place.ty,
      -place.rotation
    );
    const s = place.scale || 1;
    return { x: d.x / s / width + 0.5, y: d.y / s / layerHeight + 0.5 };
  });
  const xs = corners.map((c) => c.x);
  const ys = corners.map((c) => c.y);
  const w = Math.min(1, Math.max(...xs) - Math.min(...xs));
  const h = Math.min(1, Math.max(...ys) - Math.min(...ys));
  const clamp = (v, max) => Math.min(Math.max(v, 0), max);
  return { x: clamp(Math.min(...xs), 1 - w), y: clamp(Math.min(...ys), 1 - h), w, h };
}

function openOverlayFlagModal(rect) {
  const layers = { ...overlayLayers };
  const info = { a: overlayVersionInfo(layers.a), b: overlayVersionInfo(layers.b) };
  if (!info.a || !info.b || !overlayImages.a || !overlayImages.b) {
    showToast('The overlay is still loading - try the flag again in a moment.', 'error');
    return;
  }
  // Step 1: which drawing.
  openModal(`
    <h2>Which drawing is this flag on?</h2>
    <div class="overlay-flag-choices">
      ${OVERLAY_SIDES.map(
        (s) => `<button type="button" class="overlay-flag-choice overlay-flag-choice-${s.key}" data-side="${s.key}">
          <strong>${s.name}</strong><span></span></button>`
      ).join('')}
    </div>
    <div class="modal-actions"><button type="button" id="modal-cancel">Cancel</button></div>
  `);
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.querySelectorAll('.overlay-flag-choice').forEach((btn) => {
    const { key, name } = OVERLAY_SIDES.find((s) => s.key === btn.dataset.side);
    btn.querySelector('span').textContent = info[key].label;
    btn.addEventListener('click', () => openOverlayFlagDetails(rect, key, name, info, layers));
  });
}

// Step 2: the same Description / Comment / Tags fields as the normal flag
// popup. That popup hangs off a flag on the sheet being viewed, which a flag
// on the other drawing isn't, so the flag is created when this is saved.
function openOverlayFlagDetails(rect, key, name, info, layers) {
  const target = info[key];
  openModal(`
    <h2>Flag on ${name}</h2>
    <p class="overlay-flag-target" style="margin:0 0 8px;"></p>
    <div class="overlay-flag-fields">
      <input type="text" id="overlay-flag-desc" class="markup-popup-flag-desc" placeholder="Description">
      <textarea id="overlay-flag-comment" class="markup-popup-flag-comment" rows="6" placeholder="Comment"></textarea>
      <input type="text" id="overlay-flag-tags" class="markup-popup-flag-tag" placeholder="Tags (comma-separated)" list="overlay-flag-tag-options">
    </div>
    <datalist id="overlay-flag-tag-options"></datalist>
    <div class="modal-actions">
      <button type="button" id="modal-cancel">Cancel</button>
      <button type="button" class="primary" id="overlay-flag-save">Save</button>
    </div>
  `);
  document.querySelector('.overlay-flag-target').textContent = target.label;
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('overlay-flag-desc').focus();
  // Same tag suggestions the normal flag popup offers (tags already used in this project).
  api('GET', `/api/projects/${projectId}/flags`)
    .then(({ flags }) => {
      const list = document.getElementById('overlay-flag-tag-options');
      if (!list) return;
      const tags = [...new Set(flags.flatMap((f) => f.geometry.tags || []))].sort();
      list.innerHTML = tags.map((t) => `<option value="${t.replace(/"/g, '&quot;')}"></option>`).join('');
    })
    .catch(() => {});
  document.getElementById('overlay-flag-save').addEventListener('click', async () => {
    const description = document.getElementById('overlay-flag-desc').value.trim();
    const comment = document.getElementById('overlay-flag-comment').value;
    const tags = [
      ...new Set(document.getElementById('overlay-flag-tags').value.split(',').map((t) => t.trim()).filter(Boolean)),
    ];
    // Comparing two versions of one sheet, the flag shows on every version,
    // so position it against the current one when that's in the overlay.
    let positionKey = key;
    if (info.a.sheetId === info.b.sheetId) {
      if (layers.a === currentSheet.current_version_id) positionKey = 'a';
      else if (layers.b === currentSheet.current_version_id) positionKey = 'b';
    }
    const geometry = { ...overlayRectOnLayer(rect, positionKey), description, comment, tags, flagged_on: target.label };
    closeModal();
    const markup = await markupsController.createFlag(geometry, target);
    if (markup) showToast(`Flag added to ${name}: ${target.label}. Exit the overlay to see it.`, 'success');
  });
}

// ---------- Saved overlay alignment ----------
// Every drag/rotate/reset is saved per version pair (server-side, shared by
// everyone, see overlay_alignments in schema.sql) so re-overlaying the same
// two drawings comes back already lined up. tx/ty are stored as fractions of
// the composite's size so they survive a different render resolution.
// localStorage mirrors it for offline use on the iPad.
function overlayAlignmentStorageKey(idA, idB) {
  return `overlayAlignment:${Math.min(idA, idB)}:${Math.max(idA, idB)}`;
}

function normalizedTransform(t) {
  return { tx: t.tx / overlayCanonicalWidth, ty: t.ty / overlayCanonicalHeight, rotation: t.rotation, scale: t.scale || 1 };
}

function canonicalTransform(t) {
  return {
    tx: (Number(t && t.tx) || 0) * overlayCanonicalWidth,
    ty: (Number(t && t.ty) || 0) * overlayCanonicalHeight,
    rotation: Number(t && t.rotation) || 0,
    scale: Number(t && t.scale) > 0 ? Number(t.scale) : 1,
  };
}

// Returns { [versionId]: {tx, ty, rotation} } in canonical units, or null.
async function loadOverlayAlignment(idA, idB) {
  let transforms = null;
  try {
    ({ transforms } = await api('GET', `/api/sheet-versions/${idA}/alignment?with=${idB}`));
  } catch (err) {
    try {
      transforms = JSON.parse(localStorage.getItem(overlayAlignmentStorageKey(idA, idB)));
    } catch (e) {
      transforms = null;
    }
  }
  if (!transforms) return null;
  return { [idA]: canonicalTransform(transforms[idA]), [idB]: canonicalTransform(transforms[idB]) };
}

function saveOverlayAlignment() {
  if (!overlayActive || !overlayCanonicalWidth || !overlayCanonicalHeight) return;
  const { a, b } = overlayLayers;
  const transforms = { [a]: normalizedTransform(overlayTransform.a), [b]: normalizedTransform(overlayTransform.b) };
  try {
    localStorage.setItem(overlayAlignmentStorageKey(a, b), JSON.stringify(transforms));
  } catch (e) {
    // storage blocked/full - the server copy still works online
  }
  api('PUT', `/api/sheet-versions/${a}/alignment?with=${b}`, { transforms }).catch(() => {});
}

function exitOverlay(rerender) {
  if (!overlayActive) return;
  if (freezeArmed) disarmFreezePane();
  overlayActive = false;
  overlayHiRes = {}; // free the big canvases
  overlayHiResToken++;
  overlayAlignActive = false;
  overlayDrag = null;
  document.getElementById('zoom-wrap').classList.remove('align-active');
  const svg = document.getElementById('markup-svg');
  svg.style.display = '';
  // .overlay-takeoff-active has no JS-side overlayActive guard in its CSS
  // rule (see style.css) - strip it here so a stuck class can never
  // wrongly hide non-take-off layers once overlay is gone.
  svg.classList.remove('overlay-takeoff-active', 'overlay-flag-active');
  const bar = document.getElementById('overlay-controls-bar');
  if (bar) bar.remove();
  // Outside overlay there's no A/B pairing for a pane's versionId to be
  // "one side of" - clear the color-coding rather than leave a stale
  // blue/red border hanging around with no overlay context to explain it.
  refreshFreezePaneOverlayColors();
  if (rerender) renderPdf(displayedVersionId);
}

// Sheets from every project in the "View Multiple" set (or just this project
// when opened normally), each tagged with its project name so the picker can
// group by project. Version ids are globally unique and the version file
// endpoints aren't project-scoped, so an overlay can pair versions across projects.
async function loadOverlayCandidateSheets() {
  const ids = [String(projectId)];
  if (combinedProjectIds) {
    for (const raw of combinedProjectIds.split(',')) {
      const id = raw.trim();
      if (id && !ids.includes(id)) ids.push(id);
    }
  }
  const multi = ids.length > 1;
  const lists = await Promise.all(
    ids.map(async (id) => {
      const [{ sheets }, projRes] = await Promise.all([
        api('GET', `/api/projects/${id}/sheets`),
        multi ? api('GET', `/api/projects/${id}`).catch(() => null) : Promise.resolve(null),
      ]);
      const name = projRes && projRes.project ? projRes.project.name : `Project ${id}`;
      return sheets.map((s) => ({ ...s, _projectId: id, _projectName: name, _otherProject: id !== String(projectId) }));
    })
  );
  return { sheets: lists.flat(), multi };
}

// Source toggle in the picker: this project (or the "View Multiple" set), or
// any one other project. Remembered per base project on this device.
function overlaySourceKey() {
  return `overlaySource:${projectId}`;
}
function getOverlaySource() {
  try {
    const v = JSON.parse(localStorage.getItem(overlaySourceKey()));
    return { other: !!(v && v.other), otherProjectId: v && v.otherProjectId ? String(v.otherProjectId) : '' };
  } catch {
    return { other: false, otherProjectId: '' };
  }
}
function saveOverlaySource(source) {
  try {
    localStorage.setItem(overlaySourceKey(), JSON.stringify(source));
  } catch {
    /* storage unavailable - the choice just won't persist */
  }
}

async function openOverlayPicker() {
  const { sheets: ownSheets, multi } = await loadOverlayCandidateSheets();
  const source = getOverlaySource();
  const otherSheetCache = new Map(); // project id -> sheets
  let otherProjects = null;
  let sheets = [];

  openModal(`
    <h2>Overlay drawing</h2>
    <div class="segmented" id="overlay-source-group" style="margin-bottom:10px;">
      <button type="button" data-source="this">${multi ? 'These projects' : 'This project'}</button>
      <button type="button" data-source="other">Another project</button>
    </div>
    <select id="overlay-project-select" style="margin-bottom:10px;" aria-label="Project to overlay from" hidden></select>
    <input type="text" id="overlay-search" placeholder="Search sheet number or title...">
    <div class="overlay-picker-list" id="overlay-picker-list" style="margin-top:10px;"></div>
    <div class="modal-actions"><button type="button" id="modal-cancel">Cancel</button></div>
  `);
  document.getElementById('modal-cancel').addEventListener('click', closeModal);

  const listEl = document.getElementById('overlay-picker-list');
  const searchEl = document.getElementById('overlay-search');
  const selectEl = document.getElementById('overlay-project-select');

  // "View Multiple" grouping/labels only make sense on the first tab.
  const grouping = () => multi && !source.other;
  const labelFor = (s) =>
    `${s.sheet_number} - ${s.current_title || ''}${grouping() && s._otherProject ? `  (${s._projectName})` : ''}`;

  function renderList(filter) {
    listEl.innerHTML = '';
    const f = filter ? filter.toLowerCase() : '';
    const matches = (s) =>
      !f || `${s.sheet_number} ${s.current_title || ''} ${grouping() ? s._projectName : ''}`.toLowerCase().includes(f);
    const addItem = (s) => {
      const item = document.createElement('div');
      item.className = 'overlay-picker-item';
      item.textContent = labelFor(s);
      item.addEventListener('click', () => pickOverlayTarget(s));
      listEl.appendChild(item);
    };
    const addLabel = (text) => {
      const label = document.createElement('div');
      label.className = 'overlay-picker-group-label';
      label.textContent = text;
      listEl.appendChild(label);
    };
    const recents = getRecentOverlaySheetIds()
      .map((id) => sheets.find((s) => s.id === id))
      .filter((s) => s && matches(s));
    if (recents.length) {
      addLabel('Recent');
      recents.forEach(addItem);
    }
    // Group by project (multi mode, this project first) then discipline.
    const byProject = new Map();
    for (const s of sheets) {
      if (!matches(s)) continue;
      const key = grouping() ? s._projectName : '';
      if (!byProject.has(key)) byProject.set(key, { other: s._otherProject, sheets: [] });
      byProject.get(key).sheets.push(s);
    }
    const projectKeys = [...byProject.keys()].sort((a, b) => {
      const ao = byProject.get(a).other ? 1 : 0;
      const bo = byProject.get(b).other ? 1 : 0;
      return ao - bo || a.localeCompare(b);
    });
    for (const pk of projectKeys) {
      const grouped = {};
      for (const s of byProject.get(pk).sheets) {
        const disc = s.discipline || 'Unspecified';
        (grouped[disc] = grouped[disc] || []).push(s);
      }
      for (const disc of Object.keys(grouped).sort()) {
        addLabel(grouping() ? `${pk} - ${disc}` : disc);
        for (const s of grouped[disc].sort((a, b) => naturalSheetCompare(a.sheet_number, b.sheet_number))) addItem(s);
      }
    }
  }
  function showMessage(text) {
    sheets = [];
    listEl.innerHTML = '';
    const el = document.createElement('div');
    el.className = 'overlay-picker-group-label';
    el.textContent = text;
    listEl.appendChild(el);
  }

  function fillProjectSelect() {
    selectEl.innerHTML = '';
    selectEl.appendChild(new Option('Choose a project...', ''));
    for (const archived of [false, true]) {
      const members = otherProjects.filter((p) => !!p.archived_at === archived);
      if (!members.length) continue;
      let parent = selectEl;
      if (archived) {
        parent = selectEl.appendChild(document.createElement('optgroup'));
        parent.label = 'Archived';
      }
      for (const p of members) parent.appendChild(new Option(p.number ? `${p.number} - ${p.name}` : p.name, p.id));
    }
  }

  // Each call supersedes the last, so a slow fetch for a choice the user has
  // since changed never overwrites the list.
  let sourceRequest = 0;
  async function showSource() {
    const request = ++sourceRequest;
    const stale = () => request !== sourceRequest || !listEl.isConnected;
    document.querySelectorAll('#overlay-source-group button').forEach((b) => {
      b.classList.toggle('active', (b.dataset.source === 'other') === source.other);
    });
    selectEl.hidden = !source.other;
    if (!source.other) {
      sheets = ownSheets;
      renderList(searchEl.value);
      return;
    }
    try {
      if (!otherProjects) {
        showMessage('Loading projects...');
        const { projects } = await api('GET', '/api/projects');
        if (stale()) return;
        otherProjects = projects.filter((p) => String(p.id) !== String(projectId));
        fillProjectSelect();
      }
      const id = source.otherProjectId;
      const project = otherProjects.find((p) => String(p.id) === id);
      selectEl.value = project ? id : '';
      if (!project) {
        showMessage(otherProjects.length ? 'Choose a project above' : 'There are no other projects');
        return;
      }
      if (!otherSheetCache.has(id)) {
        showMessage('Loading sheets...');
        const res = await api('GET', `/api/projects/${id}/sheets`);
        otherSheetCache.set(id, res.sheets.map((s) => ({ ...s, _projectId: id, _projectName: project.name, _otherProject: true })));
        if (stale()) return;
      }
      sheets = otherSheetCache.get(id);
      if (sheets.length) renderList(searchEl.value);
      else showMessage('That project has no published sheets');
    } catch (err) {
      if (!stale()) showMessage("Couldn't load. Overlaying another project needs a connection.");
    }
  }

  document.querySelectorAll('#overlay-source-group button').forEach((btn) => {
    btn.addEventListener('click', () => {
      source.other = btn.dataset.source === 'other';
      saveOverlaySource(source);
      showSource();
    });
  });
  selectEl.addEventListener('change', () => {
    source.otherProjectId = selectEl.value;
    saveOverlaySource(source);
    searchEl.value = '';
    showSource();
  });
  searchEl.addEventListener('input', () => {
    if (sheets.length) renderList(searchEl.value);
  });
  showSource();
}

// Recently overlaid sheets, per base sheet (the one being viewed), most recent first. Per-device
// convenience only, so localStorage is fine (and may be unavailable).
const RECENT_OVERLAY_MAX = 5;
// version id -> label, for overlay-pair versions that aren't in allVersions (other projects' sheets)
const overlayExtraVersionLabels = new Map();
const overlayOtherProjectVersionIds = new Set();
const overlayExtraVersionSheets = new Map(); // version id -> {sheetId, projectId}
function recentOverlayKey() {
  return `recentOverlaySheets:${projectId}:${sheetId}`;
}
function getRecentOverlaySheetIds() {
  try {
    const ids = JSON.parse(localStorage.getItem(recentOverlayKey()) || '[]');
    return Array.isArray(ids) ? ids.map(Number) : [];
  } catch {
    return [];
  }
}
function rememberOverlaySheet(id) {
  try {
    const ids = [Number(id), ...getRecentOverlaySheetIds().filter((x) => x !== Number(id))];
    localStorage.setItem(recentOverlayKey(), JSON.stringify(ids.slice(0, RECENT_OVERLAY_MAX)));
  } catch {
    /* storage unavailable - recents just won't persist */
  }
}

async function pickOverlayTarget(otherSheet) {
  rememberOverlaySheet(otherSheet.id);
  if (otherSheet._otherProject) overlayOtherProjectVersionIds.add(otherSheet.current_version_id);
  if (otherSheet.current_version_id) {
    overlayExtraVersionSheets.set(otherSheet.current_version_id, {
      sheetId: otherSheet.id,
      projectId: otherSheet._projectId || projectId,
      scaleFeetPerInch: otherSheet.scale_feet_per_inch || null,
    });
    overlayExtraVersionLabels.set(
      otherSheet.current_version_id,
      otherSheet._otherProject ? `${otherSheet._projectName}-${otherSheet.sheet_number}` : otherSheet.sheet_number
    );
  }
  if (otherSheet.id === Number(sheetId)) {
    openModal(`
      <h2>Overlay against which version?</h2>
      <div class="overlay-picker-list">
        ${allVersions
          .filter((v) => v.id !== displayedVersionId)
          .map(
            (v) =>
              `<div class="overlay-picker-item" data-version-id="${v.id}" data-published="${v.published_at}">${v.revision_title}</div>`
          )
          .join('')}
      </div>
      <div class="modal-actions"><button type="button" id="modal-cancel">Cancel</button></div>
    `);
    document.getElementById('modal-cancel').addEventListener('click', closeModal);
    document.querySelectorAll('.overlay-picker-item[data-version-id]').forEach((elm) => {
      elm.addEventListener('click', () => {
        const otherVersionId = Number(elm.dataset.versionId);
        const otherPublished = elm.dataset.published;
        const current = allVersions.find((v) => v.id === displayedVersionId);
        closeModal();
        const [aV, bV] =
          current.published_at <= otherPublished ? [displayedVersionId, otherVersionId] : [otherVersionId, displayedVersionId];
        enterOverlay(aV, bV);
      });
    });
  } else {
    closeModal();
    const current = allVersions.find((v) => v.id === displayedVersionId);
    const [aV, bV] =
      current.published_at <= otherSheet.current_published_at
        ? [displayedVersionId, otherSheet.current_version_id]
        : [otherSheet.current_version_id, displayedVersionId];
    enterOverlay(aV, bV);
  }
}

// ---------- Measure ----------
const STANDARD_SCALES = [
  { label: '1/16" = 1\'-0"', feetPerInch: 16 },
  { label: '1/8" = 1\'-0"', feetPerInch: 8 },
  { label: '3/16" = 1\'-0"', feetPerInch: 16 / 3 },
  { label: '1/4" = 1\'-0"', feetPerInch: 4 },
  { label: '3/8" = 1\'-0"', feetPerInch: 8 / 3 },
  { label: '1/2" = 1\'-0"', feetPerInch: 2 },
  { label: '3/4" = 1\'-0"', feetPerInch: 4 / 3 },
  { label: '1" = 1\'-0"', feetPerInch: 1 },
  { label: '1 1/2" = 1\'-0"', feetPerInch: 2 / 3 },
  { label: '3" = 1\'-0"', feetPerInch: 1 / 3 },
  { label: '1" = 10\'-0"', feetPerInch: 10 },
  { label: '1" = 20\'-0"', feetPerInch: 20 },
  { label: '1" = 30\'-0"', feetPerInch: 30 },
  { label: '1" = 40\'-0"', feetPerInch: 40 },
  { label: '1" = 50\'-0"', feetPerInch: 50 },
  { label: '1" = 60\'-0"', feetPerInch: 60 },
  { label: '1" = 100\'-0"', feetPerInch: 100 },
];

const TAKEOFF_COUNT_ICON =
  '<svg viewBox="0 0 20 20"><circle cx="5" cy="10" r="2.5" fill="currentColor"/><circle cx="13" cy="10" r="2.5" fill="currentColor"/><circle cx="17" cy="5" r="2" fill="currentColor" fill-opacity="0.5"/></svg>';

const TAKEOFF_SCHEDULE_ICON =
  '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2.5" y="3.5" width="15" height="13" rx="1.5"/><path d="M2.5 8h15M2.5 12.25h15M7.5 8v8.5M12.5 8v8.5"/></svg>';

// Marker glyphs drawn at each count-item click, and shown as the shape
// picker in the naming modal - same viewBox/currentColor convention as
// MEASURE_ICONS so they can share button styling.
const TAKEOFF_SHAPE_ICONS = {
  square: '<svg viewBox="0 0 20 20"><rect x="3" y="3" width="14" height="14" fill="currentColor"/></svg>',
  circle: '<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="7" fill="currentColor"/></svg>',
  triangle: '<svg viewBox="0 0 20 20"><polygon points="10,2 18,17 2,17" fill="currentColor"/></svg>',
  diamond: '<svg viewBox="0 0 20 20"><polygon points="10,2 18,10 10,18 2,10" fill="currentColor"/></svg>',
};

const MEASURE_ICONS = {
  line: '<svg viewBox="0 0 20 20"><line x1="2" y1="18" x2="18" y2="2" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><line x1="5" y1="15" x2="7" y2="17" stroke="currentColor" stroke-width="1.5"/><line x1="9" y1="11" x2="11" y2="13" stroke="currentColor" stroke-width="1.5"/><line x1="13" y1="7" x2="15" y2="9" stroke="currentColor" stroke-width="1.5"/></svg>',
  perimeter:
    '<svg viewBox="0 0 20 20"><polyline points="2,16 7,6 12,14 18,4" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  area: '<svg viewBox="0 0 20 20"><polygon points="3,16 3,7 10,3 17,8 15,16" stroke="currentColor" stroke-width="2" fill="currentColor" fill-opacity="0.2"/></svg>',
};

let measureTool = null;
let measurePoints = [];
let measureAwaitingArc = false; // armed by "A" - next click sets measureArcThrough
let measureArcThrough = null; // set once - next click is the arc's endpoint
let scaleFeetPerInch = null;
// Asks for a scale without blocking the drawing - see scalePrompt.js.
const scalePrompt = createScalePrompt({
  scales: STANDARD_SCALES,
  labelFor: (feetPerInch) => scaleLabelFor(feetPerInch),
  onPick: (feetPerInch) => {
    scaleFeetPerInch = feetPerInch;
    // Nothing else may be holding the pointer while a take-off starts.
    if (markupsController) markupsController.forceSelectTool();
    return saveSheetScale();
  },
});
let scaleZones = []; // this sheet's scale zones - {id, label, scale_feet_per_inch, x, y, width, height}
// Armed while a zone's box is mid-draw (2-click opposite-corners, same
// interaction as take-off box mode) - { zoneId, label, scaleFeetPerInch, firstCorner }.
// zoneId is null for a brand-new zone, set when redrawing an existing one's box.
let scaleZoneDraft = null;
// Take-off alternates (named areas whose take-offs are totalled separately) - see takeoffAlternates.js.
let alternatesController = null;

// ---------- Take-offs (permission-gated extension of measure) ----------
let takeoffTool = null; // null | 'linear' | 'perimeter' | 'area'
let takeoffPoints = [];
let takeoffItems = []; // project-wide: {id, name, type, color, total_quantity, instance_count}
let sheetTakeoffInstances = []; // this sheet's instances, flat with item_name/item_color/item_type joined in
// Assemblies map a box take-off's 5 slots (area + top/bottom/left/right
// edges) to real take-off items - drawing one box creates one instance per
// linked slot, all ordinary rows on ordinary items (see submitAssemblyInstances).
// Purely a sheet.js authoring-time orchestrator - never touches reporting.
let takeoffAssemblies = []; // project-wide: {id, name, area_label, ..., area_item_id, top_item_id, bottom_item_id, left_item_id, right_item_id}
let activeAssemblyId = null; // armed for box placement (takeoffTool === 'assembly-box') - see activateAssembly
let selectedAssemblyId = null; // selected-but-not-armed, mirrors selectedTakeoffItemId
let takeoffAssemblyTemplatesCache = null; // fetch-once, mirrors takeoffTemplatesCache
let activeTakeoffItemId = null;
// A plain click on a pane row only selects it (highlights the row, shows the
// bottom bar with a Start button) - same as clicking a placed take-off shape
// on the drawing only enters edit mode rather than re-arming placement. It
// does NOT arm the placement tool; that's what activateTakeoffItemId means
// (via activeTakeoffItemId/takeoffTool). Double-clicking the row, or the
// row's own Activate button, or the bottom bar's Start button, arms it.
let selectedTakeoffItemId = null;
// Shift+click in the pane adds same-type items to this set alongside the
// primary (activeTakeoffItemId) - one traced shape then POSTs an identical
// instance (same geometry/quantity) to every item in the combined set. Lets
// several perimeter-derived items with different formulas/multipliers share
// one trace instead of retracing the same boundary once per item. Reset to
// empty any time activeTakeoffItemId is (re)armed fresh - see
// activateTakeoffItem, continueTakeoffInstance, subtractFromTakeoffInstance,
// deactivateTakeoff, armNewlyCreatedTakeoffItem.
let multiSelectExtraItemIds = new Set();
// Like multiSelectExtraItemIds, but for assemblies - only meaningful while
// subtractingIntoInstanceId is set (see toggleMultiSelectExtraAssembly):
// shift+click an assembly row while subtracting also places that assembly's
// linked slots using the same box the subtraction hole traces, so "carve
// this window out of the wall" and "count this window assembly" happen from
// one trace. An assembly's slots are only meaningful as real left/top/right/
// bottom edges, so this is gated on Box placement mode - same as assembly
// placement itself, which is always box-only. Reset alongside
// multiSelectExtraItemIds everywhere a placement session (re)starts fresh.
let multiSelectExtraAssemblyIds = new Set();
let lastPlacedInstanceId = null; // most recent instance posted for the active item on this sheet - used by Backspace on count items
let continuingInstanceId = null; // set by "Continue Item" - finishing the draft PATCHes this instance instead of POSTing a new one
// How many points takeoffPoints was seeded with when "Continue Item" started -
// the click-near-last-point auto-finish below must not fire until at least
// one point has been added PAST this seed, otherwise a continuation click
// landing anywhere near the original shape's endpoint (an extremely likely
// place to click, since you're extending *from* there) silently finishes the
// draft as a no-op and the next click starts an unwanted brand-new instance
// right next to the one you meant to extend.
let continuingSeedPointCount = 0;
let subtractingIntoInstanceId = null; // set by "Subtract Area" - finishing the draft appends a hole to this instance instead of POSTing/continuing
// "Omit" (bottom bar, area placement only): null = off, or a Set of item ids
// whose area instances on this sheet get cut out. New area shapes get the
// overlapping parts of those instances cut out as holes at placement time
// (a fixed snapshot - later moving a window doesn't re-cut the brick).
let takeoffOmit = null;
let takeoffPlacementMode = 'points'; // 'points' | 'box' - box mode is a 2-click rectangle shortcut for area placement/subtraction
let axisLockPinned = false; // when true, angle-snap is on by default and Shift temporarily *disables* it (inverted from the normal hold-to-snap)
let takeoffSearchTerm = ''; // filters the pane's item list - a job can easily have hundreds of items
let snapToPointsEnabled = false; // bottom toolbar toggle - snaps placement to nearby existing points, screen-distance based
// "Spaced line" (bottom toolbar, count placement only): draw a line and get one
// count every `spacing` along it - a bank of lockers in one drag.
let spacedCountOn = false;
let spacedCountFeet = null; // null until a usable spacing has been typed
let spacedCountBothEnds = false; // off: one per space (lockers). on: also the far end (posts)
let spacedCountContinuous = false; // off: each line is its own run. on: keep clicking, spacing carries round corners
const SPACED_COUNT_MAX = 500; // a mistyped spacing (1" for 1') shouldn't post thousands

// Set while the take-offs pane is popped out into its own floating window
// (see openTakeoffPopout below) - the pane's actual DOM subtree moves into
// this window rather than being cloned, so every render function below
// that looks up pane elements by id must resolve them against whichever
// document currently holds them.
let takeoffPopoutWin = null;
function takeoffDoc() {
  return takeoffPopoutWin && !takeoffPopoutWin.closed ? takeoffPopoutWin.document : document;
}

// Per-sheet visual hide - purely a "declutter the drawing while I work"
// toggle, not a delete. Keyed by item id since the same item can appear on
// many sheets but this preference is local to the one you're looking at.
// Eye with a slash through it — the "hidden" state icon (inherits the button's text color).
const EYE_OFF_SVG = '<svg viewBox="0 0 24 24" width="1.1em" height="1.1em" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-0.15em" aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/><line x1="3" y1="3" x2="21" y2="21"/></svg>';
let hiddenTakeoffItemIds = new Set();
function takeoffHiddenStorageKey() {
  return `hammgrid-hidden-takeoffs:${projectId}:${sheetId}`;
}
function loadHiddenTakeoffItemIds() {
  try {
    hiddenTakeoffItemIds = new Set(JSON.parse(localStorage.getItem(takeoffHiddenStorageKey())) || []);
  } catch (err) {
    hiddenTakeoffItemIds = new Set();
  }
}
function saveHiddenTakeoffItemIds() {
  localStorage.setItem(takeoffHiddenStorageKey(), JSON.stringify([...hiddenTakeoffItemIds]));
}
function toggleHideTakeoffItem(item) {
  if (hiddenTakeoffItemIds.has(item.id)) hiddenTakeoffItemIds.delete(item.id);
  else hiddenTakeoffItemIds.add(item.id);
  saveHiddenTakeoffItemIds();
  // The shape being edited is drawn by the edit overlay, not the plain
  // layer, so hiding its item has to drop out of edit mode or it stays on
  // screen until the next click.
  if (editingInstance && hiddenTakeoffItemIds.has(editingInstance.item_id)) exitTakeoffEditMode();
  renderTakeoffInstances();
  renderTakeoffPane();
}
// Arriving from the take-offs page's per-item drawing link (?soloItem=<id>):
// hide every other take-off on this sheet so only that item shows. The param
// is stripped afterwards so a reload keeps whatever the user changes later.
function applySoloTakeoffFromUrl() {
  const soloId = Number(params.get('soloItem'));
  if (!soloId) return;
  for (const item of takeoffItems) {
    if (item.id === soloId) hiddenTakeoffItemIds.delete(item.id);
    else hiddenTakeoffItemIds.add(item.id);
  }
  saveHiddenTakeoffItemIds();
  const url = new URL(window.location.href);
  url.searchParams.delete('soloItem');
  history.replaceState(null, '', url);
}
// Items pinned to this sheet's pane despite having zero instances placed
// here yet - covers "I created/selected this item but haven't traced
// anything with it" (a deliberate empty item meant for a later multi-select
// take-off, or just not gotten to yet), so it doesn't vanish the moment you
// Escape/Stop out of it. Populated in renderTakeoffPane (see below)
// whenever activeTakeoffItemId is set, and persisted so it survives a
// reload too.
let sheetPinnedItemIds = new Set();
function takeoffPinnedStorageKey() {
  return `hammgrid-pinned-takeoffs:${projectId}:${sheetId}`;
}
function loadPinnedTakeoffItemIds() {
  try {
    sheetPinnedItemIds = new Set(JSON.parse(localStorage.getItem(takeoffPinnedStorageKey())) || []);
  } catch (err) {
    sheetPinnedItemIds = new Set();
  }
}
function savePinnedTakeoffItemIds() {
  localStorage.setItem(takeoffPinnedStorageKey(), JSON.stringify([...sheetPinnedItemIds]));
}

// ---------- Take-off legend (Reference pane toggle) ----------
// Per-sheet, like the hide toggle above - a logistics plan wants this on,
// a normal quantity take-off sheet usually doesn't. The box's position/size
// is stored as a fraction of the rendered page (same 0-1 convention markups
// use - see markups.js) rather than raw pixels, so it survives across
// sessions/render sizes and translates directly into the PDF-point rect the
// export route needs.
// Thickness of take-off lines on screen (px), a per-user setting (Settings ->
// Take-off lines; read from me.settings in init() and live-updated when the
// settings popup saves). Thin lines were hard to see and hard to click. Area
// outlines use a slimmer fraction since the fill already carries them.
// In-progress dashed lines use the same values so what you draw matches what lands.
const TAKEOFF_LINE_WIDTH_DEFAULT = 5;
let takeoffLineWidth = TAKEOFF_LINE_WIDTH_DEFAULT;
function setTakeoffLineWidth(w) {
  const n = Number(w);
  const next = n >= 2 && n <= 12 ? n : TAKEOFF_LINE_WIDTH_DEFAULT;
  if (next === takeoffLineWidth) return;
  takeoffLineWidth = next;
  renderTakeoffInstances();
  if (takeoffPoints.length > 0) redrawTakeoff();
  if (editingInstance) renderTakeoffEditOverlay();
}
function takeoffStrokePx(isArea) {
  return isArea ? Math.max(2, takeoffLineWidth * 0.7) : takeoffLineWidth;
}
let takeoffLegendEnabled = false;
let takeoffLegendRect = { x: 0.68, y: 0.78, w: 0.28, h: 0.18 };
function takeoffLegendStorageKey() {
  return `hammgrid-takeoff-legend:${projectId}:${sheetId}`;
}
function loadTakeoffLegendPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(takeoffLegendStorageKey()));
    if (saved) {
      takeoffLegendEnabled = !!saved.enabled;
      if (saved.rect) takeoffLegendRect = saved.rect;
    }
  } catch (err) {
    // Corrupt/blocked storage - fall back to the defaults above.
  }
}
function saveTakeoffLegendPrefs() {
  localStorage.setItem(takeoffLegendStorageKey(), JSON.stringify({ enabled: takeoffLegendEnabled, rect: takeoffLegendRect }));
}

// Hide-all/unhide-all only acts on items actually visible on this sheet
// right now (mirrors the pane's own "only show items placed here" filter) -
// toggling it shouldn't reach out and hide something on a completely
// different sheet that just happens to share an item.
function toggleHideAllTakeoffs() {
  const grouped = groupTakeoffInstancesByItem();
  const onThisSheet = takeoffItems.filter(
    (i) => grouped.has(i.id) || i.id === activeTakeoffItemId || i.id === selectedTakeoffItemId || sheetPinnedItemIds.has(i.id)
  );
  const allHidden = onThisSheet.length > 0 && onThisSheet.every((i) => hiddenTakeoffItemIds.has(i.id));
  for (const item of onThisSheet) {
    if (allHidden) hiddenTakeoffItemIds.delete(item.id);
    else hiddenTakeoffItemIds.add(item.id);
  }
  saveHiddenTakeoffItemIds();
  if (editingInstance && hiddenTakeoffItemIds.has(editingInstance.item_id)) exitTakeoffEditMode();
  renderTakeoffInstances();
  renderTakeoffPane();
}

// Arc placement (PlanSwift-style): press "A" mid-draft to arm arc mode, then
// the next two clicks are a point the curve passes through and the curve's
// endpoint - see arcPointsThrough(). Both flags are mutually exclusive with
// each other; only one is ever truthy at a time.
let awaitingArcThrough = false; // armed by "A" - next click sets arcThroughPoint
let arcThroughPoint = null; // set once - next click is the arc's endpoint and commits the curve

// Click-to-edit state - active only while no placement tool is armed
// (takeoffTool null). editingInstance is a local working copy of whichever
// committed instance is selected; edits apply to it live and PATCH to the
// server on drop/delete, only diverging from the server copy mid-drag.
let editingInstance = null;
// Extra pieces of editingInstance's item Ctrl+clicked into the selection, so
// their combined quantity can be read off the bottom bar. Selection only -
// vertex edits still apply to editingInstance alone (see renderTakeoffInstances).
const extraSelectedInstanceIds = new Set();
let editSelectedPointIndices = new Set();
let takeoffEditDrag = null; // { startPt, moved }
let takeoffMarquee = null; // { startPt, currentPt }
let takeoffLastClickPoint = null; // { index, time } - manual double-click detection for point delete
let takeoffLastClickSegment = null; // { key, time } - manual double-click detection for inserting a point on a line
let takeoffLastPointClickTime = 0; // timestamp of the last point placed while tracing - see the finish-on-double-click check below

// Blender-style "C" circle-select, as an alternative to the rectangle
// marquee above - useful when the points you want aren't conveniently
// rectangular (e.g. scattered along a curve). 'box' | 'brush', chosen via
// #takeoff-edit-select-group, inside the shared #takeoff-toolbar (only shown
// while editingInstance is set - see updateTakeoffToolbar).
let takeoffEditSelectMode = 'box';
let takeoffBrushRadius = 40; // screen px, not drawing-space - divided by zoom scale at use time so it feels constant regardless of zoom
let takeoffBrushStroke = null; // { touchedAny } while the mouse button is held during a brush drag
let takeoffBrushCursorPt = null; // drawing-space point, purely for drawing the circle cursor while hovering in brush mode
// True only for the untouched "everything selected" default set on entering
// edit mode (see enterTakeoffEditMode) - lets a plain point click narrow
// that blanket default down to just the one point for a quick single-point
// drag, WITHOUT also collapsing a real multi-point selection the user
// deliberately built with box/brush and then exited select mode to use
// (that one needs to survive a click on one of its own points so the whole
// group can still be dragged together). Flips to false the moment the
// selection is touched by anything other than that initial default.
let takeoffEditDefaultSelection = true;

function takeoffStorageKey() {
  return `hammgrid-active-takeoff:${projectId}`;
}

function measureSvgNs(tag) {
  return document.createElementNS('http://www.w3.org/2000/svg', tag);
}

function ensureMeasureLayer() {
  const svg = document.getElementById('markup-svg');
  let g = svg.querySelector('#measure-layer');
  if (!g) {
    g = measureSvgNs('g');
    g.id = 'measure-layer';
    svg.appendChild(g);
  }
  return g;
}

function clearMeasure() {
  measurePoints = [];
  measureAwaitingArc = false;
  measureArcThrough = null;
  ensureMeasureLayer().innerHTML = '';
  document.getElementById('measure-result').style.display = 'none';
}

// ---------- Find on this drawing (and the drawing list's carried-over search) ----------
const sheetFind = createSheetFind({
  pdfjsLib,
  container: document.querySelector('.sheet-canvas-area'),
  getPage: () => currentPdfPage,
  getViewport: () => currentViewport,
  getRenderScale: () => currentRenderScale,
  getZoomPan: () => zoomPan,
  getFallbackTerm: () => activeSearchTerm,
  onUserMoved: () => {
    userHasZoomedOrPanned = true;
  },
});

function openSheetFind() {
  if (overlayActive) {
    showToast('Leave overlay compare to search the drawing.', 'error');
    return;
  }
  sheetFind.toggle();
}

// ---------- Scale zones (multiple scales per sheet) ----------
// Purely a reference overlay - light-blue box + scale text at each corner,
// pointer-events:none (see style.css), never selectable/draggable on the
// canvas. The only way to add/edit/redraw/delete one is through the
// "Multiple scales" dropdown option (see setupScaleSelect/openScaleZonesModal) -
// this layer just displays whatever loadScaleZones() last fetched.
function ensureScaleZoneLayer() {
  const svg = document.getElementById('markup-svg');
  let g = svg.querySelector('#scale-zone-layer');
  if (!g) {
    g = measureSvgNs('g');
    g.id = 'scale-zone-layer';
    svg.appendChild(g);
  }
  return g;
}

// Reuses a STANDARD_SCALES label when the value matches one exactly (same
// tolerance as setupScaleSelect's own lookup), otherwise falls back to the
// same "Custom (1"=X')" phrasing used there.
function scaleLabelFor(feetPerInch) {
  const match = STANDARD_SCALES.find((s) => Math.abs(s.feetPerInch - feetPerInch) < 0.0001);
  return match ? match.label : `1"=${feetPerInch}'`;
}

function renderScaleZoneOverlay() {
  const layer = ensureScaleZoneLayer();
  layer.innerHTML = '';
  const scale = zoomPan ? zoomPan.state.scale : 1;
  for (const zone of scaleZones) {
    const rect = measureSvgNs('rect');
    rect.setAttribute('x', zone.x);
    rect.setAttribute('y', zone.y);
    rect.setAttribute('width', zone.width);
    rect.setAttribute('height', zone.height);
    rect.setAttribute('fill', 'rgba(56, 189, 248, 0.10)');
    rect.setAttribute('stroke', '#38bdf8');
    rect.setAttribute('stroke-width', 2 / scale);
    rect.setAttribute('stroke-dasharray', `${6 / scale} ${4 / scale}`);
    layer.appendChild(rect);

    const label = scaleLabelFor(zone.scale_feet_per_inch);
    const fontSize = 12 / scale;
    const pad = 6 / scale;
    const corners = [
      { x: zone.x + pad, y: zone.y + pad + fontSize, anchor: 'start' },
      { x: zone.x + zone.width - pad, y: zone.y + pad + fontSize, anchor: 'end' },
      { x: zone.x + pad, y: zone.y + zone.height - pad, anchor: 'start' },
      { x: zone.x + zone.width - pad, y: zone.y + zone.height - pad, anchor: 'end' },
    ];
    for (const c of corners) {
      const text = measureSvgNs('text');
      text.setAttribute('x', c.x);
      text.setAttribute('y', c.y);
      text.setAttribute('text-anchor', c.anchor);
      text.setAttribute('font-size', fontSize);
      text.setAttribute('fill', '#0369a1');
      text.setAttribute('font-weight', '600');
      text.textContent = label;
      layer.appendChild(text);
    }
  }
}

async function loadScaleZones() {
  try {
    const { zones } = await api('GET', `/api/projects/${projectId}/sheets/${sheetId}/scale-zones`);
    scaleZones = zones;
  } catch (err) {
    // Offline (or forbidden) - fall back to whatever was cached at last
    // sync (see sync.routes.js/offline-store.js), rather than emptying out
    // and silently reverting a multi-scale sheet to its single scale.
    const cachedSheets = await getCachedSheets(projectId);
    const cached = cachedSheets.find((s) => String(s.sheet_id) === String(sheetId));
    scaleZones = (cached && cached.scale_zones) || [];
  }
  renderScaleZoneOverlay();
}

function ensureScaleZoneDraftLayer() {
  const svg = document.getElementById('markup-svg');
  let g = svg.querySelector('#scale-zone-draft-layer');
  if (!g) {
    g = measureSvgNs('g');
    g.id = 'scale-zone-draft-layer';
    svg.appendChild(g);
  }
  return g;
}

function redrawScaleZoneDraft(livePt) {
  const g = ensureScaleZoneDraftLayer();
  g.innerHTML = '';
  if (!scaleZoneDraft || !scaleZoneDraft.firstCorner || !livePt) return;
  const r = rectFromCorners(scaleZoneDraft.firstCorner, livePt);
  const scale = zoomPan ? zoomPan.state.scale : 1;
  const rect = measureSvgNs('rect');
  rect.setAttribute('x', r.x);
  rect.setAttribute('y', r.y);
  rect.setAttribute('width', r.width);
  rect.setAttribute('height', r.height);
  rect.setAttribute('fill', 'rgba(56, 189, 248, 0.15)');
  rect.setAttribute('stroke', '#38bdf8');
  rect.setAttribute('stroke-width', 2 / scale);
  rect.setAttribute('stroke-dasharray', `${6 / scale} ${4 / scale}`);
  g.appendChild(rect);
}

// Disarms whatever's currently active (take-off placement/edit, measure,
// markup) before arming the box-draw - a zone box click shouldn't also drop
// a take-off point or measure vertex on the same canvas.
function armScaleZoneDraw(draft) {
  deactivateTakeoff();
  exitTakeoffEditMode();
  clearMeasure();
  stopMeasureTool();
  if (markupsController) markupsController.forceSelectTool();
  scaleZoneDraft = draft;
}

async function saveScaleZoneBox(rect) {
  const { zoneId, label, scaleFeetPerInch: zoneScale } = scaleZoneDraft;
  scaleZoneDraft = null;
  ensureScaleZoneDraftLayer().innerHTML = '';
  try {
    if (zoneId) {
      await api('PATCH', `/api/projects/${projectId}/sheets/${sheetId}/scale-zones/${zoneId}`, rect);
    } else {
      await api('POST', `/api/projects/${projectId}/sheets/${sheetId}/scale-zones`, {
        label,
        scale_feet_per_inch: zoneScale,
        ...rect,
      });
    }
    await loadScaleZones();
    syncScaleSelectDisplay();
    showToast(zoneId ? 'Zone box updated.' : `Added "${label}".`, 'success');
  } catch (err) {
    showToast(`Failed to save scale zone: ${err.message}`, 'error');
  }
  openScaleZonesModal();
}

// Gated entirely on scaleZoneDraft being armed (via openScaleZoneFormModal),
// so this never interferes with take-off/measure/markup tools - all of which
// keep working normally while a zone box isn't actively being drawn.
function setupScaleZoneDrawInteraction() {
  const svg = document.getElementById('markup-svg');

  svg.addEventListener(
    'mousedown',
    (e) => {
      if (!scaleZoneDraft || e.button !== 0) return;
      // stopImmediatePropagation (not just stopPropagation) so the take-off/
      // measure capture-phase listeners registered on this same element
      // don't also fire for this click - arming scaleZoneDraft already
      // disarms those tools (see openScaleZoneFormModal/openScaleZonesModal),
      // but this is the belt-and-suspenders guard against a stray double
      // placement if that ever isn't true.
      e.stopImmediatePropagation();
      e.preventDefault();
      const pt = getMeasureSvgPoint(e);
      if (!scaleZoneDraft.firstCorner) {
        scaleZoneDraft.firstCorner = pt;
        redrawScaleZoneDraft(pt);
        return;
      }
      saveScaleZoneBox(rectFromCorners(scaleZoneDraft.firstCorner, pt));
    },
    true
  );

  svg.addEventListener('mousemove', (e) => {
    if (!scaleZoneDraft || !scaleZoneDraft.firstCorner) return;
    redrawScaleZoneDraft(getMeasureSvgPoint(e));
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && scaleZoneDraft) {
      scaleZoneDraft = null;
      ensureScaleZoneDraftLayer().innerHTML = '';
      openScaleZonesModal();
    }
  });
}

// ---------- Hold-M magnifier lens (PlanSwift-style precision aid) ----------
// Holding M shows a round lens at the cursor with a zoomed-in crop of the
// PDF canvas - lets you eyeball a tight snap point without changing the
// actual zoom/pan level. Works over the canvas regardless of which tool
// (take-off, measure, markup) is active, since precision placement is useful
// in all of them, not just take-offs.
function setupMagnifierLens() {
  const zoomWrap = document.getElementById('zoom-wrap');
  const lens = document.getElementById('magnifier-lens');
  const ctx = lens.getContext('2d');
  const SIZE = 220; // CSS px and canvas px - 1:1, matches the CSS lens size
  const ZOOM = 3;
  const CORNER_MARGIN = 16;

  lens.width = SIZE;
  lens.height = SIZE;

  let active = false;
  let lastEvent = null;
  // True while shown via the touch API below (showAtCorner) instead of the
  // M key - pins the lens to a fixed screen corner instead of following the
  // cursor, since a finger (unlike a mouse pointer) covers whatever it's
  // touching and would otherwise hide the very spot it's meant to reveal.
  let cornerMode = false;

  // Shared crop-drawing core - takes a point already in canvas-bitmap space
  // (see the comment on the old single-purpose draw(), same reasoning
  // applies here) and returns whether there was anything to draw.
  function drawCropAt(pt) {
    const pdfCanvas = document.getElementById('pdf-canvas');
    if (!pdfCanvas.width) return false; // nothing rendered yet
    const srcSize = SIZE / ZOOM;
    ctx.clearRect(0, 0, SIZE, SIZE);
    ctx.drawImage(pdfCanvas, pt.x - srcSize / 2, pt.y - srcSize / 2, srcSize, srcSize, 0, 0, SIZE, SIZE);
    ctx.strokeStyle = 'rgba(225,29,72,0.85)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(SIZE / 2 - 8, SIZE / 2);
    ctx.lineTo(SIZE / 2 + 8, SIZE / 2);
    ctx.moveTo(SIZE / 2, SIZE / 2 - 8);
    ctx.lineTo(SIZE / 2, SIZE / 2 + 8);
    ctx.stroke();
    return true;
  }

  function draw() {
    if (!active || !lastEvent) return;
    // getMeasureSvgPoint's viewBox is set to the canvas's own pixel
    // dimensions (see setupZoomPan), so this is already canvas-bitmap space -
    // no extra zoom/pan math needed to know what's "under the cursor".
    const pt = getMeasureSvgPoint(lastEvent);
    if (!drawCropAt(pt)) return;
    lens.style.left = `${lastEvent.clientX - SIZE / 2}px`;
    lens.style.top = `${lastEvent.clientY - SIZE / 2}px`;
  }

  function hide() {
    if (!active) return;
    active = false;
    cornerMode = false;
    lens.style.display = 'none';
  }

  document.addEventListener('keydown', (e) => {
    if (e.key.toLowerCase() !== 'm' || active) return;
    // Don't hijack "m" while the user is actually typing it into a field.
    const tag = document.activeElement && document.activeElement.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    active = true;
    cornerMode = false;
    // display only flips on once draw() has somewhere valid to put it -
    // otherwise pressing M while the mouse is over the pane, not the
    // canvas, would flash the lens at whatever position it was last left.
    if (lastEvent) lens.style.display = 'block';
    draw();
  });
  document.addEventListener('keyup', (e) => {
    if (e.key.toLowerCase() === 'm') hide();
  });
  window.addEventListener('blur', hide);

  zoomWrap.addEventListener('mousemove', (e) => {
    lastEvent = e;
    if (active && !cornerMode) {
      lens.style.display = 'block';
      draw();
    }
  });
  zoomWrap.addEventListener('mouseleave', () => {
    if (!cornerMode) hide();
  });

  // ---- Touch API ----
  // iPad has no "hold M" - take-off point drag/placement calls these
  // directly instead while a finger is down. magnifierCorner (from user
  // settings) picks which bottom corner, so it stays clear of whichever
  // hand is holding/dragging.
  function showAtCorner(pt) {
    active = true;
    cornerMode = true;
    if (!drawCropAt(pt)) return;
    lens.style.top = `${window.innerHeight - SIZE - CORNER_MARGIN}px`;
    lens.style.left =
      magnifierCorner === 'bottom-right'
        ? `${window.innerWidth - SIZE - CORNER_MARGIN}px`
        : `${CORNER_MARGIN}px`;
    lens.style.display = 'block';
  }
  function updateCorner(pt) {
    if (!active || !cornerMode) return;
    drawCropAt(pt);
  }
  function hideCorner() {
    if (cornerMode) hide();
  }

  return { showAtCorner, updateCorner, hideCorner };
}

// ---------- Hold-middle-mouse precision cursor ----------
// While a take-off/measure tool is armed, holding the middle button slows the
// cursor to PRECISION_FACTOR of its real speed (Shift stays axis-lock). The
// browser can't slow the OS cursor, so the real one is hidden and a drawn
// crosshair is driven from the real cursor's movement deltas;
// getMeasureSvgPoint substitutes that virtual position for the event's own
// clientX/Y, so every placement, rubber-band preview and magnifier read it
// without knowing about it. After release the virtual spot stays until the
// real mouse moves again. No pointer lock (Firefox shows a banner every
// time); the pointer-lock version is on branch precision-pointer-lock.
const PRECISION_FACTOR = 0.2;
let precisionPos = null; // { x, y } client coords, or null when inactive
let precisionHeld = false;
let precisionResumeFrom = null; // real cursor spot after release; moving away clears precisionPos

function setupPrecisionCursor() {
  const zoomWrap = document.getElementById('zoom-wrap');
  const svg = document.getElementById('markup-svg');
  const cross = document.createElement('div');
  cross.style.cssText =
    'position:fixed;width:20px;height:20px;margin:-10px 0 0 -10px;pointer-events:none;z-index:9999;display:none;' +
    'background:linear-gradient(#e11d48,#e11d48) center/1px 100% no-repeat,linear-gradient(#e11d48,#e11d48) center/100% 1px no-repeat;';
  document.body.appendChild(cross);
  // Hide the real cursor while held so only the slowed crosshair shows.
  const style = document.createElement('style');
  style.textContent = 'body.precision-active, body.precision-active * { cursor: none !important; }';
  document.head.appendChild(style);
  let lastReal = null; // previous real cursor spot while held; deltas from it drive precisionPos

  function sync() {
    // Red crosshair only while held; after release the normal dashed guides
    // (setupTakeoffCrosshair) sit at the precision spot instead.
    if (!precisionPos || !precisionHeld) {
      cross.style.display = 'none';
      return;
    }
    cross.style.display = 'block';
    cross.style.left = `${precisionPos.x}px`;
    cross.style.top = `${precisionPos.y}px`;
  }
  function clear() {
    document.body.classList.remove('precision-active');
    precisionHeld = false;
    precisionPos = null;
    precisionResumeFrom = null;
    sync();
  }
  // Re-dispatch so the rubber-band preview and magnifier lens repaint.
  function repaint(e) {
    svg.dispatchEvent(new MouseEvent('mousemove', { clientX: precisionPos.x, clientY: precisionPos.y, shiftKey: e.shiftKey, bubbles: true }));
  }

  zoomWrap.addEventListener(
    'mousedown',
    (e) => {
      if (e.button !== 1 || (!takeoffTool && !measureTool)) return;
      e.preventDefault(); // no middle-click autoscroll
      if (!precisionPos) precisionPos = { x: e.clientX, y: e.clientY };
      precisionHeld = true;
      precisionResumeFrom = null;
      lastReal = { x: e.clientX, y: e.clientY };
      document.body.classList.add('precision-active');
      sync();
    },
    true
  );
  window.addEventListener('mouseup', (e) => {
    if (e.button !== 1 || !precisionHeld) return;
    precisionHeld = false;
    document.body.classList.remove('precision-active');
    precisionResumeFrom = { x: e.clientX, y: e.clientY };
    sync();
  });
  document.addEventListener(
    'mousemove',
    (e) => {
      if (!precisionPos || !e.isTrusted) return; // untrusted = our own repaint dispatch
      if (precisionHeld) {
        const rect = svg.getBoundingClientRect();
        precisionPos.x = Math.min(rect.right, Math.max(rect.left, precisionPos.x + (e.clientX - lastReal.x) * PRECISION_FACTOR));
        precisionPos.y = Math.min(rect.bottom, Math.max(rect.top, precisionPos.y + (e.clientY - lastReal.y) * PRECISION_FACTOR));
        lastReal = { x: e.clientX, y: e.clientY };
        sync();
        repaint(e);
        return;
      }
      if (precisionResumeFrom && e.isTrusted && Math.hypot(e.clientX - precisionResumeFrom.x, e.clientY - precisionResumeFrom.y) > 4) clear();
    },
    true
  );
  // Tool disarmed / window lost focus: don't leave a stale crosshair around.
  window.addEventListener('blur', clear);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && precisionPos && !precisionHeld) clear();
  });
}

function getMeasureSvgPoint(evt) {
  const svg = document.getElementById('markup-svg');
  const rect = svg.getBoundingClientRect();
  const vb = svg.viewBox.baseVal;
  const p = evt.changedTouches ? evt.changedTouches[0] : (takeoffTool || measureTool) && precisionPos ? precisionPos : evt;
  return {
    x: ((p.clientX !== undefined ? p.clientX : p.x) - rect.left) / rect.width * vb.width,
    y: ((p.clientY !== undefined ? p.clientY : p.y) - rect.top) / rect.height * vb.height,
  };
}

// ---------- Frozen reference panes ("press P") ----------
// While overlaying two drawings, #pdf-canvas holds a red/blue composite of
// BOTH - capturing it directly would bake in whichever composite tint (or
// both) happened to be showing, not a single drawing's true appearance. So
// the pin tool requires exactly one of A/B to be toggled on first (that's
// what a single-layer overlay view already renders in plain grayscale - see
// computeOverlay's showA-only/showB-only branches), which unambiguously
// identifies which drawing is being pinned from. Returns 'a'/'b' or null.
function overlaySingleShownLayer() {
  if (overlayLayers.showA && !overlayLayers.showB) return 'a';
  if (overlayLayers.showB && !overlayLayers.showA) return 'b';
  return null;
}

// Color-codes a pane by comparing the sheet_versions id it was captured from
// against whichever two versions the CURRENT overlay session is comparing -
// not baked in permanently at capture time, since a pane persists across
// sheets/sessions (see freezePanesStorageKey) and the same version could be
// "A" in one overlay pairing and "B" (or neither) in the next. Applies to
// every pane, not just ones captured mid-overlay - a pane pinned during
// ordinary single-sheet viewing still has a real versionId, so it lights up
// the moment its version happens to be one side of a later overlay compare.
function applyFreezePaneOverlayColor(el, versionId) {
  el.classList.remove('freeze-pane-source-a', 'freeze-pane-source-b');
  if (!overlayActive || versionId == null) return;
  if (versionId === overlayLayers.a) el.classList.add('freeze-pane-source-a');
  else if (versionId === overlayLayers.b) el.classList.add('freeze-pane-source-b');
}

function refreshFreezePaneOverlayColors() {
  for (const p of freezePanes) applyFreezePaneOverlayColor(p.el, p.versionId);
}

// Disarms whatever's currently active first (same convention as
// armScaleZoneDraw) so a stray click doesn't also drop a take-off point or
// measure vertex on the same canvas.
function armFreezePane() {
  if (overlayActive) {
    const layer = overlaySingleShownLayer();
    if (!layer) {
      showToast('Show only drawing A or only drawing B to pin from it.', 'error');
      return;
    }
    freezeOverlaySourceLayer = layer;
  } else {
    freezeOverlaySourceLayer = null;
  }
  deactivateTakeoff();
  exitTakeoffEditMode();
  clearMeasure();
  stopMeasureTool();
  if (markupsController) markupsController.forceSelectTool();
  freezeArmed = true;
  document.getElementById('zoom-wrap').classList.add('freeze-armed');
  if (overlayActive) {
    // Normally hidden entirely during overlay (see enterOverlay) so stale
    // markups/measurements/take-offs from the currently-displayed version
    // don't float over an arbitrary version pairing. overlay-freeze-active
    // (see style.css) keeps everything except #freeze-draft-layer hidden
    // while still making the svg hit-testable, so the drag-to-capture
    // gesture below has something to draw its draft rect into.
    const svg = document.getElementById('markup-svg');
    // Take exclusive ownership of the svg's class for real: if take-offs are
    // enabled, syncTakeoffOverlaySvgVisibility() already left
    // overlay-takeoff-active on this element from ordinary overlay viewing,
    // and its CSS rule (equal specificity, declared after this one) doesn't
    // exempt #freeze-draft-layer - left in place, it would win the cascade
    // and hide the freeze draft rect along with everything else.
    // disarmFreezePane() hands it back via that same function once freeze
    // pane lets go.
    svg.classList.remove('overlay-takeoff-active');
    svg.classList.add('overlay-freeze-active');
    svg.style.display = '';
  }
  // #markup-svg sits on top of #zoom-wrap and covers the whole canvas, and
  // markups.js sets its own inline cursor style on it - same reasoning as
  // renderTakeoffPane's cursor handling. An inline style always wins over
  // .zoom-wrap.freeze-armed's CSS cursor rule for that element, so the CSS
  // alone never actually changed the visible cursor - set it directly here
  // instead, for the visual feedback that P was pressed (or the button was
  // clicked) whether or not the user is currently hovering the canvas.
  document.getElementById('markup-svg').style.cursor = 'crosshair';
  const btn = document.getElementById('freeze-pane-tool-btn');
  if (btn) btn.classList.add('active');
  document.getElementById('freeze-pane-toolbar').style.display = 'flex';
}

function disarmFreezePane() {
  freezeArmed = false;
  freezeDragStart = null;
  document.getElementById('zoom-wrap').classList.remove('freeze-armed');
  ensureFreezeDraftLayer().innerHTML = '';
  // Clear (rather than force 'default') so markups.js's own cursor
  // management resumes normal control - same convention as
  // renderTakeoffPane's cursor handling.
  document.getElementById('markup-svg').style.cursor = '';
  const btn = document.getElementById('freeze-pane-tool-btn');
  if (btn) btn.classList.remove('active');
  document.getElementById('freeze-pane-toolbar').style.display = 'none';
  const svg = document.getElementById('markup-svg');
  svg.classList.remove('overlay-freeze-active');
  // Hand display/class ownership back to take-off (existing take-offs stay
  // visible throughout overlay - see its own comment) rather than
  // unconditionally hiding. If disarm is happening because exitOverlay()
  // already ran (which sets overlayActive false before its own display
  // reset), syncTakeoffOverlaySvgVisibility() is a no-op and exitOverlay()'s
  // own reset is left alone, same as before.
  syncTakeoffOverlaySvgVisibility();
  freezeOverlaySourceLayer = null;
}

function ensureFreezeDraftLayer() {
  const svg = document.getElementById('markup-svg');
  let g = svg.querySelector('#freeze-draft-layer');
  if (!g) {
    g = measureSvgNs('g');
    g.id = 'freeze-draft-layer';
    svg.appendChild(g);
  }
  return g;
}

function redrawFreezeDraft(livePt) {
  const g = ensureFreezeDraftLayer();
  g.innerHTML = '';
  if (!freezeDragStart || !livePt) return;
  const r = rectFromCorners(freezeDragStart, livePt);
  const scale = zoomPan ? zoomPan.state.scale : 1;
  const rect = measureSvgNs('rect');
  rect.setAttribute('x', r.x);
  rect.setAttribute('y', r.y);
  rect.setAttribute('width', r.width);
  rect.setAttribute('height', r.height);
  rect.setAttribute('fill', 'rgba(245, 158, 11, 0.15)');
  rect.setAttribute('stroke', '#f59e0b');
  rect.setAttribute('stroke-width', 2 / scale);
  rect.setAttribute('stroke-dasharray', `${6 / scale} ${4 / scale}`);
  g.appendChild(rect);
}

let freezePaneIdCounter = 0;

// Persisted panes for the whole project live under one storage key; which
// sheets a given pane reappears on is decided by its own `scope` field, not
// by which key it's filed under - 'project' reappears on every sheet in the
// project, 'sheet' only on the `sheetId` it was pinned from (see
// freezePaneVisibleOnThisSheet). Stored as a plain array of {id, width,
// height, left, top, boxWidth, boxHeight, collapsed, label,
// versionId, scope, sheetId} in localStorage, with the image itself in
// IndexedDB under the same id (older entries carry it inline as `dataUrl`
// instead); nothing server-side, matching
// the rest of this feature's session-scratch nature (just longer-lived
// scratch). boxWidth/boxHeight are only present once the user has manually
// resized the pane (undefined means "stay shrink-to-fit around the image").
// versionId is whichever sheet_versions id was on screen when the pane was
// captured (the single visible overlay layer's version if captured
// mid-overlay, otherwise displayedVersionId) - see
// applyFreezePaneOverlayColor, which uses it to color-code the pane whenever
// overlay compare is later entered against that same version, whether or
// not the pane was captured there.
function freezePanesStorageKey() {
  return `hammgrid-frozen-panes:${projectId}`;
}

function loadPersistedFreezePanes() {
  try {
    return JSON.parse(localStorage.getItem(freezePanesStorageKey())) || [];
  } catch (err) {
    return [];
  }
}

function savePersistedFreezePanesList(list) {
  localStorage.setItem(freezePanesStorageKey(), JSON.stringify(list));
}

function savePersistedFreezePane(entry) {
  const list = loadPersistedFreezePanes().filter((p) => p.id !== entry.id);
  list.push(entry);
  savePersistedFreezePanesList(list);
}

function updatePersistedFreezePane(id, patch) {
  const list = loadPersistedFreezePanes();
  const entry = list.find((p) => p.id === id);
  if (!entry) return;
  Object.assign(entry, patch);
  savePersistedFreezePanesList(list);
}

function removePersistedFreezePane(id) {
  savePersistedFreezePanesList(loadPersistedFreezePanes().filter((p) => p.id !== id));
  queuePaneImageWrite(() => deletePaneImage(id));
}

// Image writes/deletes run strictly in call order, so a slow encode of an
// earlier capture can never land after (and overwrite) a sharper one, or
// resurrect an image that was just deleted.
let paneImageQueue = Promise.resolve();

function queuePaneImageWrite(task) {
  paneImageQueue = paneImageQueue.then(task).catch((err) => {
    console.warn('Could not update saved reference pane image', err);
    showToast('Could not save the pinned pane on this device.', 'error');
  });
}

function paneImageBlob(contentEl) {
  let source = contentEl;
  if (contentEl.tagName !== 'CANVAS') {
    source = document.createElement('canvas');
    source.width = contentEl.naturalWidth;
    source.height = contentEl.naturalHeight;
    source.getContext('2d').drawImage(contentEl, 0, 0);
  }
  return new Promise((resolve, reject) => {
    source.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Image encode failed'))), 'image/png');
  });
}

// Pops a floating pane out into its own OS-level window so it can be dragged
// to another monitor. A web page can't let an element leave its browser
// window, so this is the only way. Prefers Chrome/Edge's Document
// Picture-in-Picture window (no address bar or tabs, always on top) and falls
// back to a small popup window elsewhere. While it's out, the pane is hidden
// in the main window; closing the pop-out brings it back.
const poppedOutPanes = new WeakSet();
async function popOutFreezePane(paneEl, contentEl, label) {
  if (poppedOutPanes.has(paneEl)) return;
  const w = Math.max(320, Math.min(1000, Math.round(paneEl.offsetWidth * 1.5)));
  const h = Math.max(260, Math.min(800, Math.round(paneEl.offsetHeight * 1.5)));
  // Both window-opening calls must happen straight from the click, before any await.
  let win = null;
  let isPip = false;
  if (window.documentPictureInPicture) {
    try {
      win = await window.documentPictureInPicture.requestWindow({ width: w, height: h });
      isPip = true;
    } catch (e) { win = null; }
  }
  if (!win) {
    win = window.open('', '_blank', `popup=yes,width=${w},height=${h},resizable=yes`);
    if (!win) {
      showToast('Pop-out was blocked - allow pop-ups for this site and try again.', 'error');
      return;
    }
  }
  let url;
  try {
    url = URL.createObjectURL(await paneImageBlob(contentEl));
  } catch (err) {
    win.close();
    showToast(`Could not pop out: ${err.message}`, 'error');
    return;
  }

  const doc = win.document;
  if (!isPip) doc.open(), doc.write('<!DOCTYPE html><html><head></head><body></body></html>'), doc.close();
  doc.title = label || 'HammGrid pane';
  const style = doc.createElement('style');
  style.textContent = `
    html, body { margin: 0; height: 100%; background: #0f1720; color: #fff; font-family: system-ui, sans-serif; overflow: hidden; }
    .bar { display: flex; align-items: center; gap: 8px; padding: 6px 10px; background: #1b232c; font-size: 14px; height: 20px; }
    .bar .t { flex: 1; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .bar button { background: rgba(255,255,255,0.12); color: #fff; border: none; border-radius: 6px; padding: 3px 10px; font-size: 13px; cursor: pointer; }
    .bar button:hover { background: rgba(255,255,255,0.25); }
    .vp { position: absolute; top: 32px; left: 0; right: 0; bottom: 0; overflow: hidden; cursor: grab; touch-action: none; background: #fff; }
    .vp.drag { cursor: grabbing; }
    .vp img { width: 100%; height: 100%; object-fit: contain; transform-origin: 0 0; user-select: none; -webkit-user-drag: none; }
    .hint { position: absolute; right: 8px; bottom: 6px; font-size: 11px; color: #667; pointer-events: none; }`;
  doc.head.appendChild(style);
  doc.body.innerHTML = `<div class="bar"><span class="t"></span><button type="button">Bring back</button></div>
    <div class="vp"><img alt=""><span class="hint">Scroll to zoom · drag to pan · double-click to reset</span></div>`;
  doc.querySelector('.t').textContent = label || 'Pane';
  const img = doc.querySelector('img');
  const vp = doc.querySelector('.vp');
  img.src = url;

  let zoom = 1, panX = 0, panY = 0;
  const apply = () => {
    const r = vp.getBoundingClientRect();
    panX = Math.min(0, Math.max(r.width * (1 - zoom), panX));
    panY = Math.min(0, Math.max(r.height * (1 - zoom), panY));
    img.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
  };
  vp.addEventListener('wheel', (e) => {
    e.preventDefault();
    const r = vp.getBoundingClientRect();
    const vx = e.clientX - r.left, vy = e.clientY - r.top;
    const nz = Math.min(30, Math.max(1, zoom * (e.deltaY < 0 ? 1.2 : 1 / 1.2)));
    if (nz === zoom) return;
    const lx = (vx - panX) / zoom, ly = (vy - panY) / zoom;
    zoom = nz; panX = vx - lx * zoom; panY = vy - ly * zoom;
    apply();
  }, { passive: false });
  let drag = null;
  // Stop the browser's own image behaviour (drag-the-image, right-click image
  // menu) from hijacking a left-drag that should pan.
  vp.addEventListener('contextmenu', (e) => e.preventDefault());
  vp.addEventListener('dragstart', (e) => e.preventDefault());
  vp.addEventListener('mousedown', (e) => e.preventDefault());
  img.draggable = false;
  vp.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (e.button !== 0 || zoom <= 1) return;
    drag = { x: e.clientX, y: e.clientY, px: panX, py: panY };
    vp.setPointerCapture(e.pointerId);
    vp.classList.add('drag');
  });
  vp.addEventListener('pointermove', (e) => {
    if (!drag) return;
    panX = drag.px + e.clientX - drag.x;
    panY = drag.py + e.clientY - drag.y;
    apply();
  });
  const endDrag = () => { drag = null; vp.classList.remove('drag'); };
  vp.addEventListener('pointerup', endDrag);
  vp.addEventListener('pointercancel', endDrag);
  vp.addEventListener('dblclick', () => { zoom = 1; panX = 0; panY = 0; apply(); });
  win.addEventListener('resize', apply);
  doc.querySelector('button').addEventListener('click', () => win.close());

  paneEl.style.display = 'none';
  poppedOutPanes.add(paneEl);
  const finish = () => {
    clearInterval(timer);
    window.removeEventListener('pagehide', closePop);
    poppedOutPanes.delete(paneEl);
    paneEl.style.display = '';
    URL.revokeObjectURL(url);
  };
  const closePop = () => { try { win.close(); } catch (e) { /* ignore */ } };
  // Poll rather than rely on pagehide: it's the one signal that works the same
  // for PiP and popup windows, and also notices the pane being removed/closed
  // in the main window or the sheet being switched away from.
  const timer = setInterval(() => {
    if (win.closed) return finish();
    if (!paneEl.isConnected) { closePop(); finish(); }
  }, 400);
  window.addEventListener('pagehide', closePop);
}

const FREEZE_PANE_MIN_WIDTH = 80;
const FREEZE_PANE_MIN_HEIGHT = 50;
const FREEZE_PANE_RESIZE_DIRS = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];

// clientX/clientY reader that works for both a mouse event and a touch one -
// shared by every plain screen-space drag in this file that isn't already
// going through getMeasureSvgPoint's sheet-space conversion: the freeze-pane
// header/resize drags below, and setupOverlayAlignDrag's align-drag above.
// Declared as a function (not const) so it's hoisted and usable from
// setupOverlayAlignDrag despite that being defined earlier in the file.
function clientPointFromEvent(e) {
  const p = e.changedTouches ? e.changedTouches[0] : e;
  return { x: p.clientX, y: p.clientY };
}

// Builds the floating panel shell (drag handle, label, three-state pin
// button, close button, resize handles) around an already-built content
// element - a live capture <canvas> for a freshly-drawn box, or an <img>
// when rehydrating a persisted pane on a different sheet. The two
// creation paths below share everything except how the image content is
// produced.
function buildFreezePaneEl({ id, contentEl, left, top, pinState, label, collapsed, boxWidth, boxHeight, displayWidth, displayHeight, versionId }) {
  const el = document.createElement('div');
  el.className = 'freeze-pane';
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
  if (boxWidth) el.style.width = `${boxWidth}px`;
  if (boxHeight) el.style.height = `${boxHeight}px`;
  el.innerHTML = `
    <div class="freeze-pane-header">
      <span class="freeze-pane-drag-handle" title="Drag to move">&#9776;</span>
      <input type="text" class="freeze-pane-label" placeholder="Label...">
      <div class="freeze-pane-header-actions">
        <button type="button" class="icon-btn freeze-pane-popout" title="Pop out into its own window (drag it to another monitor)">&#10064;</button>
        <button type="button" class="icon-btn freeze-pane-collapse" title="Collapse">&#9650;</button>
        <button type="button" class="icon-btn freeze-pane-pin" data-pin-state="off">
          <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" focusable="false">
            <path class="pin-shape" d="M12 2C8.69 2 6 4.69 6 8c0 4.5 6 12 6 12s6-7.5 6-12c0-3.31-2.69-6-6-6zm0 8a2 2 0 110-4 2 2 0 010 4z"/>
            <circle class="pin-badge" cx="18.5" cy="4.5" r="3.5"/>
          </svg>
        </button>
        <button type="button" class="icon-btn freeze-pane-close" title="Close">&#10005;</button>
      </div>
    </div>
  `;
  contentEl.classList.add('freeze-pane-canvas');
  const viewport = document.createElement('div');
  viewport.className = 'freeze-pane-viewport';
  viewport.appendChild(contentEl);
  el.appendChild(viewport);
  for (const dir of FREEZE_PANE_RESIZE_DIRS) {
    const handle = document.createElement('div');
    handle.className = `freeze-pane-resize-handle freeze-pane-resize-${dir}`;
    el.appendChild(handle);
  }

  // Zoom/pan within the pane, independent of the pane's own on-screen box
  // size (see resize handles above) - session-only, like everything else
  // about a pane's view state, so it always starts fresh at 1x/centered on
  // a freshly-built pane rather than needing to persist yet another field.
  // Never below 1x: this is a fixed-resolution snapshot, not a live view -
  // there's nothing more of it to reveal by zooming "out" past a full fit,
  // just blank padding, so 1x doubles as both the default and the floor.
  let zoomLevel = 1;
  let panX = 0;
  let panY = 0;
  const FREEZE_PANE_MIN_ZOOM = 1;

  function applyPaneZoom() {
    const vpRect = viewport.getBoundingClientRect();
    const minPanX = vpRect.width * (1 - zoomLevel);
    const minPanY = vpRect.height * (1 - zoomLevel);
    panX = Math.min(0, Math.max(minPanX, panX));
    panY = Math.min(0, Math.max(minPanY, panY));
    contentEl.style.transform = `translate(${panX}px, ${panY}px) scale(${zoomLevel})`;
  }

  viewport.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      e.stopPropagation(); // don't also scroll-zoom the main sheet underneath
      const vpRect = viewport.getBoundingClientRect();
      const vx = e.clientX - vpRect.left;
      const vy = e.clientY - vpRect.top;
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      // At least 8x, and further whenever the capture still has detail left
      // (a large region shrunk into a small pane) - up to 2 screen px per
      // image px.
      const imageWidth = contentEl.naturalWidth || contentEl.width;
      const maxZoom = Math.max(8, (2 * imageWidth) / vpRect.width);
      const newZoom = Math.min(maxZoom, Math.max(FREEZE_PANE_MIN_ZOOM, zoomLevel * factor));
      if (newZoom === zoomLevel) return;
      // Zoom-to-cursor: keep whatever content point is under the mouse
      // fixed on screen rather than always zooming toward the corner.
      const localX = (vx - panX) / zoomLevel;
      const localY = (vy - panY) / zoomLevel;
      zoomLevel = newZoom;
      panX = vx - localX * zoomLevel;
      panY = vy - localY * zoomLevel;
      applyPaneZoom();
    },
    { passive: false }
  );

  let paneZoomDrag = null;
  viewport.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    // Always claim the click, even at the default 1x fit where there's
    // nothing to pan into yet - the pane is meant to be screen-anchored and
    // fully self-contained (see the freeze-pane module comment), and
    // without this a click on its image would otherwise bubble up and
    // start dragging the MAIN sheet underneath instead.
    e.stopPropagation();
    if (zoomLevel <= 1) return;
    paneZoomDrag = { startX: e.clientX, startY: e.clientY, origPanX: panX, origPanY: panY };
  });
  window.addEventListener('mousemove', (e) => {
    if (!paneZoomDrag) return;
    panX = paneZoomDrag.origPanX + (e.clientX - paneZoomDrag.startX);
    panY = paneZoomDrag.origPanY + (e.clientY - paneZoomDrag.startY);
    applyPaneZoom();
  });
  window.addEventListener('mouseup', () => {
    paneZoomDrag = null;
  });
  viewport.addEventListener('dblclick', (e) => {
    e.stopPropagation();
    zoomLevel = 1;
    panX = 0;
    panY = 0;
    applyPaneZoom();
  });

  document.getElementById('zoom-wrap').appendChild(el);
  // A new capture holds far more pixels than it should occupy on screen, so
  // it needs an explicit box (shrink-to-fit would open it at full image
  // size). displayWidth/Height is the size the boxed area had on screen.
  if (displayWidth && displayHeight) {
    const fit = Math.max(1, 180 / displayWidth); // keep the header usable
    boxWidth = Math.round(displayWidth * fit);
    boxHeight = Math.round(displayHeight * fit) + el.querySelector('.freeze-pane-header').offsetHeight;
    el.style.width = `${boxWidth}px`;
    el.style.height = `${boxHeight}px`;
  }
  freezePanes.push({ id, el, versionId });
  applyFreezePaneOverlayColor(el, versionId);

  const pinBtn = el.querySelector('.freeze-pane-pin');
  const labelInput = el.querySelector('.freeze-pane-label');
  const collapseBtn = el.querySelector('.freeze-pane-collapse');

  labelInput.value = label || '';

  // Three-state pin, cycling off -> sheet -> project -> off (see the
  // freeze-panes module comment). "sheet" and "project" both mean
  // "persisted," differing only in the scope field written to storage;
  // isPinned() below is the single place that collapses that distinction
  // back down to a boolean for every other persistence call site.
  const PIN_TITLES = {
    off: 'Not pinned — click to keep this pane on this drawing',
    sheet: 'Pinned to this drawing — click to keep it on every drawing',
    project: 'Pinned to every drawing — click to unpin',
  };
  const PIN_NEXT = { off: 'sheet', sheet: 'project', project: 'off' };
  let currentPinState = pinState || 'off';

  function isPinned() {
    return currentPinState !== 'off';
  }

  function applyPinButtonState() {
    pinBtn.dataset.pinState = currentPinState;
    pinBtn.title = PIN_TITLES[currentPinState];
  }
  applyPinButtonState();

  function setPinState(next) {
    currentPinState = next;
    applyPinButtonState();
    if (next === 'off') {
      removePersistedFreezePane(id);
      return;
    }
    saveImage();
    savePersistedFreezePane({
      id,
      width: contentEl.width || contentEl.naturalWidth,
      height: contentEl.height || contentEl.naturalHeight,
      left: el.offsetLeft,
      top: el.offsetTop,
      boxWidth: el.style.width ? el.offsetWidth : undefined,
      boxHeight: el.style.height ? el.offsetHeight : parseFloat(el.dataset.expandedHeight) || undefined,
      collapsed: el.classList.contains('freeze-pane-collapsed'),
      label: labelInput.value,
      versionId,
      scope: next,
      sheetId,
    });
  }
  pinBtn.addEventListener('click', () => setPinState(PIN_NEXT[currentPinState]));

  function saveImage() {
    queuePaneImageWrite(async () => putPaneImage(id, await paneImageBlob(contentEl)));
  }

  // Swaps in a sharper render of the same area (canvas captures only).
  function replaceImage(sharper) {
    if (!el.isConnected) return;
    contentEl.width = sharper.width;
    contentEl.height = sharper.height;
    contentEl.getContext('2d').drawImage(sharper, 0, 0);
    if (!isPinned()) return;
    saveImage();
    updatePersistedFreezePane(id, { width: sharper.width, height: sharper.height });
  }

  labelInput.addEventListener('input', () => {
    if (isPinned()) updatePersistedFreezePane(id, { label: labelInput.value });
  });

  // Collapsing hides the content but must not leave an explicit inline
  // height (set by a prior edge/corner resize) forcing the container to
  // stay tall with nothing visible in it - stash it on the element and
  // restore on expand.
  function setCollapsed(next) {
    if (next) {
      if (el.style.height) el.dataset.expandedHeight = el.style.height;
      el.style.height = '';
    } else if (el.dataset.expandedHeight) {
      el.style.height = el.dataset.expandedHeight;
    }
    el.classList.toggle('freeze-pane-collapsed', next);
    collapseBtn.title = next ? 'Expand' : 'Collapse';
  }
  setCollapsed(!!collapsed);
  collapseBtn.addEventListener('click', () => {
    const next = !el.classList.contains('freeze-pane-collapsed');
    setCollapsed(next);
    if (isPinned()) updatePersistedFreezePane(id, { collapsed: next });
  });

  el.querySelector('.freeze-pane-popout').addEventListener('click', () => {
    popOutFreezePane(el, contentEl, labelInput.value);
  });

  el.querySelector('.freeze-pane-close').addEventListener('click', () => {
    el.remove();
    freezePanes = freezePanes.filter((p) => p.id !== id);
    removePersistedFreezePane(id);
  });

  // Right-click anywhere on the pane: escape hatch for a pane dragged
  // somewhere its header can't be grabbed. Reset restores the size and
  // position it was created with (which also pulls it back on screen).
  const originalBox = { left, top, width: boxWidth, height: boxHeight };
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    hideTakeoffContextMenu();
    const menu = document.createElement('div');
    menu.id = 'takeoff-context-menu';
    menu.style.left = `${e.clientX}px`;
    menu.style.top = `${e.clientY}px`;
    menu.innerHTML = `
      <button type="button" data-action="reset">Reset size &amp; position</button>
      <button type="button" data-action="remove">Remove pane</button>
    `;
    document.body.appendChild(menu);
    menu.querySelector('[data-action="reset"]').addEventListener('click', () => {
      hideTakeoffContextMenu();
      delete el.dataset.expandedHeight;
      el.style.width = originalBox.width ? `${originalBox.width}px` : '';
      el.style.height = originalBox.height && !el.classList.contains('freeze-pane-collapsed') ? `${originalBox.height}px` : '';
      if (originalBox.height) el.dataset.expandedHeight = `${originalBox.height}px`;
      el.style.left = `${originalBox.left}px`;
      el.style.top = `${originalBox.top}px`;
      applyPaneZoom();
      if (isPinned()) {
        updatePersistedFreezePane(id, {
          left: el.offsetLeft,
          top: el.offsetTop,
          boxWidth: originalBox.width || undefined,
          boxHeight: originalBox.height || undefined,
        });
      }
    });
    menu.querySelector('[data-action="remove"]').addEventListener('click', () => {
      hideTakeoffContextMenu();
      el.remove();
      freezePanes = freezePanes.filter((p) => p.id !== id);
      removePersistedFreezePane(id);
    });
    setTimeout(() => {
      document.addEventListener('click', hideTakeoffContextMenu, { once: true });
      document.addEventListener(
        'keydown',
        (ev) => {
          if (ev.key === 'Escape') hideTakeoffContextMenu();
        },
        { once: true }
      );
    }, 0);
  });

  const header = el.querySelector('.freeze-pane-header');
  function startPaneDrag(e) {
    if (e.target.closest('.freeze-pane-close') || e.target.closest('.freeze-pane-pin') || e.target.closest('.freeze-pane-collapse') || e.target.closest('.freeze-pane-label'))
      return;
    e.preventDefault();
    e.stopPropagation();
    const start = clientPointFromEvent(e);
    const origLeft = el.offsetLeft;
    const origTop = el.offsetTop;
    function onMove(ev) {
      ev.preventDefault();
      const p = clientPointFromEvent(ev);
      el.style.left = `${origLeft + (p.x - start.x)}px`;
      el.style.top = `${origTop + (p.y - start.y)}px`;
    }
    function onUp() {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('touchmove', onMove);
      window.removeEventListener('touchend', onUp);
      if (isPinned()) updatePersistedFreezePane(id, { left: el.offsetLeft, top: el.offsetTop });
    }
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('touchmove', onMove, { passive: false });
    window.addEventListener('touchend', onUp);
  }
  header.addEventListener('mousedown', startPaneDrag);
  header.addEventListener('touchstart', startPaneDrag, { passive: false });

  el.querySelectorAll('.freeze-pane-resize-handle').forEach((handle) => {
    const dir = FREEZE_PANE_RESIZE_DIRS.find((d) => handle.classList.contains(`freeze-pane-resize-${d}`));
    function startResize(e) {
      e.preventDefault();
      e.stopPropagation();
      const start = clientPointFromEvent(e);
      const startX = start.x;
      const startY = start.y;
      const startWidth = el.offsetWidth;
      const startHeight = el.offsetHeight;
      const startLeft = el.offsetLeft;
      const startTop = el.offsetTop;
      // Locked to the captured image's own proportions - a resize always
      // scales it, never distorts it. Skipped while collapsed: there's no
      // visible image then, just a header bar, and the e/w-only handles
      // still shown in that state (see the CSS) are for widening the bar to
      // read a long label, not for resizing an image that isn't on screen.
      const headerHeight = el.querySelector('.freeze-pane-header').offsetHeight;
      const collapsed = el.classList.contains('freeze-pane-collapsed');
      const ratio = !collapsed && startHeight > headerHeight ? startWidth / (startHeight - headerHeight) : null;

      function onMove(ev) {
        ev.preventDefault();
        const p = clientPointFromEvent(ev);
        const dx = p.x - startX;
        const dy = p.y - startY;

        if (ratio) {
          const widthDelta = dir.includes('e') ? dx : dir.includes('w') ? -dx : 0;
          const heightDelta = dir.includes('s') ? dy : dir.includes('n') ? -dy : 0;
          const hasH = dir.includes('e') || dir.includes('w');
          const hasV = dir.includes('n') || dir.includes('s');
          // Corner handles blend both axes (smooth diagonal drag, no
          // jarring switch between which one "wins"); edge handles just
          // use their one axis, converting it to a width-equivalent so the
          // rest of the math only has to handle one dimension.
          const effectiveWidthDelta = hasH && hasV ? (widthDelta + heightDelta * ratio) / 2 : hasH ? widthDelta : heightDelta * ratio;

          let newWidth = Math.max(FREEZE_PANE_MIN_WIDTH, startWidth + effectiveWidthDelta);
          let newHeight = newWidth / ratio + headerHeight;
          if (newHeight < FREEZE_PANE_MIN_HEIGHT) {
            newHeight = FREEZE_PANE_MIN_HEIGHT;
            newWidth = Math.max(FREEZE_PANE_MIN_WIDTH, (newHeight - headerHeight) * ratio);
            newHeight = newWidth / ratio + headerHeight;
          }

          el.style.width = `${newWidth}px`;
          el.style.height = `${newHeight}px`;
          if (dir.includes('w')) el.style.left = `${startLeft + (startWidth - newWidth)}px`;
          if (dir.includes('n')) el.style.top = `${startTop + (startHeight - newHeight)}px`;
          applyPaneZoom(); // re-clamp pan - the viewport's own size just changed under it
          return;
        }

        // Collapsed: free width-only resize, unaffected by aspect ratio.
        if (dir.includes('e')) {
          el.style.width = `${Math.max(FREEZE_PANE_MIN_WIDTH, startWidth + dx)}px`;
        }
        if (dir.includes('w')) {
          const newWidth = Math.max(FREEZE_PANE_MIN_WIDTH, startWidth - dx);
          el.style.width = `${newWidth}px`;
          el.style.left = `${startLeft + (startWidth - newWidth)}px`;
        }
      }
      function onUp() {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        window.removeEventListener('touchmove', onMove);
        window.removeEventListener('touchend', onUp);
        if (!isPinned()) return;
        const patch = { left: el.offsetLeft, top: el.offsetTop, boxWidth: el.offsetWidth };
        if (!el.classList.contains('freeze-pane-collapsed')) patch.boxHeight = el.offsetHeight;
        updatePersistedFreezePane(id, patch);
      }
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      window.addEventListener('touchmove', onMove, { passive: false });
      window.addEventListener('touchend', onUp);
    }
    handle.addEventListener('mousedown', startResize);
    handle.addEventListener('touchstart', startResize, { passive: false });
  });

  return { setPinState, replaceImage };
}

// Pixel budget for one pane's image - sharp enough to read notes after
// zooming in, while staying well under iPad Safari's canvas size ceiling.
const FREEZE_CAPTURE_MAX_PIXELS = 12e6;
const FREEZE_CAPTURE_MAX_UPSCALE = 3; // over the sheet canvas's own resolution

// Re-renders just the boxed area from the PDF's vectors at higher resolution
// than #pdf-canvas holds. Resolves null when that isn't possible or worth it,
// leaving the pane on its direct canvas copy.
async function renderSharpRegion(rect, versionId) {
  // Overlay shows preview images, and PlanSwift imports are a raster that is
  // too heavy to decode again on iPad (see useStretchedPreview).
  if (overlayActive || !currentPdfPage || currentPdfVersionId !== versionId || isPlanswiftRaster(versionId)) return null;
  const k = Math.min(FREEZE_CAPTURE_MAX_UPSCALE, Math.sqrt(FREEZE_CAPTURE_MAX_PIXELS / (rect.width * rect.height)));
  if (k < 1.15) return null;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(rect.width * k);
  canvas.height = Math.round(rect.height * k);
  const viewport = currentPdfPage.getViewport({ scale: currentRenderScale * k, offsetX: -rect.x * k, offsetY: -rect.y * k });
  try {
    await currentPdfPage.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
  } catch (err) {
    console.warn('Sharp reference pane render failed', err); // e.g. sheet changed mid-render
    return null;
  }
  return canvas;
}

function createFreezePane(dragRect) {
  const pdfCanvas = document.getElementById('pdf-canvas');
  const svg = document.getElementById('markup-svg');
  const scale = zoomPan ? zoomPan.state.scale : 1;
  // Clip to the sheet, so a drag past its edge doesn't pad the capture.
  const x = Math.max(0, dragRect.x);
  const y = Math.max(0, dragRect.y);
  const rect = {
    x,
    y,
    width: Math.min(pdfCanvas.width, dragRect.x + dragRect.width) - x,
    height: Math.min(pdfCanvas.height, dragRect.y + dragRect.height) - y,
  };
  if (rect.width < 1 || rect.height < 1) return;
  // Copy at the sheet canvas's own resolution, NOT the on-screen size: how far
  // out the user is zoomed only decides how big the pane opens, never how much
  // detail it holds.
  const shrink = Math.min(1, Math.sqrt(FREEZE_CAPTURE_MAX_PIXELS / (rect.width * rect.height)));
  const destW = Math.max(1, Math.round(rect.width * shrink));
  const destH = Math.max(1, Math.round(rect.height * shrink));

  const captureCanvas = document.createElement('canvas');
  captureCanvas.width = destW;
  captureCanvas.height = destH;
  const ctx = captureCanvas.getContext('2d');
  ctx.drawImage(pdfCanvas, rect.x, rect.y, rect.width, rect.height, 0, 0, destW, destH);

  // Convert the sheet-space rect back to a screen position for the panel's
  // initial placement - the reverse of getMeasureSvgPoint's math.
  const svgRect = svg.getBoundingClientRect();
  const vb = svg.viewBox.baseVal;
  const screenX = svgRect.left + (rect.x / vb.width) * svgRect.width;
  const screenY = svgRect.top + (rect.y / vb.height) * svgRect.height;

  // Which sheet_versions id was actually on screen for this capture - the
  // single visible overlay layer's real version id (not just 'a'/'b', which
  // only means something for the current overlay session) if captured
  // mid-overlay, otherwise whatever version the normal single-sheet view was
  // showing. See applyFreezePaneOverlayColor for how this drives color-
  // coding whenever overlay compare is (re)entered later.
  const versionId = overlayActive ? overlayLayers[freezeOverlaySourceLayer] : displayedVersionId;

  // New panes start pinned to this drawing so they survive switching sheets;
  // the pin button can still unpin or widen to every drawing.
  const pane = buildFreezePaneEl({
    id: `${Date.now()}-${++freezePaneIdCounter}`,
    contentEl: captureCanvas,
    left: screenX,
    top: screenY,
    pinState: 'off',
    displayWidth: rect.width * scale,
    displayHeight: rect.height * scale,
    versionId,
  });
  pane.setPinState('sheet');
  renderSharpRegion(rect, versionId).then((sharper) => {
    if (sharper) pane.replaceImage(sharper);
  });
}

// A "sheet"-scoped entry only comes back on the sheet it was pinned from;
// a "project"-scoped one comes back everywhere. Older entries saved before
// the sheet/project split has a scope field default to 'project' (the only
// mode that existed then), so nothing already pinned disappears.
function freezePaneVisibleOnThisSheet(entry) {
  const scope = entry.scope || 'project';
  return scope === 'project' || String(entry.sheetId) === String(sheetId);
}

async function restorePersistedFreezePanes() {
  for (const entry of loadPersistedFreezePanes()) {
    if (!freezePaneVisibleOnThisSheet(entry)) continue;
    let src = entry.dataUrl;
    if (!src) {
      const blob = await getPaneImage(entry.id).catch(() => null);
      if (!blob) continue;
      src = URL.createObjectURL(blob);
    }
    const img = document.createElement('img');
    img.src = src;
    img.width = entry.width;
    img.height = entry.height;
    buildFreezePaneEl({
      id: entry.id,
      contentEl: img,
      left: entry.left,
      top: entry.top,
      pinState: entry.scope || 'project',
      label: entry.label,
      collapsed: entry.collapsed,
      boxWidth: entry.boxWidth,
      boxHeight: entry.boxHeight,
      versionId: entry.versionId,
    });
  }
}

// Single-finger only, same convention as isPrimaryTakeoffTouch elsewhere in
// this file - a two-finger touch is zoomPan.js's pinch/pan gesture, not a
// freeze-pane drag.
function isPrimaryFreezeTouch(e) {
  return !e.touches || e.touches.length === 1;
}

function setupFreezePaneTool() {
  const svg = document.getElementById('markup-svg');

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && freezeArmed) {
      disarmFreezePane();
      return;
    }
    if (e.key.toLowerCase() !== 'p' || freezeArmed) return;
    const tag = document.activeElement && document.activeElement.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (markupsController && markupsController.isToolActive()) return;
    if (measureTool || takeoffTool || editingInstance) return;
    armFreezePane();
  });

  // iPad has no keyboard, so P alone isn't a way in - a button in the
  // Reference pane section (see sheet.html) is the touch equivalent, same
  // arm/disarm toggle either way gets to. A deliberate tap is allowed to
  // interrupt an in-progress measure/take-off (armFreezePane disarms them
  // itself) unlike the P shortcut above, which stays silent through those to
  // avoid an accidental keystroke nuking work in progress.
  document.getElementById('freeze-pane-tool-btn').addEventListener('click', () => {
    if (freezeArmed) disarmFreezePane();
    else armFreezePane();
  });
  document.getElementById('freeze-pane-cancel-btn').addEventListener('click', disarmFreezePane);

  svg.addEventListener(
    'mousedown',
    (e) => {
      if (!freezeArmed || e.button !== 0) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      freezeDragStart = getMeasureSvgPoint(e);
      redrawFreezeDraft(freezeDragStart);
    },
    true
  );

  svg.addEventListener('mousemove', (e) => {
    if (!freezeArmed || !freezeDragStart) return;
    redrawFreezeDraft(getMeasureSvgPoint(e));
  });

  window.addEventListener('mouseup', (e) => {
    if (!freezeArmed || !freezeDragStart) return;
    const r = rectFromCorners(freezeDragStart, getMeasureSvgPoint(e));
    // Capture BEFORE disarming - disarmFreezePane() clears
    // freezeOverlaySourceLayer, which createFreezePane still needs to know
    // which overlay side this capture came from (see its own comment).
    if (r.width > 4 && r.height > 4) createFreezePane(r);
    disarmFreezePane();
  });

  // Touch equivalents of the three mouse handlers above - iOS never fires
  // mousedown/mousemove/mouseup for a touch drag, only a synthesized click
  // ~300ms after touchend (too late, and no drag at all), same reasoning as
  // the take-off edit tools' touch handling elsewhere in this file.
  svg.addEventListener(
    'touchstart',
    (e) => {
      if (!freezeArmed || !isPrimaryFreezeTouch(e)) return;
      e.preventDefault(); // claim the gesture immediately, same as takeoff edit's touchstart
      freezeDragStart = getMeasureSvgPoint(e);
      redrawFreezeDraft(freezeDragStart);
    },
    { passive: false }
  );
  svg.addEventListener(
    'touchmove',
    (e) => {
      if (!freezeArmed || !freezeDragStart || !isPrimaryFreezeTouch(e)) return;
      e.preventDefault();
      redrawFreezeDraft(getMeasureSvgPoint(e));
    },
    { passive: false }
  );
  window.addEventListener('touchend', (e) => {
    if (!freezeArmed || !freezeDragStart || e.touches.length > 0) return;
    const r = rectFromCorners(freezeDragStart, getMeasureSvgPoint(e));
    // Capture BEFORE disarming - see the mouseup handler's comment above.
    if (r.width > 4 && r.height > 4) createFreezePane(r);
    disarmFreezePane();
  });
}

// Average of all vertices - simple, deterministic stand-in for "where is
// this shape" when deciding which scale zone (if any) it falls in. Good
// enough for real-world zone boxes; a shape that's deliberately split across
// a zone boundary is a corner case not worth a full polygon-clip solution.
function centroidOfPoints(points) {
  const sum = points.reduce((acc, p) => ({ x: acc.x + p.x, y: acc.y + p.y }), { x: 0, y: 0 });
  return { x: sum.x / points.length, y: sum.y / points.length };
}

function findScaleZoneAt(pt) {
  return scaleZones.find((z) => pt.x >= z.x && pt.x <= z.x + z.width && pt.y >= z.y && pt.y <= z.y + z.height);
}

// The scale that applies to a given shape - a zone's scale if its centroid
// falls inside one of this sheet's scale zones, otherwise the sheet's normal
// single scale (unchanged behavior for sheets with no zones at all, and the
// fallback for anything outside every zone on sheets that do have them).
function effectiveScaleFeetPerInch(points) {
  if (scaleZones.length === 0) return scaleFeetPerInch;
  const zone = findScaleZoneAt(centroidOfPoints(points));
  return zone ? zone.scale_feet_per_inch : scaleFeetPerInch;
}

function pixelsToFeet(pixelDist, feetPerInch) {
  const inches = pixelDist / currentRenderScale / 72;
  return inches * feetPerInch;
}

function formatFeetInches(feetDecimal) {
  const totalInches = Math.round(feetDecimal * 12);
  const feet = Math.floor(totalInches / 12);
  const inches = totalInches % 12;
  return `${feet}'-${inches}"`;
}

function polylineLengthFeet(pts) {
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    total += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  }
  return pixelsToFeet(total, effectiveScaleFeetPerInch(pts));
}

function polygonAreaFeet(pts) {
  let area2 = 0;
  for (let i = 0; i < pts.length; i++) {
    const p1 = pts[i];
    const p2 = pts[(i + 1) % pts.length];
    area2 += p1.x * p2.y - p2.x * p1.y;
  }
  const pixelArea = Math.abs(area2) / 2;
  const feetPerPixel = (1 / currentRenderScale / 72) * effectiveScaleFeetPerInch(pts);
  return pixelArea * feetPerPixel * feetPerPixel;
}

// Net area for a take-off's outer boundary minus any subtracted holes - the
// single source of truth for an area instance's quantity everywhere it's
// computed (placement, subtraction, edit-mode drag/delete).
function netAreaFeet(points, holes) {
  const outer = polygonAreaFeet(points);
  const holesArea = (holes || []).reduce((sum, h) => sum + polygonAreaFeet(h), 0);
  return Math.max(0, outer - holesArea);
}

// Outer-boundary perimeter only (holes excluded) - a subtracted opening
// isn't a wall line, so it doesn't factor into "how much rubber base does
// this room need."
function polygonPerimeterFeet(points) {
  return polylineLengthFeet([...points, points[0]]);
}

// SVG path `d` for an area boundary with subtracted holes - one closed
// subpath per ring, rendered together with fill-rule="evenodd" so hole
// subpaths visibly punch through the outer fill.
function ringToPathSegment(ring) {
  return `M ${ring.map((p) => `${p.x},${p.y}`).join(' L ')} Z`;
}

function areaPathD(points, holes) {
  return [ringToPathSegment(points), ...(holes || []).map(ringToPathSegment)].join(' ');
}

// 4 rectangle corners (in placement order) from two opposite corners -
// backs the box-draw shortcut for area take-offs/subtractions.
function boxCorners(a, b) {
  return [
    { x: a.x, y: a.y },
    { x: b.x, y: a.y },
    { x: b.x, y: b.y },
    { x: a.x, y: b.y },
  ];
}

// {x, y, width, height} from two opposite corners, in either click order -
// the scale-zone rectangle shape (see scaleZoneDraft/setupScaleZoneDrawInteraction).
function rectFromCorners(a, b) {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  };
}

// PlanSwift-style 3-point arc: `from` is the already-placed point the curve
// starts at, `through` is a point the curve passes through (picks the
// curvature/direction), `to` is where it ends. Returns the tessellated
// points from just after `from` up to (and ending exactly on) `to` - `from`
// itself is not included, since it's already the last entry in takeoffPoints.
// Degenerate/collinear input (undefined circle) falls back to a straight
// line rather than throwing.
function arcPointsThrough(from, through, to, segments = 24) {
  const ax = from.x,
    ay = from.y,
    bx = through.x,
    by = through.y,
    cx = to.x,
    cy = to.y;
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-6) return [to];

  const aSq = ax * ax + ay * ay;
  const bSq = bx * bx + by * by;
  const cSq = cx * cx + cy * cy;
  const centerX = (aSq * (by - cy) + bSq * (cy - ay) + cSq * (ay - by)) / d;
  const centerY = (aSq * (cx - bx) + bSq * (ax - cx) + cSq * (bx - ax)) / d;
  const r = Math.hypot(ax - centerX, ay - centerY);

  const angleFrom = Math.atan2(ay - centerY, ax - centerX);
  const angleThrough = Math.atan2(by - centerY, bx - centerX);
  const angleTo = Math.atan2(cy - centerY, cx - centerX);

  // Sweep counterclockwise (increasing angle) from `from` to `to` and check
  // whether `through`'s angle falls inside that sweep - if not, the real
  // curve goes the other way around the circle (clockwise).
  const twoPi = Math.PI * 2;
  let sweepCCW = angleTo - angleFrom;
  while (sweepCCW < 0) sweepCCW += twoPi;
  let throughOffsetCCW = angleThrough - angleFrom;
  while (throughOffsetCCW < 0) throughOffsetCCW += twoPi;
  const sweep = throughOffsetCCW <= sweepCCW ? sweepCCW : sweepCCW - twoPi;

  const points = [];
  for (let i = 1; i <= segments; i++) {
    const angle = angleFrom + sweep * (i / segments);
    points.push({ x: centerX + r * Math.cos(angle), y: centerY + r * Math.sin(angle) });
  }
  points[points.length - 1] = { x: to.x, y: to.y }; // land exactly on the clicked endpoint, not the trig approximation
  return points;
}

function redrawMeasure(livePt) {
  const g = ensureMeasureLayer();
  g.innerHTML = '';
  let pts;
  let handlePts = measurePoints;
  if (livePt && measureArcThrough) {
    const start = measurePoints[measurePoints.length - 1];
    pts = [...measurePoints, ...arcPointsThrough(start, measureArcThrough, livePt)];
    handlePts = [...measurePoints, measureArcThrough];
  } else {
    pts = livePt ? [...measurePoints, livePt] : measurePoints;
    if (livePt) handlePts = pts;
  }
  if (pts.length === 0) {
    updateLiveResult(pts);
    return;
  }

  // Zoom is a CSS transform on an ancestor div, outside the SVG's own
  // coordinate system, so vector-effect="non-scaling-stroke" can't see it -
  // divide by the current scale instead, same technique as markups.js, so
  // these stay a constant size on screen regardless of zoom.
  const scale = zoomPan ? zoomPan.state.scale : 1;

  const poly = measureSvgNs('polyline');
  poly.setAttribute('points', pts.map((p) => `${p.x},${p.y}`).join(' '));
  poly.setAttribute('stroke', '#f59e0b');
  poly.setAttribute('stroke-width', 2 / scale);
  poly.setAttribute('fill', 'none');
  poly.setAttribute('stroke-dasharray', `${5 / scale} ${3 / scale}`);
  g.appendChild(poly);

  for (const p of handlePts) {
    const c = measureSvgNs('circle');
    c.setAttribute('cx', p.x);
    c.setAttribute('cy', p.y);
    c.setAttribute('r', 4 / scale);
    c.setAttribute('fill', '#f59e0b');
    g.appendChild(c);
  }
  updateLiveResult(pts);
}

// Single source of truth for the result box - called on every point placed
// AND on every mousemove while measuring, so the number visibly updates as
// the user moves the mouse, not just once at the very end.
function updateLiveResult(pts) {
  const resultEl = document.getElementById('measure-result');
  if (measureTool === 'line' || measureTool === 'perimeter') {
    if (pts.length < 2) {
      resultEl.style.display = 'none';
      return;
    }
    const feet = polylineLengthFeet(pts); // a line is 2 points unless an arc added more
    resultEl.textContent = `Length: ${feet.toFixed(1)} ft (${formatFeetInches(feet)})`;
    resultEl.style.display = 'block';
  } else if (measureTool === 'area') {
    if (pts.length < 3) {
      resultEl.style.display = 'none';
      return;
    }
    const areaFt = polygonAreaFeet(pts);
    const perimFt = polylineLengthFeet([...pts, pts[0]]);
    resultEl.textContent = `Area: ${areaFt.toLocaleString(undefined, { maximumFractionDigits: 0 })} SF, Perimeter: ${perimFt.toFixed(1)} ft`;
    resultEl.style.display = 'block';
  } else {
    resultEl.style.display = 'none';
  }
}

function stopMeasureTool() {
  measureTool = null;
  document.querySelectorAll('#measure-tool-grid .tool-btn').forEach((b) => b.classList.remove('active'));
}

function finishMeasurement() {
  if (measureTool === 'perimeter' && measurePoints.length >= 2) {
    updateLiveResult(measurePoints);
  } else if (measureTool === 'area' && measurePoints.length >= 3) {
    updateLiveResult(measurePoints);
    const g = ensureMeasureLayer();
    g.innerHTML = '';
    const poly = measureSvgNs('polygon');
    poly.setAttribute('points', measurePoints.map((p) => `${p.x},${p.y}`).join(' '));
    poly.setAttribute('stroke', '#f59e0b');
    poly.setAttribute('stroke-width', 2 / (zoomPan ? zoomPan.state.scale : 1));
    poly.setAttribute('fill', '#f59e0b');
    poly.setAttribute('fill-opacity', '0.15');
    g.appendChild(poly);
  }
  stopMeasureTool();
}

// Click/hover point for the measure tools: Shift locks to 0/45/90 from the
// last placed point (inverted when the take-off "axis lock" toggle is pinned),
// never during arc placement since a curve isn't orthogonal.
function measureEventPoint(e) {
  const pt = getMeasureSvgPoint(e);
  const wantsSnap = axisLockPinned ? !e.shiftKey : e.shiftKey;
  if (wantsSnap && measurePoints.length > 0 && !measureAwaitingArc && !measureArcThrough) {
    return snapToAngle(measurePoints[measurePoints.length - 1], pt);
  }
  return pt;
}

function setupMeasureInteraction() {
  const svg = document.getElementById('markup-svg');
  // Capture phase + unconditional on target: an existing markup (even an
  // invisible fill-opacity:0.001 hit-area) sits on top of the drawing and
  // calls stopPropagation() on its own click handler, which was silently
  // swallowing every measurement click that happened to land on or near one
  // - including the just-placed point marker itself. Capturing here means
  // this runs before any per-markup listener ever gets the event.
  svg.addEventListener(
    'click',
    (e) => {
      if (!measureTool) return;
      e.stopPropagation();
      const pt = measureEventPoint(e);

      // Arc mode (armed by "A"): first click = a point the curve passes
      // through, second = where it ends. Same as the take-off tools.
      if (measureAwaitingArc) {
        measureAwaitingArc = false;
        measureArcThrough = pt;
        redrawMeasure();
        return;
      }
      if (measureArcThrough) {
        const start = measurePoints[measurePoints.length - 1];
        measurePoints.push(...arcPointsThrough(start, measureArcThrough, pt));
        measureArcThrough = null;
        redrawMeasure();
        if (measureTool === 'line') stopMeasureTool();
        return;
      }

      if (measureTool === 'line') {
        measurePoints.push(pt);
        redrawMeasure();
        if (measurePoints.length === 2) stopMeasureTool();
        return;
      }

      if (measurePoints.length > 2) {
        const last = measurePoints[measurePoints.length - 1];
        if (Math.hypot(pt.x - last.x, pt.y - last.y) < 6) {
          finishMeasurement();
          return;
        }
      }
      measurePoints.push(pt);
      redrawMeasure();
    },
    true
  );

  svg.addEventListener('mousemove', (e) => {
    if (!measureTool || measurePoints.length === 0) return;
    redrawMeasure(measureEventPoint(e));
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && measureTool && measureTool !== 'line') finishMeasurement();
    if ((e.key === 'a' || e.key === 'A') && measureTool && measurePoints.length > 0 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const tag = (document.activeElement && document.activeElement.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      e.preventDefault();
      measureAwaitingArc = true;
      measureArcThrough = null;
      showToast('Click a point on the curve, then click where it ends.');
    }
    if (e.key === 'Escape' && measureTool) {
      // Back out of a pending arc first, like the take-off tools.
      if (measureAwaitingArc || measureArcThrough) {
        measureAwaitingArc = false;
        measureArcThrough = null;
        redrawMeasure();
        return;
      }
      clearMeasure();
      stopMeasureTool();
    }
  });
}

function setupMeasureTools() {
  const grid = document.getElementById('measure-tool-grid');
  const defs = [
    { tool: 'line', title: 'Line measurement' },
    { tool: 'perimeter', title: 'Perimeter (polyline)' },
    { tool: 'area', title: 'Area (polygon)' },
  ];
  for (const def of defs) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tool-btn tool-icon-btn';
    btn.dataset.tool = def.tool;
    btn.title = def.title;
    btn.innerHTML = MEASURE_ICONS[def.tool];
    btn.addEventListener('click', () => {
      if (overlayActive) return;
      if (!scaleFeetPerInch) {
        scalePrompt.open(() => btn.click());
        return;
      }
      const turningOn = measureTool !== def.tool;
      clearMeasure();
      deactivateTakeoff();
      if (earthwork) earthwork.disarm();
      if (markupsController) markupsController.forceSelectTool();
      measureTool = turningOn ? def.tool : null;
      grid.querySelectorAll('.tool-btn').forEach((b) => b.classList.toggle('active', b.dataset.tool === measureTool));
    });
    grid.appendChild(btn);
  }

  document.getElementById('measure-clear-btn').addEventListener('click', () => {
    clearMeasure();
    stopMeasureTool();
  });

  setupMeasureInteraction();
}

// ---------- Take-off tools ----------
// Layered on the measure tool's math/interaction pattern, but each placed
// measurement belongs to a named/colored project-level item that accumulates
// a running total, and the tool stays armed across placements (and across
// sheet navigation, via localStorage) instead of ending after one shot.

function ensureTakeoffDraftLayer() {
  const svg = document.getElementById('markup-svg');
  let g = svg.querySelector('#takeoff-draft-layer');
  if (!g) {
    g = measureSvgNs('g');
    g.id = 'takeoff-draft-layer';
    svg.appendChild(g);
  }
  return g;
}

function ensureTakeoffInstancesLayer() {
  const svg = document.getElementById('markup-svg');
  let g = svg.querySelector('#takeoff-instances-layer');
  if (!g) {
    g = measureSvgNs('g');
    g.id = 'takeoff-instances-layer';
    svg.appendChild(g);
  }
  return g;
}

// Take-off geometry has no version concept (see loadSheetTakeoffInstances) -
// unlike markups/measurements, existing take-offs stay visible throughout
// overlay compare, the same as normal viewing, not just while a tool/edit
// happens to be armed. #markup-svg is force-hidden during overlay by default
// (see enterOverlay); this re-shows it, scoped via .overlay-takeoff-active
// (see style.css) to just the take-off layers. Freeze pane wants an
// unobstructed capture, so it takes exclusive ownership of the svg's
// display/class while armed (see armFreezePane) - this bails out rather than
// fight that, and disarmFreezePane() calls back in here once it lets go.
function syncTakeoffOverlaySvgVisibility() {
  const svg = document.getElementById('markup-svg');
  if (!svg || !overlayActive || freezeArmed) return;
  // The Flag tool also needs the svg, scoped to just its draft box.
  const flagArmed = !!markupsController && markupsController.isFlagging();
  const takeoffVisible = !!canTakeoff && !flagArmed;
  svg.classList.toggle('overlay-flag-active', flagArmed);
  svg.classList.toggle('overlay-takeoff-active', takeoffVisible);
  svg.style.display = takeoffVisible || flagArmed ? '' : 'none';
}

// Mid-trace Undo goes back one click at a time (an arc is one click's worth of
// many points): draftMarks holds the point count before each click.
let draftMarks = [];
let draftRedo = [];
function pushDraftPoints(...points) {
  draftMarks.push(takeoffPoints.length);
  draftRedo = [];
  takeoffPoints.push(...points);
}

function undoDraftStep() {
  if (awaitingArcThrough || arcThroughPoint) {
    awaitingArcThrough = false;
    arcThroughPoint = null;
    redrawTakeoff();
    return true;
  }
  if (takeoffPoints.length <= continuingSeedPointCount) return false;
  let mark = draftMarks.pop();
  while (mark !== undefined && mark >= takeoffPoints.length) mark = draftMarks.pop(); // Backspace already removed these
  draftRedo.push(takeoffPoints.splice(mark === undefined ? takeoffPoints.length - 1 : Math.max(mark, continuingSeedPointCount)));
  redrawTakeoff();
  return true;
}

function redoDraftStep() {
  const points = draftRedo.pop();
  if (!points) return false;
  draftMarks.push(takeoffPoints.length);
  takeoffPoints.push(...points);
  redrawTakeoff();
  return true;
}

function clearTakeoffDraft() {
  draftMarks = [];
  draftRedo = [];
  takeoffPoints = [];
  awaitingArcThrough = false;
  arcThroughPoint = null;
  ensureTakeoffDraftLayer().innerHTML = '';
  const liveQtyEl = document.getElementById('takeoff-item-actions-live-qty');
  if (liveQtyEl) liveQtyEl.textContent = '';
  resetLiveTakeoffItemTotals();
  updateUndoButtons();
}

// Restores every pane row's total to its last-rendered committed value (see
// updateLiveTakeoffItemTotals) - called whenever the draft clears, so a
// stale live-preview number can't linger if a submit fails partway (the
// success path corrects it anyway via the reload's own renderTakeoffPane,
// but this covers the gap, and the error path since that one never
// re-renders at all).
function resetLiveTakeoffItemTotals() {
  takeoffDoc().querySelectorAll('#takeoff-items-list .takeoff-item-row').forEach((row) => {
    const item = takeoffItems.find((i) => i.id === Number(row.dataset.itemId));
    const totalEl = row.querySelector('.takeoff-item-total');
    if (item && totalEl) totalEl.textContent = formatTakeoffQuantity(item, Number(row.dataset.sheetTotal) || 0);
  });
}

// Live running total in the item's own pane row while a linear/perimeter/
// area is being traced - the row-level analog of updateLiveTakeoffQuantity's
// bottom-bar figure. Overlays the in-progress trace's effect on top of
// whatever committed total the row was last rendered with (see its
// data-sheet-total, stashed in renderTakeoffPane) via a plain textContent
// write - no re-grouping sheetTakeoffInstances and no re-rendering the list
// on every mousemove, so this stays cheap regardless of trace frequency.
function updateLiveTakeoffItemTotals(pts) {
  if (!pts || pts.length === 0 || takeoffTool === 'count' || takeoffTool === 'assembly-box') return;
  const isArea = takeoffTool === 'area';
  if (isArea && pts.length < 3) return;

  function applyLiveTotal(itemId, rawTotal) {
    const row = takeoffDoc().querySelector(`#takeoff-items-list .takeoff-item-row[data-item-id="${itemId}"]`);
    const totalEl = row && row.querySelector('.takeoff-item-total');
    const item = takeoffItems.find((i) => i.id === itemId);
    if (totalEl && item) totalEl.textContent = formatTakeoffQuantity(item, rawTotal);
  }

  // Subtracting a hole reduces the target instance's own net area - the
  // row's stashed total already reflects every hole finished earlier in
  // this same "stays armed for more holes" session (each one reloads
  // instances and re-renders before the next hole starts), so only this
  // one in-progress hole's area needs subtracting here.
  if (subtractingIntoInstanceId) {
    const target = sheetTakeoffInstances.find((i) => i.id === subtractingIntoInstanceId);
    const row = target && takeoffDoc().querySelector(`#takeoff-items-list .takeoff-item-row[data-item-id="${target.item_id}"]`);
    if (!row) return;
    const base = Number(row.dataset.sheetTotal) || 0;
    applyLiveTotal(target.item_id, Math.max(0, base - polygonAreaFeet(pts)));
    return;
  }

  // Continuing an existing instance swaps its old (already-in-base)
  // committed quantity for the extended one, rather than adding a new
  // instance's worth on top.
  if (continuingInstanceId) {
    const target = sheetTakeoffInstances.find((i) => i.id === continuingInstanceId);
    const row = target && takeoffDoc().querySelector(`#takeoff-items-list .takeoff-item-row[data-item-id="${target.item_id}"]`);
    if (!row) return;
    const base = Number(row.dataset.sheetTotal) || 0;
    const newQuantity = isArea ? netAreaFeet(pts, target.geometry.holes) : polylineLengthFeet(pts);
    applyLiveTotal(target.item_id, base - target.quantity + newQuantity);
    return;
  }

  // Fresh placement (possibly multi-select) - a brand-new instance's worth
  // gets added on top of every combined item's own base total.
  const newQuantity = isArea ? polygonAreaFeet(pts) : polylineLengthFeet(pts);
  const itemIds = activeTakeoffItemId ? [activeTakeoffItemId, ...multiSelectExtraItemIds] : [...multiSelectExtraItemIds];
  for (const itemId of itemIds) {
    const row = takeoffDoc().querySelector(`#takeoff-items-list .takeoff-item-row[data-item-id="${itemId}"]`);
    if (!row) continue;
    applyLiveTotal(itemId, (Number(row.dataset.sheetTotal) || 0) + newQuantity);
  }
}

// Live running quantity in the pane's bottom action bar (see
// takeoff-item-actions-live-qty) while a linear/perimeter/area is being
// traced - mirrors exactly what finishTakeoffInstance would compute if the
// trace stopped right now (same math, same subtract/continue branches), so
// the number never surprises you when you actually click to finish. `pts`
// is redrawTakeoff's already-computed "shape as it would commit right now"
// array - this never recomputes it.
function updateLiveTakeoffQuantity(pts) {
  const el = document.getElementById('takeoff-item-actions-live-qty');
  if (!el) return;
  const item = getActiveTakeoffItem();
  if (!pts || pts.length === 0 || !item || takeoffTool === 'count' || takeoffTool === 'assembly-box') {
    el.textContent = '';
    return;
  }
  const isArea = takeoffTool === 'area';
  if (isArea && pts.length < 3) {
    el.textContent = ''; // no enclosed area yet with fewer than 3 points
    return;
  }
  if (subtractingIntoInstanceId) {
    // The hole itself, not run through the item's output formula - a
    // formula like "takeoff * Wall_Height" describes the wall, not the
    // opening being cut out of it.
    el.textContent = `New opening: ${formatRawTakeoffQuantity('area', polygonAreaFeet(pts))}`;
    return;
  }
  if (continuingInstanceId) {
    const target = sheetTakeoffInstances.find((i) => i.id === continuingInstanceId);
    const holes = target && target.geometry.holes;
    const quantity = isArea ? netAreaFeet(pts, holes) : polylineLengthFeet(pts);
    el.textContent = formatTakeoffQuantity(item, quantity);
    return;
  }
  const quantity = isArea ? polygonAreaFeet(pts) : polylineLengthFeet(pts);
  el.textContent = formatTakeoffQuantity(item, quantity);
}

// Length of just the segment being drawn (last placed point to the cursor),
// so a known dimension like an 8' return can be hit without stopping to
// measure. Linear and perimeter show true length; area shows how far left/right
// and up/down the cursor is from that point. `segmentPts` is null when there's no
// live segment (nothing placed yet, or the cursor isn't being tracked); the
// slot stays up with a dash so the bar doesn't reflow between clicks.
function updateLiveSegmentLength(segmentPts, scalePts) {
  const el = document.getElementById('takeoff-item-actions-segment');
  if (!el) return;
  const isArea = takeoffTool === 'area';
  if (!isArea && takeoffTool !== 'linear' && takeoffTool !== 'perimeter') {
    el.style.display = 'none';
    return;
  }
  el.style.display = '';
  el.title = isArea ? 'Left/right and up/down from your last point to the cursor' : 'Length from your last point to the cursor';
  if (!segmentPts) {
    el.textContent = isArea ? '↔ —  ↕ —' : 'Segment: —';
    return;
  }
  // Scaled by the whole trace's scale (not the segment's) so the segments
  // always add up to the running total, even across a scale zone.
  const feetPerInch = effectiveScaleFeetPerInch(scalePts);
  const format = (pixels) => formatFeetInches(pixelsToFeet(pixels, feetPerInch));
  if (isArea) {
    const from = segmentPts[0];
    const to = segmentPts[segmentPts.length - 1];
    el.textContent = `↔ ${format(Math.abs(to.x - from.x))}  ↕ ${format(Math.abs(to.y - from.y))}`;
    return;
  }
  let pixels = 0;
  for (let i = 1; i < segmentPts.length; i++) {
    pixels += Math.hypot(segmentPts[i].x - segmentPts[i - 1].x, segmentPts[i].y - segmentPts[i - 1].y);
  }
  el.textContent = `Segment: ${format(pixels)}`;
}

function getActiveTakeoffItem() {
  return takeoffItems.find((i) => i.id === activeTakeoffItemId) || null;
}

// Locks `to` onto the nearest 45deg increment (horizontal/vertical/diagonal)
// measured from `from`, at the same distance `to` was actually placed at.
function snapToAngle(from, to) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  if (dist === 0) return { ...to };
  const step = Math.PI / 4;
  const snappedAngle = Math.round(Math.atan2(dy, dx) / step) * step;
  return {
    x: from.x + Math.cos(snappedAngle) * dist,
    y: from.y + Math.sin(snappedAngle) * dist,
  };
}

// Every point of every instance already on this sheet, plus whatever's in
// the current in-progress draft - "a point from the current or another
// take-off" per spec. Rebuilt on demand rather than cached/invalidated,
// which is simpler and fine at the point counts a single sheet realistically
// has.
function collectTakeoffSnapCandidates() {
  const points = [...takeoffPoints];
  for (const inst of sheetTakeoffInstances) {
    if (!inst.geometry) continue;
    if (inst.geometry.points) points.push(...inst.geometry.points);
    if (inst.geometry.holes) for (const hole of inst.geometry.holes) points.push(...hole);
  }
  return points;
}

// Threshold is in screen pixels (divided by zoom scale to get back to SVG
// units) rather than a fixed drawing distance, per spec - "keep that close
// relative to the view... not relative to the position on the drawing," so
// the snap radius feels the same whether zoomed in or out.
function findNearbyTakeoffSnapPoint(pt) {
  const scale = zoomPan ? zoomPan.state.scale : 1;
  const thresholdSvg = 12 / scale;
  let best = null;
  let bestDist = thresholdSvg;
  for (const cand of collectTakeoffSnapCandidates()) {
    const d = Math.hypot(cand.x - pt.x, cand.y - pt.y);
    if (d < bestDist) {
      bestDist = d;
      best = cand;
    }
  }
  return best;
}

// ---------- Spaced-line counts ----------
function spacedCountActive() {
  return takeoffTool === 'count' && spacedCountOn;
}

// Where the counts land along a path (a straight line, a traced curve, or a
// continuous run of both). The number of spaces is rounded to the nearest whole
// one, so a 30' bank drawn an inch short still gets 30. Default: one in the
// middle of each space. Both ends: one on each division. Spacing is measured
// along the path, so it carries round corners. `total` is the true number;
// `points` stops at the cap.
function spacedCountPoints(path) {
  const segments = [];
  let length = 0;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1];
    const b = path[i];
    const size = Math.hypot(b.x - a.x, b.y - a.y);
    if (!size) continue;
    segments.push({ a, b, start: length, size });
    length += size;
  }
  if (!segments.length) return { total: 0, points: [] };
  const step = spacedCountFeet / pixelsToFeet(1, effectiveScaleFeetPerInch(path));
  const spaces = step > 0 ? Math.round(length / step) : 0;
  if (!spaces) return { total: 0, points: [] };
  let total = spacedCountBothEnds ? spaces + 1 : spaces;
  // A run that closes on itself would put two counts on the same spot.
  const first = path[0];
  const last = path[path.length - 1];
  if (spacedCountBothEnds && spaces > 1 && Math.hypot(last.x - first.x, last.y - first.y) < step / 2) total -= 1;
  const offset = spacedCountBothEnds ? 0 : 0.5;
  let s = 0;
  const points = Array.from({ length: Math.min(total, SPACED_COUNT_MAX) }, (_, i) => {
    const d = (i + offset) * step;
    while (s < segments.length - 1 && d > segments[s].start + segments[s].size) s++;
    const { a, b, start, size } = segments[s];
    const t = (d - start) / size; // past 1 only on the last segment, when rounding up
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
  });
  return { total, points };
}

// The path is done: save every count as one undo step. One too short to hold a
// count (a double-click, a shaky tap) leaves the draft as it was.
async function finishSpacedCount(path) {
  const { total, points } = spacedCountPoints(path);
  if (!total) return;
  if (total > SPACED_COUNT_MAX) {
    showToast(`That run would place ${total} counts (limit ${SPACED_COUNT_MAX}). Check the spacing.`, 'error');
    return;
  }
  const itemIds = [activeTakeoffItemId, ...multiSelectExtraItemIds];
  clearTakeoffDraft();
  lastPlacedInstanceId = null;
  try {
    await inUndoStep(null, (step) =>
      allSaved(
        itemIds.flatMap((itemId) =>
          points.map((p) =>
            postTakeoffInstance(step, { item_id: itemId, geometry: { points: [p] }, quantity: 1, perimeter: null })
          )
        )
      )
    );
    showToast(`Placed ${total} count${total === 1 ? '' : 's'}${itemIds.length > 1 ? ` on ${itemIds.length} items` : ''}.`, 'success');
  } catch (err) {
    showToast(`Failed to save take-off: ${err.message}`, 'error');
  }
  // Reload even after a failure - some of the run may have saved.
  await Promise.all([loadSheetTakeoffInstances(), loadTakeoffItems()]);
  renderTakeoffPane();
}

function redrawSpacedCount(g, livePt) {
  const qtyEl = document.getElementById('takeoff-item-actions-live-qty');
  const start = takeoffPoints[0];
  let path = takeoffPoints;
  if (start && livePt) {
    const from = takeoffPoints[takeoffPoints.length - 1];
    path = [...takeoffPoints, ...(arcThroughPoint ? arcPointsThrough(from, arcThroughPoint, livePt) : [livePt])];
  }
  const run = path.length > 1 ? spacedCountPoints(path) : null;
  if (qtyEl) qtyEl.textContent = run ? `${run.total} EA` : '';
  updateUndoButtons();
  if (!start) return;

  const scale = zoomPan ? zoomPan.state.scale : 1;
  const item = getActiveTakeoffItem();
  const color = item ? item.color : '#f59e0b';
  if (path.length > 1) {
    const line = measureSvgNs('polyline');
    line.setAttribute('points', path.map((p) => `${p.x},${p.y}`).join(' '));
    line.setAttribute('fill', 'none');
    line.setAttribute('stroke', color);
    line.setAttribute('stroke-width', takeoffStrokePx(false) / scale);
    line.setAttribute('stroke-dasharray', `${(takeoffStrokePx(false) + 2) / scale} ${(takeoffStrokePx(false) * 0.6 + 1) / scale}`);
    g.appendChild(line);
  }
  const dot = measureSvgNs('circle');
  dot.setAttribute('cx', start.x);
  dot.setAttribute('cy', start.y);
  dot.setAttribute('r', 4 / scale);
  dot.setAttribute('fill', color);
  g.appendChild(dot);
  for (const p of run ? run.points : []) {
    const marker = drawTakeoffShapeMarker(p, (item && item.shape) || 'square', color, scale);
    marker.setAttribute('fill-opacity', '0.6');
    g.appendChild(marker);
  }
}

function spacedCountStorageKey() {
  return `takeoffSpacing:${activeTakeoffItemId}`;
}

// Turning it on brings back the spacing last used for this item.
function setSpacedCount(on) {
  spacedCountOn = on;
  if (on) {
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(spacedCountStorageKey()) || 'null');
    } catch (err) {
      // unreadable - start blank
    }
    const input = document.getElementById('takeoff-spacing-input');
    input.value = saved ? saved.text : '';
    readSpacingInput();
    spacedCountBothEnds = !!(saved && saved.bothEnds);
    spacedCountContinuous = false;
  }
  clearTakeoffDraft();
  updateTakeoffToolbar();
  if (on && !spacedCountFeet) document.getElementById('takeoff-spacing-input').focus();
}

function readSpacingInput() {
  const feet = parseFeetInches(document.getElementById('takeoff-spacing-input').value);
  spacedCountFeet = feet > 0 ? feet : null;
}

function saveSpacedCount() {
  if (!spacedCountFeet) return;
  const text = document.getElementById('takeoff-spacing-input').value.trim();
  localStorage.setItem(spacedCountStorageKey(), JSON.stringify({ text, bothEnds: spacedCountBothEnds }));
}

function setupSpacedCountControls() {
  const onBox = document.getElementById('takeoff-spaced-checkbox');
  onBox.addEventListener('change', () => {
    onBox.blur(); // a focused input would swallow Backspace
    setSpacedCount(onBox.checked);
  });
  const input = document.getElementById('takeoff-spacing-input');
  input.addEventListener('input', readSpacingInput);
  input.addEventListener('change', () => {
    // A bare number means feet everywhere in the app - show the mark so a
    // "12" meant as inches is obvious.
    if (/^\d+(\.\d+)?$/.test(input.value.trim())) input.value = `${input.value.trim()}'`;
    saveSpacedCount();
  });
  input.addEventListener('keydown', (e) => {
    e.stopPropagation(); // typing here isn't a drawing shortcut
    if (e.key === 'Enter' || e.key === 'Escape') input.blur();
  });
  const continuousBox = document.getElementById('takeoff-spaced-continuous-checkbox');
  continuousBox.addEventListener('change', () => {
    continuousBox.blur();
    spacedCountContinuous = continuousBox.checked;
    clearTakeoffDraft();
    updateTakeoffToolbar();
  });
  const endsBox = document.getElementById('takeoff-spaced-ends-checkbox');
  endsBox.addEventListener('change', () => {
    endsBox.blur();
    spacedCountBothEnds = endsBox.checked;
    saveSpacedCount();
    updateTakeoffToolbar();
  });
}

function redrawTakeoff(livePt) {
  const g = ensureTakeoffDraftLayer();
  g.innerHTML = '';
  if (spacedCountActive()) {
    redrawSpacedCount(g, livePt);
    return;
  }

  // Box mode: after the first corner is placed, preview the rectangle the
  // second click would generate instead of a straight diagonal line.
  const isBoxPreview =
    takeoffPlacementMode === 'box' &&
    takeoffTool === 'area' &&
    !continuingInstanceId &&
    takeoffPoints.length === 1 &&
    livePt;

  // Arc mode, second click placed (the through-point): live-preview the
  // actual curve from the last committed point, through that fixed point,
  // to wherever the cursor currently is - tessellated the same way the
  // committed arc will be, so what you see is what you get.
  const isArcPreview = arcThroughPoint && livePt;

  let linePts;
  // Only the real clicked points (plus the pending through-point) get a
  // handle dot - the dozens of tessellated points along a live arc preview
  // would otherwise repaint as a dot cloud on every mousemove frame.
  let handlePts = takeoffPoints;

  if (isArcPreview) {
    const start = takeoffPoints[takeoffPoints.length - 1];
    linePts = [...takeoffPoints, ...arcPointsThrough(start, arcThroughPoint, livePt)];
    handlePts = [...takeoffPoints, arcThroughPoint];
  } else if (isBoxPreview) {
    linePts = boxCorners(takeoffPoints[0], livePt);
  } else {
    linePts = livePt ? [...takeoffPoints, livePt] : takeoffPoints;
  }

  updateLiveTakeoffQuantity(linePts);
  updateLiveTakeoffItemTotals(linePts);
  // Everything in linePts past the last placed point - two points for a
  // straight run, the whole tessellated curve while previewing an arc.
  // In Box mode linePts are the four corners, so measure corner to cursor.
  let segmentPts = null;
  if (livePt && takeoffPoints.length) {
    segmentPts = isBoxPreview ? [takeoffPoints[0], livePt] : linePts.slice(takeoffPoints.length - 1);
  }
  updateLiveSegmentLength(segmentPts, linePts);
  updateUndoButtons();
  if (linePts.length === 0) return;

  const scale = zoomPan ? zoomPan.state.scale : 1;
  const activeItem = getActiveTakeoffItem();
  const color = activeItem ? activeItem.color : '#f59e0b'; // no item yet (first placement) - neutral until named

  // PlanSwift-style live fill: an area draft (point-by-point or the box
  // shortcut) is shown filled exactly as if it were closed right now at the
  // live cursor point, not just an outlined path - matching the always-
  // visible running quantity above. Holes already cut into the instance
  // being extended (see "Continue Item") stay punched through the live fill
  // too, via the same even-odd path used for committed geometry.
  const isAreaFill = takeoffTool === 'area' && linePts.length >= 2;
  let poly;
  if (isAreaFill) {
    const target = continuingInstanceId && sheetTakeoffInstances.find((i) => i.id === continuingInstanceId);
    const holes = target && target.geometry.holes;
    if (holes && holes.length) {
      poly = measureSvgNs('path');
      poly.setAttribute('d', areaPathD(linePts, holes));
      poly.setAttribute('fill-rule', 'evenodd');
    } else {
      poly = measureSvgNs('polygon');
      poly.setAttribute('points', linePts.map((p) => `${p.x},${p.y}`).join(' '));
    }
    poly.setAttribute('fill', color);
    poly.setAttribute('fill-opacity', takeoffFillOpacity(activeItem && activeItem.fill_opacity));
  } else {
    poly = measureSvgNs('polyline');
    poly.setAttribute('points', linePts.map((p) => `${p.x},${p.y}`).join(' '));
    poly.setAttribute('fill', 'none');
  }
  poly.setAttribute('stroke', color);
  poly.setAttribute('stroke-width', takeoffStrokePx(takeoffTool === 'area') / scale);
  poly.setAttribute('stroke-dasharray', `${(takeoffStrokePx(false) + 2) / scale} ${(takeoffStrokePx(false) * 0.6 + 1) / scale}`);
  g.appendChild(poly);

  for (const p of handlePts) {
    const c = measureSvgNs('circle');
    c.setAttribute('cx', p.x);
    c.setAttribute('cy', p.y);
    c.setAttribute('r', 4 / scale);
    c.setAttribute('fill', color);
    g.appendChild(c);
  }
}

// Renders this sheet's already-saved instances, colored per their own item -
// purely visual (pointer-events:none via CSS), no click-to-select/delete on
// the canvas itself. Deleting a segment happens only through the pane list,
// the same way clicking placed measure geometry was never made interactive
// either (avoids reintroducing the click-swallowing problem the measure
// tool's capture-phase listener already has to work around for markups).
// Marker size is constant on-screen (divided by zoom scale), matching the
// point-handle convention already used by redrawTakeoff/redrawMeasure.
function drawTakeoffShapeMarker(point, shape, color, scale) {
  const size = 8 / scale;
  let el;
  if (shape === 'circle') {
    el = measureSvgNs('circle');
    el.setAttribute('cx', point.x);
    el.setAttribute('cy', point.y);
    el.setAttribute('r', size);
  } else if (shape === 'triangle') {
    el = measureSvgNs('polygon');
    el.setAttribute(
      'points',
      `${point.x},${point.y - size} ${point.x + size},${point.y + size} ${point.x - size},${point.y + size}`
    );
  } else if (shape === 'diamond') {
    el = measureSvgNs('polygon');
    el.setAttribute(
      'points',
      `${point.x},${point.y - size} ${point.x + size},${point.y} ${point.x},${point.y + size} ${point.x - size},${point.y}`
    );
  } else {
    el = measureSvgNs('rect');
    el.setAttribute('x', point.x - size);
    el.setAttribute('y', point.y - size);
    el.setAttribute('width', size * 2);
    el.setAttribute('height', size * 2);
  }
  el.setAttribute('fill', color);
  return el;
}

// iPad has no right mouse button, so touch-and-hold on a placed take-off is
// the equivalent gesture for opening its context menu (Subtract Area, etc).
// Cancels if the finger moves too far (that's a drag/pan, not a long-press)
// or lifts before the hold completes. Sets takeoffLongPressSuppressClick
// briefly so the 'click' handler that normally enters edit mode doesn't also
// fire right after the menu opens.
let takeoffLongPressSuppressClick = false;
function addLongPressContextMenu(el, onLongPress) {
  const LONG_PRESS_MS = 500;
  const MOVE_TOLERANCE = 10;
  let timer = null;
  let startPt = null;
  let firedForThisTouch = false;

  function cancel() {
    if (timer) clearTimeout(timer);
    timer = null;
    startPt = null;
  }

  el.addEventListener(
    'touchstart',
    (e) => {
      if (e.touches.length !== 1) {
        cancel();
        return;
      }
      firedForThisTouch = false;
      const t = e.touches[0];
      startPt = { x: t.clientX, y: t.clientY };
      timer = setTimeout(() => {
        timer = null;
        firedForThisTouch = true;
        takeoffLongPressSuppressClick = true;
        onLongPress(startPt.x, startPt.y);
      }, LONG_PRESS_MS);
    },
    { passive: true }
  );
  el.addEventListener(
    'touchmove',
    (e) => {
      if (!timer || !startPt) return;
      const t = e.touches[0];
      if (Math.hypot(t.clientX - startPt.x, t.clientY - startPt.y) > MOVE_TOLERANCE) cancel();
    },
    { passive: true }
  );
  el.addEventListener('touchend', () => {
    cancel();
    if (firedForThisTouch) setTimeout(() => (takeoffLongPressSuppressClick = false), 300);
  });
  el.addEventListener('touchcancel', cancel);
}

// Committed geometry is only clickable (to enter edit mode) while no
// placement tool is armed - #takeoff-instances-layer's pointer-events are
// toggled via the .edit-enabled class so an armed tool's placement clicks
// still pass straight through to the canvas underneath, unchanged.
function renderTakeoffInstances() {
  // The layer gets wiped and rebuilt below, so any element the tooltip is
  // currently anchored to may no longer exist afterward (e.g. its instance
  // was just deleted) - mouseleave never fires for a removed element, which
  // is what let the tooltip get stuck. Rebuilding always invalidates
  // whatever was hovered, so just hide it unconditionally.
  hideTakeoffTooltip();
  const layer = ensureTakeoffInstancesLayer();
  layer.innerHTML = '';
  layer.classList.toggle('edit-enabled', !takeoffTool);
  const scale = zoomPan ? zoomPan.state.scale : 1;
  // Drop selected pieces that were deleted, moved to another item, or are no
  // longer in the item being edited.
  for (const id of [...extraSelectedInstanceIds]) {
    const inst = sheetTakeoffInstances.find((i) => i.id === id);
    if (!editingInstance || !inst || inst.item_id !== editingInstance.item_id || inst.id === editingInstance.id) {
      extraSelectedInstanceIds.delete(id);
    }
  }
  for (const inst of sheetTakeoffInstances) {
    if (editingInstance && inst.id === editingInstance.id) continue; // drawn by the edit overlay instead
    if (hiddenTakeoffItemIds.has(inst.item_id)) continue; // per-sheet visual hide, not a delete
    const pts = inst.geometry && inst.geometry.points;
    if (!pts || pts.length === 0) continue;

    let el;
    if (inst.item_type === 'count') {
      el = drawTakeoffShapeMarker(pts[0], inst.item_shape, inst.item_color, scale);
    } else if (inst.item_type === 'area') {
      const holes = inst.geometry.holes;
      if (holes && holes.length) {
        el = measureSvgNs('path');
        el.setAttribute('d', areaPathD(pts, holes));
        el.setAttribute('fill-rule', 'evenodd');
      } else {
        el = measureSvgNs('polygon');
        el.setAttribute('points', pts.map((p) => `${p.x},${p.y}`).join(' '));
      }
      el.setAttribute('stroke', inst.item_color);
      el.setAttribute('stroke-width', takeoffStrokePx(true) / scale);
      el.setAttribute('fill', inst.item_color);
      el.setAttribute('fill-opacity', takeoffFillOpacity(inst.item_fill_opacity));
    } else {
      el = measureSvgNs('polyline');
      el.setAttribute('points', pts.map((p) => `${p.x},${p.y}`).join(' '));
      el.setAttribute('stroke', inst.item_color);
      el.setAttribute('stroke-width', takeoffStrokePx(false) / scale);
      el.setAttribute('fill', 'none');
      el.setAttribute('stroke-linecap', 'round');
      el.setAttribute('stroke-linejoin', 'round');
    }
    el.style.cursor = 'pointer';
    el.addEventListener('click', (e) => {
      // .edit-enabled only tracks takeoffTool (updated at arm/disarm time,
      // see renderTakeoffPane), not markup tool state, which can change
      // independently mid-session - check fresh here so an active markup
      // draw tool still wins over entering take-off edit mode.
      if (markupsController && markupsController.isToolActive()) return;
      if (takeoffLongPressSuppressClick) return; // long-press just opened the menu - don't also enter edit mode
      if (takeoffDragMoved) return; // that was a pan, not a click
      e.stopPropagation();
      // Ctrl/Cmd+click adds or removes another piece of the item already being
      // edited; anything else (different item, no edit yet) starts fresh.
      if ((e.ctrlKey || e.metaKey) && editingInstance && editingInstance.item_id === inst.item_id) {
        if (extraSelectedInstanceIds.has(inst.id)) extraSelectedInstanceIds.delete(inst.id);
        else extraSelectedInstanceIds.add(inst.id);
        renderTakeoffInstances();
        updateSelectedPiecesReadout();
        return;
      }
      enterTakeoffEditMode(inst);
    });
    el.addEventListener('contextmenu', (e) => {
      if (markupsController && markupsController.isToolActive()) return;
      e.preventDefault();
      e.stopPropagation();
      if (takeoffDragMoved) return; // right-drag pan, not a right-click
      hideTakeoffTooltip();
      showTakeoffContextMenu(e.clientX, e.clientY, inst);
    });
    addLongPressContextMenu(el, (x, y) => {
      if (markupsController && markupsController.isToolActive()) return;
      hideTakeoffTooltip();
      showTakeoffContextMenu(x, y, inst);
    });
    el.addEventListener('mouseenter', (e) => {
      if (markupsController && markupsController.isToolActive()) return;
      scheduleTakeoffTooltip(inst, e);
    });
    el.addEventListener('mousemove', positionTakeoffTooltip);
    el.addEventListener('mouseleave', hideTakeoffTooltip);
    layer.appendChild(el);
    if (extraSelectedInstanceIds.has(inst.id)) {
      // Same green selected-point handles edit mode uses, but display-only.
      const rings = [pts, ...(inst.geometry.holes || [])];
      for (const ring of rings) {
        for (const p of ring) {
          const c = measureSvgNs('circle');
          c.setAttribute('cx', p.x);
          c.setAttribute('cy', p.y);
          c.setAttribute('r', 7 / scale);
          c.setAttribute('fill', '#16a34a');
          c.setAttribute('stroke', '#16a34a');
          c.setAttribute('stroke-width', 2 / scale);
          c.style.pointerEvents = 'none';
          layer.appendChild(c);
        }
      }
    }
  }
  renderTakeoffLegend();
}

// Combined quantity of the piece being edited plus any Ctrl+clicked extras,
// shown in the bottom bar's quantity slot next to the item name.
function updateSelectedPiecesReadout() {
  const el = document.getElementById('takeoff-item-actions-live-qty');
  if (!el || activeTakeoffItemId) return; // armed placement owns this slot (see updateLiveTakeoffQuantity)
  const item = editingInstance && takeoffItems.find((i) => i.id === editingInstance.item_id);
  if (!item) return;
  let total = editingInstance.quantity;
  for (const id of extraSelectedInstanceIds) {
    const inst = sheetTakeoffInstances.find((i) => i.id === id);
    if (inst) total += inst.quantity;
  }
  const n = extraSelectedInstanceIds.size + 1;
  el.textContent = `${n > 1 ? `${n} pieces: ` : ''}${formatTakeoffQuantity(item, total)}`;
}

// ---------- Take-off legend overlay (Reference pane's toggle button) ----------
// A foreignObject inside #markup-svg (not a separate positioned <div>) so it
// shares the exact same coordinate space as every take-off/markup shape
// already drawn there with zero extra transform math - it pans/zooms with
// the drawing for free. Built once and left in place; only its position/
// size/content get updated on re-render (see renderTakeoffLegend).
function ensureTakeoffLegendLayer() {
  const svg = document.getElementById('markup-svg');
  let fo = svg.querySelector('#takeoff-legend-fo');
  if (!fo) {
    fo = measureSvgNs('foreignObject');
    fo.id = 'takeoff-legend-fo';
    fo.innerHTML = `
      <div xmlns="http://www.w3.org/1999/xhtml" class="takeoff-legend-box">
        <div class="takeoff-legend-handle">Legend</div>
        <div class="takeoff-legend-items"></div>
        <div class="takeoff-legend-resize" title="Drag to resize"></div>
      </div>`;
    svg.appendChild(fo);
    wireTakeoffLegendDrag(fo);
  }
  return fo;
}

// Drag the handle to move, drag the corner grip to resize - both convert the
// screen-pixel mouse delta into #markup-svg's own viewBox units via
// getMeasureSvgPoint (same helper the measure/markup tools use), so the box
// tracks the cursor 1:1 regardless of current zoom. Committed back to
// takeoffLegendRect as a 0-1 fraction of the canvas only once, on
// mouseup/touchend - not on every move - so a render mid-drag (e.g. another
// user's change arriving) can't fight the in-progress gesture.
function wireTakeoffLegendDrag(fo) {
  const MIN_W = 140;
  const MIN_H = 70;
  function startDrag(e, onMove) {
    e.preventDefault();
    e.stopPropagation();
    const start = getMeasureSvgPoint(e);
    const startX = parseFloat(fo.getAttribute('x')) || 0;
    const startY = parseFloat(fo.getAttribute('y')) || 0;
    const startW = parseFloat(fo.getAttribute('width')) || MIN_W;
    const startH = parseFloat(fo.getAttribute('height')) || MIN_H;
    function move(ev) {
      const cur = getMeasureSvgPoint(ev);
      onMove(cur.x - start.x, cur.y - start.y, { startX, startY, startW, startH });
    }
    function stop() {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', stop);
      window.removeEventListener('touchmove', move);
      window.removeEventListener('touchend', stop);
      const canvas = document.getElementById('pdf-canvas');
      takeoffLegendRect = {
        x: (parseFloat(fo.getAttribute('x')) || 0) / canvas.width,
        y: (parseFloat(fo.getAttribute('y')) || 0) / canvas.height,
        w: (parseFloat(fo.getAttribute('width')) || MIN_W) / canvas.width,
        h: (parseFloat(fo.getAttribute('height')) || MIN_H) / canvas.height,
      };
      saveTakeoffLegendPrefs();
    }
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', stop);
    window.addEventListener('touchmove', move, { passive: false });
    window.addEventListener('touchend', stop);
  }

  fo.querySelector('.takeoff-legend-handle').addEventListener('mousedown', (e) =>
    startDrag(e, (dx, dy, s) => {
      fo.setAttribute('x', s.startX + dx);
      fo.setAttribute('y', s.startY + dy);
    })
  );
  fo.querySelector('.takeoff-legend-handle').addEventListener(
    'touchstart',
    (e) =>
      startDrag(e, (dx, dy, s) => {
        fo.setAttribute('x', s.startX + dx);
        fo.setAttribute('y', s.startY + dy);
      }),
    { passive: false }
  );
  fo.querySelector('.takeoff-legend-resize').addEventListener('mousedown', (e) =>
    startDrag(e, (dx, dy, s) => {
      fo.setAttribute('width', Math.max(MIN_W, s.startW + dx));
      fo.setAttribute('height', Math.max(MIN_H, s.startH + dy));
    })
  );
  fo.querySelector('.takeoff-legend-resize').addEventListener(
    'touchstart',
    (e) =>
      startDrag(e, (dx, dy, s) => {
        fo.setAttribute('width', Math.max(MIN_W, s.startW + dx));
        fo.setAttribute('height', Math.max(MIN_H, s.startH + dy));
      }),
    { passive: false }
  );
}

// Lists each distinct item with at least one non-hidden instance on this
// sheet - same "visible on this sheet" rule the hide toggle already
// enforces on the shapes themselves (see renderTakeoffInstances' skip
// above), so hiding an item drops it from the legend too, matching what a
// viewer looking at the drawing would actually expect a legend to reflect.
// quantity is this sheet's total for the item (same sum renderTakeoffPane's
// rows show), formatted through the item's own output formula if it has one
// - same formatTakeoffQuantity call every other quantity display uses.
function visibleTakeoffLegendItems() {
  const grouped = groupTakeoffInstancesByItem();
  const items = [];
  for (const [itemId, instances] of grouped) {
    if (hiddenTakeoffItemIds.has(itemId)) continue;
    const first = instances[0];
    const sheetTotal = instances.reduce((sum, i) => sum + i.quantity, 0);
    items.push({
      id: itemId,
      name: first.item_name,
      color: first.item_color,
      quantity: formatTakeoffQuantity(takeoffItemLikeFromInstance(first), sheetTotal),
    });
  }
  items.sort((a, b) => a.name.localeCompare(b.name));
  return items;
}

function renderTakeoffLegend() {
  const svg = document.getElementById('markup-svg');
  if (!takeoffLegendEnabled) {
    svg.querySelector('#takeoff-legend-fo')?.remove();
    return;
  }
  const fo = ensureTakeoffLegendLayer();
  const canvas = document.getElementById('pdf-canvas');
  fo.setAttribute('x', takeoffLegendRect.x * canvas.width);
  fo.setAttribute('y', takeoffLegendRect.y * canvas.height);
  fo.setAttribute('width', takeoffLegendRect.w * canvas.width);
  fo.setAttribute('height', takeoffLegendRect.h * canvas.height);

  const items = visibleTakeoffLegendItems();
  // Font size itself isn't set here - it's a CSS container-query value (see
  // style.css's .takeoff-legend-item) driven by this box's own rendered
  // width, so widening/narrowing it via the resize handle grows/shrinks the
  // text automatically with zero re-render needed.
  fo.querySelector('.takeoff-legend-items').innerHTML = items.length
    ? items
        .map(
          (i) =>
            `<div class="takeoff-legend-item">
              <span class="takeoff-legend-swatch" style="background:${i.color};"></span>
              <span class="takeoff-legend-name">${escapeHtml(i.name)}</span>
              <span class="takeoff-legend-qty">${escapeHtml(i.quantity)}</span>
            </div>`
        )
        .join('')
    : '<div class="takeoff-legend-item muted">No visible take-offs on this sheet</div>';
}

function toggleTakeoffLegend() {
  takeoffLegendEnabled = !takeoffLegendEnabled;
  saveTakeoffLegendPrefs();
  document.getElementById('takeoff-legend-toggle-btn').classList.toggle('active', takeoffLegendEnabled);
  renderTakeoffLegend();
}

// ---------- Hover tooltip on placed take-off geometry ----------
function ensureTakeoffTooltip() {
  let el = document.getElementById('takeoff-tooltip');
  if (!el) {
    el = document.createElement('div');
    el.id = 'takeoff-tooltip';
    el.style.display = 'none';
    document.body.appendChild(el);
  }
  return el;
}

// inst is a flat joined row (item_name/item_color/item_type/item_formula/
// item_properties/item_output_label) rather than a real item object -
// formatTakeoffQuantity only reads {type, formula, properties,
// output_label}, so a minimal stand-in works without a lookup.
function takeoffItemLikeFromInstance(inst) {
  return {
    type: inst.item_type,
    formula: inst.item_formula,
    properties: inst.item_properties,
    output_label: inst.item_output_label,
  };
}

// Saved quantities for one item: on this sheet (and how many pieces make it
// up) and across the whole project.
function takeoffItemTotals(itemId) {
  let sheet = 0;
  let sheetPerimeter = 0;
  let pieces = 0;
  for (const i of sheetTakeoffInstances) {
    if (i.item_id !== itemId) continue;
    sheet += i.quantity;
    if (Number.isFinite(i.perimeter)) sheetPerimeter += i.perimeter;
    pieces++;
  }
  const item = takeoffItems.find((i) => i.id === itemId);
  return {
    sheet,
    sheetPerimeter,
    pieces,
    project: item ? item.total_quantity : null,
    projectPerimeter: item && Number.isFinite(item.total_perimeter) ? item.total_perimeter : null,
    item,
  };
}

// Right side of the bottom bar: "Sheet 120 SF | Project 840 SF" for the
// item shown in it.
function updateTakeoffTotalsReadout() {
  const el = document.getElementById('takeoff-totals-readout');
  if (!el) return;
  const itemId = currentBarItemId();
  const totals = itemId && takeoffItemTotals(itemId);
  if (!totals || !totals.item) {
    el.style.display = 'none';
    return;
  }
  const part = (label, value) => `<span>${label} <b>${escapeHtml(formatTakeoffQuantity(totals.item, value))}</b></span>`;
  el.innerHTML = part('Sheet', totals.sheet) + (totals.project != null ? part('Project', totals.project) : '');
  el.title = 'Saved totals for this item, on this sheet and across the whole project';
  el.style.display = '';
}

function showTakeoffTooltip(inst, e) {
  const tooltip = ensureTakeoffTooltip();
  const itemLike = takeoffItemLikeFromInstance(inst);
  const isArea = inst.item_type === 'area';
  const totals = takeoffItemTotals(inst.item_id);
  const alt = alternatesController ? alternatesController.tooltipBreakdown(inst, sheetTakeoffInstances) : null;
  const ft = (n) => `${n.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} ft`;
  // Base / per-alternate split under a scope's quantity - only when something
  // in that scope actually sits in an alternate.
  const altLines = (lines) =>
    lines
      ? `<div class="tt-alts">${lines
          .map(
            (l) =>
              `<div class="tt-alt"><span class="tt-alt-dot" style="background:${escapeHtml(l.color)}"></span><span class="tt-alt-name">${escapeHtml(l.label)}</span><b>${escapeHtml(formatTakeoffQuantity(itemLike, l.q))}</b></div>`
          )
          .join('')}</div>`
      : '';
  // One labelled row per scope: This piece / This sheet / Whole project.
  // Area items also show their perimeter under the quantity.
  const section = (label, note, qty, perim, lines) => `
    <div class="tt-section">
      <div class="tt-label">${label}${note ? ` <span class="tt-note">${note}</span>` : ''}</div>
      <div class="tt-qty">${escapeHtml(formatTakeoffQuantity(itemLike, qty))}</div>
      ${isArea && Number.isFinite(perim) ? `<div class="tt-perim">Perimeter ${ft(perim)}</div>` : ''}
      ${altLines(lines)}
    </div>`;
  let html = `<div class="tt-title"><span class="tt-swatch" style="background:${escapeHtml(inst.item_color || '#888')}"></span>${escapeHtml(inst.item_name)}</div>`;
  html += section('This piece', '', inst.quantity, inst.perimeter, alt && alt.piece);
  if (totals) {
    html += section('This sheet', `${totals.pieces} piece${totals.pieces === 1 ? '' : 's'}`, totals.sheet, totals.sheetPerimeter, alt && alt.sheet);
    if (totals.project != null) html += section('Whole project', '', totals.project, totals.projectPerimeter, alt && alt.project);
  }
  tooltip.innerHTML = html;
  tooltip.style.display = 'block';
  positionTakeoffTooltip(e);
}

// The tooltip is big, so it only appears once the pointer has rested on a
// shape for a moment - sweeping across a busy drawing doesn't flash one per
// shape. (Mouse-move keeps tracking the pointer while it waits.)
const TAKEOFF_TOOLTIP_DELAY_MS = 350;
let takeoffTooltipTimer = null;
let takeoffTooltipLastEvent = null;
function scheduleTakeoffTooltip(inst, e) {
  clearTimeout(takeoffTooltipTimer);
  takeoffTooltipLastEvent = e;
  takeoffTooltipTimer = setTimeout(() => {
    takeoffTooltipTimer = null;
    showTakeoffTooltip(inst, takeoffTooltipLastEvent);
  }, TAKEOFF_TOOLTIP_DELAY_MS);
}

function positionTakeoffTooltip(e) {
  if (takeoffTooltipTimer) takeoffTooltipLastEvent = e;
  const tooltip = document.getElementById('takeoff-tooltip');
  if (!tooltip || tooltip.style.display === 'none') return;
  tooltip.style.left = `${e.clientX + 14}px`;
  tooltip.style.top = `${e.clientY + 14}px`;
}

function hideTakeoffTooltip() {
  clearTimeout(takeoffTooltipTimer);
  takeoffTooltipTimer = null;
  const tooltip = document.getElementById('takeoff-tooltip');
  if (tooltip) tooltip.style.display = 'none';
}

// ---------- Right-click context menu on a placed take-off ----------
function hideTakeoffContextMenu() {
  document.getElementById('takeoff-context-menu')?.remove();
  // The item/assembly-list context menus (unlike the canvas one just below,
  // which only ever opens in the main window) can be opened from inside the
  // popped-out take-offs window - see showTakeoffItemContextMenu/
  // showAssemblyContextMenu - so it may need removing from there instead.
  if (takeoffPopoutWin && !takeoffPopoutWin.closed) takeoffPopoutWin.document.getElementById('takeoff-context-menu')?.remove();
}

// Shared by the right-click menu's "Go to Item in Take-offs" and the bottom
// bar's #takeoff-goto-btn.
function goToTakeoffItemInTakeoffs(itemId) {
  window.location.href = `/takeoffs.html?projectId=${projectId}&itemId=${itemId}`;
}

// withCopy adds the two "copy selection" actions - used when right-clicking
// with points selected in edit mode, so the menu is the full 7 items.
// Selects every visible placed shape of an item on this sheet: one becomes the
// edited piece and the rest join the Ctrl+click multi-selection, so Change
// Item etc. act on all of them.
function selectAllTakeoffInstancesOfItem(itemId) {
  const all = sheetTakeoffInstances.filter(
    (i) => i.item_id === itemId && !hiddenTakeoffItemIds.has(i.item_id) && i.geometry && i.geometry.points && i.geometry.points.length
  );
  if (all.length === 0) {
    showToast('No shapes of that item on this drawing.', 'error');
    return;
  }
  const primary = (editingInstance && all.find((i) => i.id === editingInstance.id)) || all[0];
  if (!editingInstance || editingInstance.id !== primary.id) enterTakeoffEditMode(primary);
  extraSelectedInstanceIds.clear();
  for (const i of all) if (i.id !== primary.id) extraSelectedInstanceIds.add(i.id);
  renderTakeoffInstances();
  updateSelectedPiecesReadout();
}

function showTakeoffContextMenu(x, y, instance, withCopy = false) {
  hideTakeoffContextMenu();
  // The other pieces of a multi-selection are plain shapes, not the edit
  // overlay, but right-clicking one should offer the same copy actions.
  if (extraSelectedInstanceIds.has(instance.id)) withCopy = true;
  const menu = document.createElement('div');
  menu.id = 'takeoff-context-menu';
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  const actions = [{ action: 'activate', label: 'Activate Item' }];
  if (instance.item_type !== 'count') actions.push({ action: 'continue', label: 'Continue Item' });
  if (instance.item_type === 'area') actions.push({ action: 'subtract', label: 'Subtract Area' });
  actions.push({ action: 'change', label: 'Change Item' });
  if (alternatesController) actions.push({ action: 'alternates', label: 'Count in Alternate...' });
  actions.push({ action: 'select-all', label: 'Select all of this item' });
  actions.push({ action: 'goto', label: 'Go to Item in Take-offs' });
  if (withCopy) {
    actions.push({ action: 'copy-new', label: 'Copy selection to new item' });
    actions.push({ action: 'copy-existing', label: 'Copy selection to existing item...' });
  }
  menu.innerHTML = actions.map((a) => `<button type="button" data-action="${a.action}">${a.label}</button>`).join('');
  document.body.appendChild(menu);

  menu.querySelector('[data-action="select-all"]').addEventListener('click', () => {
    hideTakeoffContextMenu();
    selectAllTakeoffInstancesOfItem(instance.item_id);
  });
  menu.querySelector('[data-action="copy-new"]')?.addEventListener('click', () => {
    hideTakeoffContextMenu();
    openCopySelectionModal();
  });
  menu.querySelector('[data-action="copy-existing"]')?.addEventListener('click', () => {
    hideTakeoffContextMenu();
    openCopySelectionToExistingModal();
  });

  menu.querySelector('[data-action="activate"]').addEventListener('click', () => {
    hideTakeoffContextMenu();
    const item = takeoffItems.find((i) => i.id === instance.item_id);
    if (item) requestActivateItem(item);
  });
  const continueBtn = menu.querySelector('[data-action="continue"]');
  if (continueBtn) {
    continueBtn.addEventListener('click', () => {
      hideTakeoffContextMenu();
      continueTakeoffInstance(instance);
    });
  }
  const subtractBtn = menu.querySelector('[data-action="subtract"]');
  if (subtractBtn) {
    subtractBtn.addEventListener('click', () => {
      hideTakeoffContextMenu();
      subtractFromTakeoffInstance(instance);
    });
  }
  menu.querySelector('[data-action="change"]').addEventListener('click', () => {
    hideTakeoffContextMenu();
    // If the right-clicked shape is part of the current multi-selection, move
    // the whole selection (edited piece + ctrl-clicked extras), not just it.
    const selectedIds = new Set(editingInstance ? [editingInstance.id, ...extraSelectedInstanceIds] : []);
    const targets = selectedIds.has(instance.id)
      ? sheetTakeoffInstances.filter((i) => selectedIds.has(i.id) && i.item_id === instance.item_id)
      : [instance];
    openChangeTakeoffItemModal(instance, targets.length ? targets : [instance]);
  });
  menu.querySelector('[data-action="alternates"]')?.addEventListener('click', () => {
    hideTakeoffContextMenu();
    const selectedIds = new Set(editingInstance ? [editingInstance.id, ...extraSelectedInstanceIds] : []);
    const targets = selectedIds.has(instance.id) ? sheetTakeoffInstances.filter((i) => selectedIds.has(i.id)) : [instance];
    alternatesController.openInstanceModal(targets.length ? targets : [instance]);
  });
  menu.querySelector('[data-action="goto"]').addEventListener('click', () => {
    hideTakeoffContextMenu();
    goToTakeoffItemInTakeoffs(instance.item_id);
  });

  // Dismiss on the next click anywhere, or Escape. Deferred by a tick so the
  // right-click that opened this menu doesn't immediately close it again.
  setTimeout(() => {
    document.addEventListener('click', hideTakeoffContextMenu, { once: true });
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape') hideTakeoffContextMenu();
      },
      { once: true }
    );
  }, 0);
}

// Link tool: the box was just dragged on the sheet; ask which drawing it opens.
// Manual links persist across versions (source_version_id stays null).
async function openManualLinkPicker(rect) {
  let sheets;
  try {
    ({ sheets } = await api('GET', `/api/projects/${projectId}/sheets`));
  } catch {
    showToast('Adding a link needs a connection.', 'error');
    return;
  }
  sheets = sheets.filter((s) => String(s.id) !== String(sheetId));
  openModal(`
    <h2>Link to drawing</h2>
    <input type="text" id="manual-link-search" placeholder="Search sheet number or title..." autocomplete="off">
    <div class="overlay-picker-list" id="manual-link-list" style="margin-top:10px;"></div>
    <div class="modal-actions"><button type="button" id="modal-cancel">Cancel</button></div>
  `);
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  const listEl = document.getElementById('manual-link-list');
  const searchEl = document.getElementById('manual-link-search');
  let saving = false;

  async function pick(target) {
    if (saving) return;
    saving = true;
    try {
      await api('POST', `/api/projects/${projectId}/sheets/${sheetId}/links`, {
        target_sheet_id: target.id,
        rect,
      });
      closeModal();
      showToast(`Linked to ${target.sheet_number}.`, 'success');
      loadSheetLinks(displayedVersionId);
    } catch (err) {
      saving = false;
      showToast(err.message || "Couldn't add the link.", 'error');
    }
  }

  function render(filter) {
    listEl.innerHTML = '';
    const f = (filter || '').toLowerCase();
    const matches = sheets
      .filter((s) => !f || `${s.sheet_number} ${s.current_title || ''}`.toLowerCase().includes(f))
      .sort((a, b) => naturalSheetCompare(a.sheet_number, b.sheet_number));
    if (!matches.length) {
      const empty = document.createElement('div');
      empty.className = 'overlay-picker-group-label';
      empty.textContent = 'No matching sheets';
      listEl.appendChild(empty);
    }
    for (const s of matches) {
      const item = document.createElement('div');
      item.className = 'overlay-picker-item';
      item.textContent = `${s.sheet_number} - ${s.current_title || ''}`;
      item.addEventListener('click', () => pick(s));
      listEl.appendChild(item);
    }
  }
  searchEl.addEventListener('input', () => render(searchEl.value));
  // Enter picks the only remaining match, so typing "A201" + Enter is enough.
  searchEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && listEl.querySelectorAll('.overlay-picker-item').length === 1) {
      listEl.querySelector('.overlay-picker-item').click();
    }
  });
  render('');
  searchEl.focus();
}

// Reuses #takeoff-context-menu's id/CSS and hideTakeoffContextMenu, same
// convention every other context menu in this file already follows.
function showSheetLinkContextMenu(x, y, link, anchorEl) {
  hideTakeoffContextMenu();
  const targetSheetId = link.target_sheet_id;
  const menu = document.createElement('div');
  menu.id = 'takeoff-context-menu';
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  const url = link.pin ? pinnedDetails.focusUrl(targetSheetId, link.pin.region) : sheetUrl(targetSheetId);
  const pinItems = !link.pin
    ? '<button type="button" data-action="pin">Pin detail...</button>'
    : `<button type="button" data-action="show">Show pinned detail</button>
       ${link.pin.check ? '<button type="button" data-action="confirm">Mark pin as checked</button>' : ''}
       <button type="button" data-action="copy">Copy pin...</button>
       <button type="button" data-action="pin">Re-pin detail...</button>
       <button type="button" data-action="unpin">Unpin detail</button>`;
  menu.innerHTML = `
    ${pinItems}
    <button type="button" data-action="go">${link.pin ? 'Go to detail' : `Go to ${escapeHtml(link.target_sheet_number || 'sheet')}`}</button>
    <button type="button" data-action="tab">Open in new tab</button>
    <button type="button" data-action="window">Open in new window</button>
    <button type="button" data-action="intab">Open as tab within drawing view</button>
    ${link.link_type === 'manual' && canManage
      ? '<button type="button" data-action="delete-link">Delete this link</button>'
      : ''}
  `;
  document.body.appendChild(menu);
  // The menu is taller with the pin items - keep it on screen.
  menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - menu.offsetWidth - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - menu.offsetHeight - 4))}px`;

  const onAction = (action, run) => {
    menu.querySelector(`[data-action="${action}"]`)?.addEventListener('click', (e) => {
      e.stopPropagation();
      hideTakeoffContextMenu();
      run();
    });
  };
  onAction('pin', () => pinnedDetails.openPicker(link));
  onAction('show', () => pinnedDetails.openPeek(link, anchorEl, { hover: false }));
  onAction('confirm', () => pinnedDetails.confirmPin(link));
  onAction('unpin', () => pinnedDetails.removePin(link.pin.id));
  onAction('copy', () => pinnedDetails.startPaste(link));
  onAction('go', () => {
    window.location.href = url;
  });
  onAction('delete-link', async () => {
    try {
      await api('DELETE', `/api/projects/${projectId}/sheets/${sheetId}/links/${link.id}`);
      loadSheetLinks(displayedVersionId);
    } catch (err) {
      showToast(err.message || "Couldn't delete the link.", 'error');
    }
  });

  menu.querySelector('[data-action="tab"]').addEventListener('click', () => {
    hideTakeoffContextMenu();
    window.open(url, '_blank');
  });
  menu.querySelector('[data-action="window"]').addEventListener('click', () => {
    hideTakeoffContextMenu();
    window.open(url, `sheet-${targetSheetId}`, 'noopener,width=1200,height=900');
  });
  menu.querySelector('[data-action="intab"]').addEventListener('click', () => {
    hideTakeoffContextMenu();
    // Ordinary navigation (sheet-nav arrows, take-off/flag "go to drawing"
    // links, etc.) must never grow the open-tabs list - only this explicit
    // action does, by appending here before the navigation actually
    // happens. The destination page's own ensureCurrentSheetInOpenTabs()
    // then just relabels this same entry once it knows its sheet_number.
    const tabs = loadOpenTabs();
    if (tabs.length === 0) tabs.push({ sheetId, label: currentSheet.sheet_number });
    if (!tabs.some((t) => String(t.sheetId) === String(targetSheetId))) {
      tabs.push({ sheetId: targetSheetId });
    }
    saveOpenTabs(tabs);
    window.location.href = url;
  });

  setTimeout(() => {
    document.addEventListener('click', hideTakeoffContextMenu, { once: true });
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape') hideTakeoffContextMenu();
      },
      { once: true }
    );
  }, 0);
}

function openChangeTakeoffItemModal(instance, targets = [instance]) {
  const sameTypeItems = takeoffItems.filter((i) => i.type === instance.item_type && i.id !== instance.item_id);
  const many = targets.length > 1;
  openModal(`
    <h2>Change item</h2>
    <p class="muted">Move ${many ? `these ${targets.length} ${escapeHtml(instance.item_type)} take-offs` : `this ${escapeHtml(instance.item_type)} take-off`} to a different item - the whole placed shape${many ? 's' : ''}, not part of ${many ? 'them' : 'it'}.</p>
    <div class="field">
      <label>Move to an existing item</label>
      <input id="change-item-search" type="search" autocomplete="off" placeholder="Search items...">
      <select id="change-item-select" size="8" style="margin-top:6px;">
        ${sameTypeItems.map((i) => `<option value="${i.id}">${escapeHtml(i.name)}</option>`).join('')}
      </select>
    </div>
    <p class="muted" style="text-align:center;">— or —</p>
    <div class="field">
      <label>Create a new item</label>
      <input id="change-item-new-name" autocomplete="off" placeholder="e.g. Tile flooring">
    </div>
    <div class="field">
      <label>Color</label>
      <input type="color" id="change-item-new-color" value="${nextTakeoffColor()}">
    </div>
    <p class="error" id="change-item-error" style="display:none;"></p>
    <div class="modal-actions">
      <button type="button" id="modal-cancel">Cancel</button>
      <button class="primary" type="button" id="modal-change">Move</button>
    </div>
  `);
  const changeSelect = document.getElementById('change-item-select');
  const changeSearch = document.getElementById('change-item-search');
  changeSearch.addEventListener('input', () => {
    const words = changeSearch.value.toLowerCase().split(/\s+/).filter(Boolean);
    const prev = changeSelect.value;
    changeSelect.innerHTML = sameTypeItems
      .filter((i) => words.every((w) => i.name.toLowerCase().includes(w)))
      .map((i) => `<option value="${i.id}"${String(i.id) === prev ? ' selected' : ''}>${escapeHtml(i.name)}</option>`)
      .join('');
    if (!changeSelect.value && changeSelect.options.length === 1) changeSelect.selectedIndex = 0;
  });
  changeSearch.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' && changeSelect.options.length) {
      e.preventDefault();
      changeSelect.focus();
      if (changeSelect.selectedIndex < 0) changeSelect.selectedIndex = 0;
    }
  });
  // Existing-item pick and new-item name are mutually exclusive: typing a new
  // name deselects any (auto-)selected search match, and picking a match clears the name.
  const changeNewName = document.getElementById('change-item-new-name');
  changeNewName.addEventListener('input', () => {
    if (changeNewName.value.trim()) changeSelect.selectedIndex = -1;
  });
  changeSelect.addEventListener('change', () => {
    if (changeSelect.value) changeNewName.value = '';
  });
  changeSearch.focus();
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('modal-change').addEventListener('click', async () => {
    const errEl = document.getElementById('change-item-error');
    const selectedId = document.getElementById('change-item-select').value;
    const newName = document.getElementById('change-item-new-name').value.trim();
    if (!selectedId && !newName) {
      errEl.textContent = 'Pick an existing item, or enter a name to create a new one.';
      errEl.style.display = 'block';
      return;
    }
    const btn = document.getElementById('modal-change');
    btn.disabled = true;
    try {
      let targetItemId = selectedId ? Number(selectedId) : null;
      if (!targetItemId) {
        const color = document.getElementById('change-item-new-color').value;
        const originalItem = takeoffItems.find((i) => i.id === instance.item_id);
        const { item } = await api('POST', `/api/projects/${projectId}/take-off-items`, {
          name: newName,
          type: instance.item_type,
          color,
          shape: instance.item_type === 'count' ? originalItem?.shape || 'square' : undefined,
          // Carry the original item's properties/values and output formula over.
          properties: originalItem ? parseTakeoffProperties(originalItem.properties) : [],
          formula: originalItem?.formula || undefined,
          output_label: originalItem?.output_label || undefined,
          folder_id: defaultTakeoffFolderId(),
        });
        takeoffItems.push({ ...item, total_quantity: 0, instance_count: 0 });
        targetItemId = item.id;
      }
      await inUndoStep(null, async (step) => {
        for (const t of targets) await patchWithUndo(step, t.id, { item_id: targetItemId });
      });
      closeModal();
      showToast(many ? `${targets.length} take-offs moved.` : 'Take-off moved.', 'success');
      if (editingInstance && targets.some((t) => t.id === editingInstance.id)) exitTakeoffEditMode();
      if (activeTakeoffItemId === instance.item_id) deactivateTakeoff();
      await Promise.all([loadSheetTakeoffInstances(), loadTakeoffItems()]);
      renderTakeoffPane();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.style.display = 'block';
      btn.disabled = false;
    }
  });
}

// ---------- Click-to-edit committed take-off geometry ----------
// Only reachable when idle (no placement tool armed - see renderTakeoffInstances's
// .edit-enabled toggle). Points/segments are the same underlying array of
// {x,y} points geometry has always used - "deleting a segment" just deletes
// its two endpoint points, and removing any point (start/middle/end) via a
// plain array filter is already the correct reconnect behavior, since the
// shape is drawn as a connected line through whatever points remain.

function ensureTakeoffEditLayer() {
  const svg = document.getElementById('markup-svg');
  let g = svg.querySelector('#takeoff-edit-layer');
  if (!g) {
    g = measureSvgNs('g');
    g.id = 'takeoff-edit-layer';
    svg.appendChild(g);
  }
  return g;
}

function enterTakeoffEditMode(instance) {
  if (editingInstance && editingInstance.id === instance.id) return;
  extraSelectedInstanceIds.clear();
  if (freezeArmed) disarmFreezePane();
  // The clicked shape's item becomes the selected one, so the bottom bar's
  // Start can't arm whatever was selected (or last stopped) before this click.
  selectedTakeoffItemId = instance.item_id;
  selectedAssemblyId = null;
  // Deep-ish copy of geometry so live drag edits don't mutate the shared
  // sheetTakeoffInstances array until they're actually persisted.
  editingInstance = {
    ...instance,
    geometry: {
      points: instance.geometry.points.map((p) => ({ ...p })),
      holes: (instance.geometry.holes || []).map((h) => h.map((p) => ({ ...p }))),
    },
  };
  // Selecting the whole shape (every point, across the outer ring and any
  // holes) on entry means a click-then-drag immediately moves the entire
  // take-off - the common case - rather than requiring a marquee-select
  // first. Clicking a single point afterward narrows the selection down to
  // just that point, same as before.
  editSelectedPointIndices = new Set(takeoffEditRings().flatMap(([ring, pts]) => pts.map((_, i) => `${ring}:${i}`)));
  takeoffEditDefaultSelection = true;
  // Box/brush select always starts OFF on a fresh entry, regardless of what
  // was armed last time - it's a deliberate tool you turn on, not a mode
  // that carries over and silently changes what an empty-space click does.
  takeoffEditSelectMode = null;
  syncTakeoffEditModeButtons();
  renderTakeoffInstances(); // hide this instance from the plain committed layer
  renderTakeoffEditOverlay();
  renderTakeoffPane(); // highlight this instance's item row (and show the box/brush-select controls), whether entered from the canvas or the pane itself
}

function exitTakeoffEditMode() {
  if (!editingInstance) return;
  editingInstance = null;
  extraSelectedInstanceIds.clear();
  editSelectedPointIndices = new Set();
  takeoffBrushStroke = null;
  takeoffBrushCursorPt = null;
  ensureTakeoffEditLayer().innerHTML = '';
  renderTakeoffInstances(); // show it again in the plain committed layer
  renderTakeoffPane(); // drop the pane row highlight that mirrored edit mode
}

function minTakeoffPoints(type) {
  if (type === 'area') return 3;
  if (type === 'count') return 1;
  return 2;
}

// Every editable ring on the instance being edited: the outer boundary
// tagged 'outer', plus one entry per subtracted hole tagged by its index
// (as a string, so it can live alongside 'outer' in a single Set of
// composite "ring:pointIndex" selection keys).
function takeoffEditRings() {
  if (!editingInstance) return [];
  const rings = [['outer', editingInstance.geometry.points]];
  (editingInstance.geometry.holes || []).forEach((h, i) => rings.push([String(i), h]));
  return rings;
}

// Three-way choice (not confirmModal's plain yes/no) since there's a real
// difference between "get rid of this one piece" and "get rid of the whole
// item" - both delete the instance, they just disagree on what happens to
// the now-empty item. Resolves 'cancel' | 'keep-item' | 'delete-item'.
function confirmDeleteLastTakeoffPiece(itemName) {
  return new Promise((resolve) => {
    openModal(`
      <h2>Delete the last piece of "${escapeHtml(itemName)}"?</h2>
      <p>This is the only instance of this take-off item left anywhere in the project. What would you like to do?</p>
      <div class="modal-actions" style="flex-wrap:wrap;">
        <button type="button" id="modal-cancel">Cancel</button>
        <button type="button" id="modal-keep-item" class="primary">Delete piece, keep item</button>
        <button type="button" id="modal-delete-item" class="danger">Delete piece and item</button>
      </div>
    `);
    document.getElementById('modal-cancel').addEventListener('click', () => {
      closeModal();
      resolve('cancel');
    });
    document.getElementById('modal-keep-item').addEventListener('click', () => {
      closeModal();
      resolve('keep-item');
    });
    document.getElementById('modal-delete-item').addEventListener('click', () => {
      closeModal();
      resolve('delete-item');
    });
  });
}

async function applyTakeoffEditGeometry(newPoints, newHoles) {
  if (!editingInstance) return;
  if (newPoints.length < minTakeoffPoints(editingInstance.item_type)) {
    const id = editingInstance.id;
    const item = takeoffItems.find((i) => i.id === editingInstance.item_id);
    // instance_count is project-wide (not just this sheet) - "the only piece
    // that exists" means the item is about to have zero placements anywhere,
    // not just here, which is the moment worth asking about.
    if (item && item.instance_count <= 1) {
      const choice = await confirmDeleteLastTakeoffPiece(item.name);
      if (choice === 'cancel') return; // editingInstance untouched above - edit mode just continues as if nothing happened
      exitTakeoffEditMode();
      if (choice === 'delete-item') await performDeleteTakeoffItem(item);
      else await deleteTakeoffInstance(id);
      return;
    }
    exitTakeoffEditMode();
    await deleteTakeoffInstance(id);
    return;
  }
  // A hole dropped below a valid triangle by point deletion is removed
  // outright rather than left invalid - the outer boundary/instance survives.
  const holes = (newHoles || []).filter((h) => h.length >= 3);
  const quantity =
    editingInstance.item_type === 'area'
      ? netAreaFeet(newPoints, holes)
      : editingInstance.item_type === 'count'
      ? 1
      : polylineLengthFeet(newPoints);
  const perimeter = editingInstance.item_type === 'area' ? polygonPerimeterFeet(newPoints) : null;
  editingInstance.geometry = holes.length ? { points: newPoints, holes } : { points: newPoints };
  editingInstance.quantity = quantity;
  editingInstance.perimeter = perimeter;
  editSelectedPointIndices = new Set();
  const ok = await patchTakeoffInstance(editingInstance.id, newPoints, quantity, holes, perimeter);
  if (ok) {
    renderTakeoffEditOverlay();
    renderTakeoffPane();
  }
}

function deleteTakeoffEditPoints(keys) {
  if (!editingInstance) return;
  const byRing = new Map();
  for (const key of keys) {
    const [ring, idxStr] = key.split(':');
    if (!byRing.has(ring)) byRing.set(ring, new Set());
    byRing.get(ring).add(Number(idxStr));
  }
  const outerRemove = byRing.get('outer');
  const newPoints = outerRemove
    ? editingInstance.geometry.points.filter((_, i) => !outerRemove.has(i))
    : editingInstance.geometry.points;
  const newHoles = (editingInstance.geometry.holes || []).map((hole, hi) => {
    const remove = byRing.get(String(hi));
    return remove ? hole.filter((_, i) => !remove.has(i)) : hole;
  });
  applyTakeoffEditGeometry(newPoints, newHoles);
}

// Double-clicking a line in edit mode inserts a new point there, so the
// user can drag it to reshape that stretch of the boundary. hitSegment is
// the [`${ring}:${i}`, `${ring}:${j}`] pair from hitTestTakeoffEditSegment -
// the new point always goes right after index i, which works for the
// closing segment too (i = last index, j = 0) since splicing at i+1 there
// is simply an append.
function insertTakeoffEditPoint(hitSegment, pt) {
  if (!editingInstance) return;
  const [ring, idxStr] = hitSegment[0].split(':');
  const i = Number(idxStr);
  if (ring === 'outer') {
    const points = [...editingInstance.geometry.points];
    points.splice(i + 1, 0, pt);
    applyTakeoffEditGeometry(points, editingInstance.geometry.holes);
  } else {
    const hi = Number(ring);
    const holes = (editingInstance.geometry.holes || []).map((hole, hIdx) => {
      if (hIdx !== hi) return hole;
      const newHole = [...hole];
      newHole.splice(i + 1, 0, pt);
      return newHole;
    });
    applyTakeoffEditGeometry(editingInstance.geometry.points, holes);
  }
}

function distanceToSegment(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

// True when any part of the instance's outline falls inside rect ({x0,x1,y0,y1}):
// a vertex inside, or a segment crossing one of the rect's edges.
function takeoffInstanceTouchesRect(inst, rect) {
  const inRect = (p) => p.x >= rect.x0 && p.x <= rect.x1 && p.y >= rect.y0 && p.y <= rect.y1;
  const ccw = (a, b, c) => (c.y - a.y) * (b.x - a.x) > (b.y - a.y) * (c.x - a.x);
  const cross = (a, b, c, d) => ccw(a, c, d) !== ccw(b, c, d) && ccw(a, b, c) !== ccw(a, b, d);
  const corners = [
    { x: rect.x0, y: rect.y0 },
    { x: rect.x1, y: rect.y0 },
    { x: rect.x1, y: rect.y1 },
    { x: rect.x0, y: rect.y1 },
  ];
  const rings = [{ pts: inst.geometry.points, closed: inst.item_type === 'area' }];
  for (const h of inst.geometry.holes || []) rings.push({ pts: h, closed: true });
  for (const { pts, closed } of rings) {
    if (pts.some(inRect)) return true;
    const segCount = closed ? pts.length : pts.length - 1;
    for (let i = 0; i < segCount; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      for (let k = 0; k < 4; k++) if (cross(a, b, corners[k], corners[(k + 1) % 4])) return true;
    }
  }
  return false;
}

function hitTestTakeoffEditPoint(pt, radiusPx = 10) {
  if (!editingInstance) return null;
  const scale = zoomPan ? zoomPan.state.scale : 1;
  const r = radiusPx / scale;
  for (const [ring, pts] of takeoffEditRings()) {
    for (let i = 0; i < pts.length; i++) {
      if (Math.hypot(pts[i].x - pt.x, pts[i].y - pt.y) <= r) return `${ring}:${i}`;
    }
  }
  return null;
}

function hitTestTakeoffEditSegment(pt) {
  if (!editingInstance || editingInstance.item_type === 'count') return null;
  const scale = zoomPan ? zoomPan.state.scale : 1;
  const tol = 6 / scale;
  for (const [ring, pts] of takeoffEditRings()) {
    // Hole rings are always closed loops; the outer ring is closed only for
    // area take-offs (linear/perimeter outer boundaries are open polylines).
    const closed = ring !== 'outer' || editingInstance.item_type === 'area';
    const segCount = closed ? pts.length : pts.length - 1;
    for (let i = 0; i < segCount; i++) {
      const j = (i + 1) % pts.length;
      if (distanceToSegment(pt, pts[i], pts[j]) <= tol) return [`${ring}:${i}`, `${ring}:${j}`];
    }
  }
  return null;
}

// Brush select at a point in drawing space - adds (or, with subtract=true,
// removes) every point within takeoffBrushRadius. Mutates
// editSelectedPointIndices directly and returns whether anything was within
// range, so a stroke that never actually touches a point can still fall
// back to "click empty space to exit edit mode".
function brushSelectPointsAt(pt, subtract) {
  if (!editingInstance) return false;
  const scale = zoomPan ? zoomPan.state.scale : 1;
  const r = takeoffBrushRadius / scale;
  let touched = false;
  for (const [ring, ringPts] of takeoffEditRings()) {
    ringPts.forEach((p, i) => {
      if (Math.hypot(p.x - pt.x, p.y - pt.y) <= r) {
        touched = true;
        const key = `${ring}:${i}`;
        if (subtract) editSelectedPointIndices.delete(key);
        else editSelectedPointIndices.add(key);
      }
    });
  }
  return touched;
}

function renderTakeoffEditOverlay() {
  const layer = ensureTakeoffEditLayer();
  layer.innerHTML = '';
  if (!editingInstance) return;
  const scale = zoomPan ? zoomPan.state.scale : 1;
  const pts = editingInstance.geometry.points;
  const holes = editingInstance.geometry.holes || [];
  const color = editingInstance.item_color;

  if (editingInstance.item_type === 'count') {
    layer.appendChild(drawTakeoffShapeMarker(pts[0], editingInstance.item_shape, color, scale));
  } else if (pts.length > 1) {
    let shapeEl;
    if (editingInstance.item_type === 'area' && holes.length) {
      shapeEl = measureSvgNs('path');
      shapeEl.setAttribute('d', areaPathD(pts, holes));
      shapeEl.setAttribute('fill-rule', 'evenodd');
    } else {
      shapeEl = measureSvgNs(editingInstance.item_type === 'area' ? 'polygon' : 'polyline');
      shapeEl.setAttribute('points', pts.map((p) => `${p.x},${p.y}`).join(' '));
    }
    shapeEl.setAttribute('stroke', color);
    shapeEl.setAttribute('stroke-width', takeoffStrokePx(editingInstance.item_type === 'area') / scale);
    shapeEl.setAttribute('fill', editingInstance.item_type === 'area' ? color : 'none');
    shapeEl.setAttribute('fill-opacity', takeoffFillOpacity(editingInstance.item_fill_opacity));
    shapeEl.id = 'takeoff-edit-shape'; // looked up by repositionTakeoffEditOverlay() - see there for why
    layer.appendChild(shapeEl);
  }

  // Segments with both ends selected are highlighted too (white casing under
  // a green line, so they read on any take-off color) and can be dragged. The
  // untouched "everything selected" default on entering edit mode is left
  // plain - outlining the whole shape there would just be noise.
  if (!takeoffEditDefaultSelection && editingInstance.item_type !== 'count') {
    for (const [ring, ringPts] of takeoffEditRings()) {
      const closed = ring !== 'outer' || editingInstance.item_type === 'area';
      const segCount = closed ? ringPts.length : ringPts.length - 1;
      for (let i = 0; i < segCount; i++) {
        const j = (i + 1) % ringPts.length;
        if (!editSelectedPointIndices.has(`${ring}:${i}`) || !editSelectedPointIndices.has(`${ring}:${j}`)) continue;
        for (const [width, stroke, opacity] of [[9, '#ffffff', 0.9], [5, '#22c55e', 1]]) {
          const ln = measureSvgNs('line');
          ln.setAttribute('data-seg', `${ring}:${i}`); // updated in place by repositionTakeoffEditOverlay()
          ln.setAttribute('x1', ringPts[i].x);
          ln.setAttribute('y1', ringPts[i].y);
          ln.setAttribute('x2', ringPts[j].x);
          ln.setAttribute('y2', ringPts[j].y);
          ln.setAttribute('stroke', stroke);
          ln.setAttribute('stroke-opacity', opacity);
          ln.setAttribute('stroke-width', width / scale);
          ln.setAttribute('stroke-linecap', 'round');
          layer.appendChild(ln);
        }
      }
    }
  }

  for (const [ring, ringPts] of takeoffEditRings()) {
    ringPts.forEach((p, i) => {
      const key = `${ring}:${i}`;
      const selected = editSelectedPointIndices.has(key);
      const c = measureSvgNs('circle');
      c.setAttribute('data-key', key); // looked up by repositionTakeoffEditOverlay() - see there for why
      c.setAttribute('cx', p.x);
      c.setAttribute('cy', p.y);
      if (selected) {
        // Selected points: bright green core, white band, dark outer ring - the
        // three tones together stay visible over any take-off color or
        // background. Deliberately a different hue from the blue used
        // everywhere else in edit mode, so a selection is unambiguous.
        const ring2 = measureSvgNs('circle');
        ring2.setAttribute('data-key', key);
        ring2.setAttribute('cx', p.x);
        ring2.setAttribute('cy', p.y);
        ring2.setAttribute('r', 11.5 / scale);
        ring2.setAttribute('fill', 'none');
        ring2.setAttribute('stroke', '#0f172a');
        ring2.setAttribute('stroke-opacity', '0.85');
        ring2.setAttribute('stroke-width', 2 / scale);
        layer.appendChild(ring2);
        c.setAttribute('r', 8.5 / scale);
        c.setAttribute('fill', '#22c55e');
        c.setAttribute('stroke', '#ffffff');
        c.setAttribute('stroke-width', 3 / scale);
      } else {
        c.setAttribute('r', 7 / scale);
        c.setAttribute('fill', '#fff');
        c.setAttribute('stroke', '#2563eb');
        c.setAttribute('stroke-width', 2 / scale);
      }
      layer.appendChild(c);
    });
  }

  if (takeoffMarquee && takeoffMarquee.currentPt) {
    const { startPt, currentPt } = takeoffMarquee;
    const rect = measureSvgNs('rect');
    rect.setAttribute('x', Math.min(startPt.x, currentPt.x));
    rect.setAttribute('y', Math.min(startPt.y, currentPt.y));
    rect.setAttribute('width', Math.abs(currentPt.x - startPt.x));
    rect.setAttribute('height', Math.abs(currentPt.y - startPt.y));
    rect.setAttribute('fill', 'rgba(37,99,235,0.15)');
    rect.setAttribute('stroke', '#2563eb');
    rect.setAttribute('stroke-width', 1 / scale);
    rect.setAttribute('stroke-dasharray', `${4 / scale} ${3 / scale}`);
    layer.appendChild(rect);
  }

  // Brush cursor - drawn whenever hovering in brush mode, not just while
  // actively dragging, same as Blender's circle-select cursor following the
  // mouse before you've even clicked.
  if (takeoffEditSelectMode === 'brush' && takeoffBrushCursorPt) {
    const c = measureSvgNs('circle');
    c.setAttribute('cx', takeoffBrushCursorPt.x);
    c.setAttribute('cy', takeoffBrushCursorPt.y);
    c.setAttribute('r', takeoffBrushRadius / scale);
    c.setAttribute('fill', 'rgba(37,99,235,0.08)');
    c.setAttribute('stroke', '#2563eb');
    c.setAttribute('stroke-width', 1.5 / scale);
    layer.appendChild(c);
  }
}

// Lighter-weight alternative to renderTakeoffEditOverlay() for use WHILE a
// point drag is in progress - updates the moved circles' cx/cy and the
// outer shape's points/d attribute in place instead of clearing and
// rebuilding the whole layer. This matters specifically for touch: a real
// mouse drag never cared which DOM node was under the cursor (mousemove is
// re-targeted every event), but a touch's touchmove/touchend are pinned to
// whichever element touchstart actually landed on - if that circle gets
// removed and replaced (as the full rebuild does every frame), iOS fires
// touchcancel and the drag dies after one tiny movement. Keeping the same
// DOM nodes alive for the duration of the gesture fixes that.
function repositionTakeoffEditOverlay(movedKeys) {
  const layer = ensureTakeoffEditLayer();
  if (!editingInstance) return;
  const pts = editingInstance.geometry.points;
  const holes = editingInstance.geometry.holes || [];

  const shapeEl = layer.querySelector('#takeoff-edit-shape');
  if (shapeEl && pts.length > 1) {
    if (editingInstance.item_type === 'area' && holes.length) {
      shapeEl.setAttribute('d', areaPathD(pts, holes));
    } else {
      shapeEl.setAttribute('points', pts.map((p) => `${p.x},${p.y}`).join(' '));
    }
  }

  for (const key of movedKeys) {
    const [ring, idxStr] = key.split(':');
    const idx = Number(idxStr);
    const p = ring === 'outer' ? pts[idx] : holes[Number(ring)][idx];
    if (!p) continue;
    // A selected point is drawn as more than one circle (core + outer ring).
    for (const c of layer.querySelectorAll(`circle[data-key="${key}"]`)) {
      c.setAttribute('cx', p.x);
      c.setAttribute('cy', p.y);
    }
  }
  for (const ln of layer.querySelectorAll('line[data-seg]')) {
    const [ring, idxStr] = ln.getAttribute('data-seg').split(':');
    const arr = ring === 'outer' ? pts : holes[Number(ring)];
    const i = Number(idxStr);
    const a = arr && arr[i];
    const b = arr && arr[(i + 1) % arr.length];
    if (!a || !b) continue;
    ln.setAttribute('x1', a.x);
    ln.setAttribute('y1', a.y);
    ln.setAttribute('x2', b.x);
    ln.setAttribute('y2', b.y);
  }
}

function setupTakeoffEditInteraction() {
  const svg = document.getElementById('markup-svg');

  // Touch mirror of the mousedown/mousemove/mouseup trio below - same body,
  // reused via these named handlers so iPad point-drag/select/marquee/brush
  // works identically to mouse instead of relying on iOS's tap-only click
  // synthesis (which never fires a drag). Gated to single-finger touches so
  // it never fights zoomPan.js's two-finger pinch/pan.
  function isPrimaryTakeoffTouch(e) {
    return !e.touches || e.touches.length === 1;
  }

  function handleTakeoffEditPointerDown(e) {
    if (!editingInstance) return;
    if (!e.touches && e.button !== 0) return;
    // Ctrl/Cmd+mousedown on another committed piece is the multi-select click
    // (handled by that piece's click listener) - don't treat it as empty space.
    if (!e.touches && (e.ctrlKey || e.metaKey) && e.target.closest && e.target.closest('#takeoff-instances-layer')) return;
    e.stopPropagation();
    const pt = getMeasureSvgPoint(e);
    // Touch gets a bigger hit radius than mouse - a fingertip is nowhere
    // near as precise as a cursor, and the default 10px was tuned for mouse.
    const hitPoint = hitTestTakeoffEditPoint(pt, e.touches ? 16 : 10);

    // Ctrl/Cmd/Shift + click adds or removes points from the selection (a
    // line with both ends selected highlights on its own).
    const additive = !e.touches && (e.ctrlKey || e.metaKey || e.shiftKey) && !takeoffEditSelectMode;
    if (hitPoint !== null && additive) {
      if (takeoffEditDefaultSelection) editSelectedPointIndices = new Set(); // start from nothing, not "everything"
      takeoffEditDefaultSelection = false;
      takeoffLastClickPoint = null;
      if (editSelectedPointIndices.has(hitPoint)) editSelectedPointIndices.delete(hitPoint);
      else {
        editSelectedPointIndices.add(hitPoint);
        takeoffEditDrag = { startPt: pt, moved: false }; // newly added: can be dragged with the rest right away
      }
      renderTakeoffEditOverlay();
      return;
    }
    if (hitPoint === null && additive) {
      const seg = hitTestTakeoffEditSegment(pt);
      if (seg) {
        if (takeoffEditDefaultSelection) editSelectedPointIndices = new Set();
        takeoffEditDefaultSelection = false;
        if (seg.every((k) => editSelectedPointIndices.has(k))) seg.forEach((k) => editSelectedPointIndices.delete(k));
        else {
          seg.forEach((k) => editSelectedPointIndices.add(k));
          takeoffEditDrag = { startPt: pt, moved: false };
        }
        renderTakeoffEditOverlay();
        return;
      }
    }

    if (hitPoint !== null) {
      const now = Date.now();
      const isDoubleClick =
        takeoffLastClickPoint && takeoffLastClickPoint.index === hitPoint && now - takeoffLastClickPoint.time < 400;
      takeoffLastClickPoint = { index: hitPoint, time: now };
      if (isDoubleClick) {
        takeoffLastClickPoint = null;
        deleteTakeoffEditPoints([hitPoint]);
        return;
      }
      // A plain click narrows the selection down to just this point UNLESS
      // it's already part of a real, deliberately-built selection (box/brush,
      // even after exiting select mode) - that one needs to survive a click
      // on one of its own points so the whole group can still be dragged
      // together. The only selection that's fair game to collapse on any
      // click is the untouched "everything selected" default from entering
      // edit mode (see takeoffEditDefaultSelection) - that one's just a
      // convenience for moving the whole shape, not a selection the user
      // actually built on purpose.
      const shouldNarrow = takeoffEditDefaultSelection || !editSelectedPointIndices.has(hitPoint);
      if (shouldNarrow) {
        editSelectedPointIndices = new Set([hitPoint]);
        takeoffEditDefaultSelection = false;
        renderTakeoffEditOverlay();
      }
      // Dragging to move points is only available with no selection tool
      // armed - while box/brush is on, every mouse gesture is for building a
      // selection, never for moving it. Exit select mode (see
      // setupTakeoffEditToolbar) to drag whatever ended up selected.
      if (!takeoffEditSelectMode) {
        takeoffEditDrag = { startPt: pt, moved: false };
        // Corner magnifier only on touch - a mouse cursor doesn't cover the
        // point it's dragging, so it doesn't need the assist (M key still
        // works for mouse if wanted).
        if (e.touches) magnifierLens.showAtCorner(pt);
      }
      return;
    }

    const hitSegment = hitTestTakeoffEditSegment(pt);
    if (hitSegment) {
      const segKey = hitSegment.join('-');
      const now = Date.now();
      const isDoubleClick =
        takeoffLastClickSegment && takeoffLastClickSegment.key === segKey && now - takeoffLastClickSegment.time < 400;
      takeoffLastClickSegment = { key: segKey, time: now };
      if (isDoubleClick) {
        takeoffLastClickSegment = null;
        insertTakeoffEditPoint(hitSegment, pt);
        return;
      }
      // Like a point: a plain click narrows to this segment's two ends,
      // unless both already belong to a selection built on purpose (then the
      // whole selection stays and drags together).
      const bothSelected = editSelectedPointIndices.has(hitSegment[0]) && editSelectedPointIndices.has(hitSegment[1]);
      if (takeoffEditDefaultSelection || !bothSelected) {
        editSelectedPointIndices = new Set(hitSegment);
        takeoffEditDefaultSelection = false;
        renderTakeoffEditOverlay();
      }
      // Drag the line to move it and its points (not while box/brush is armed).
      if (!takeoffEditSelectMode) {
        takeoffEditDrag = { startPt: pt, moved: false };
        if (e.touches) magnifierLens.showAtCorner(pt);
      }
      return;
    }

    // Empty space inside the edit svg. With a selection tool armed, box mode
    // starts a marquee and brush mode starts painting immediately (a single
    // dab still counts, same as Blender's C-select) - a plain click that
    // never grows into a drag and never touches a point (handled on mouseup
    // below) exits edit mode instead. With NEITHER tool armed (the default
    // on entering edit mode - see enterTakeoffEditMode), empty space has
    // nothing to interpret a drag as, so it just exits right away.
    if (!e.touches && (e.ctrlKey || e.metaKey)) {
      // Ctrl+drag on empty space rubber-bands more pieces of this item into
      // the selection (see finishTakeoffEditGesture) - never exits edit mode.
      takeoffMarquee = { startPt: pt, currentPt: null, pieces: true };
      renderTakeoffEditOverlay();
    } else if (takeoffEditSelectMode === 'brush') {
      takeoffBrushStroke = { touchedAny: brushSelectPointsAt(pt, e.shiftKey) };
      takeoffEditDefaultSelection = false;
      renderTakeoffEditOverlay();
    } else if (takeoffEditSelectMode === 'box') {
      takeoffMarquee = { startPt: pt, currentPt: null };
      editSelectedPointIndices = new Set();
      takeoffEditDefaultSelection = false;
      renderTakeoffEditOverlay();
    } else {
      exitTakeoffEditMode();
    }
  }

  function handleTakeoffEditPointerMove(e) {
    if (!editingInstance) return;
    const pt = getMeasureSvgPoint(e);
    if (takeoffEditSelectMode === 'brush') {
      takeoffBrushCursorPt = pt;
    }
    if (takeoffEditDrag) {
      const dx = pt.x - takeoffEditDrag.startPt.x;
      const dy = pt.y - takeoffEditDrag.startPt.y;
      if (dx || dy) takeoffEditDrag.moved = true;
      takeoffEditDrag.startPt = pt;
      for (const key of editSelectedPointIndices) {
        const [ring, idxStr] = key.split(':');
        const idx = Number(idxStr);
        const arr = ring === 'outer' ? editingInstance.geometry.points : editingInstance.geometry.holes[Number(ring)];
        arr[idx].x += dx;
        arr[idx].y += dy;
      }
      // Reposition, not a full rebuild - see repositionTakeoffEditOverlay's
      // comment for why rebuilding here breaks touch dragging specifically.
      repositionTakeoffEditOverlay(editSelectedPointIndices);
      if (e.touches) magnifierLens.updateCorner(pt);
    } else if (takeoffMarquee) {
      takeoffMarquee.currentPt = pt;
      renderTakeoffEditOverlay();
    } else if (takeoffBrushStroke) {
      const touched = brushSelectPointsAt(pt, e.shiftKey);
      if (touched) {
        takeoffBrushStroke.touchedAny = true;
        takeoffEditDefaultSelection = false;
      }
      renderTakeoffEditOverlay();
    } else if (takeoffEditSelectMode === 'brush') {
      renderTakeoffEditOverlay(); // just moving the hover cursor, nothing selected yet
    }
  }

  function finishTakeoffEditGesture() {
    if (takeoffBrushStroke) {
      const touchedAny = takeoffBrushStroke.touchedAny;
      takeoffBrushStroke = null;
      if (!touchedAny) exitTakeoffEditMode();
      else renderTakeoffEditOverlay();
      return;
    }
    if (takeoffEditDrag) {
      const moved = takeoffEditDrag.moved;
      takeoffEditDrag = null;
      magnifierLens.hideCorner();
      if (moved) applyTakeoffEditGeometry(editingInstance.geometry.points, editingInstance.geometry.holes);
      return;
    }
    if (takeoffMarquee) {
      const { startPt, currentPt } = takeoffMarquee;
      // A few pixels of tolerance so a near-stationary click (real mice and
      // touch both jitter slightly) still counts as "click to exit" rather
      // than starting a technically-non-empty but practically-useless marquee.
      const scale = zoomPan ? zoomPan.state.scale : 1;
      const draggedEnough = currentPt && Math.hypot(currentPt.x - startPt.x, currentPt.y - startPt.y) > 3 / scale;
      if (takeoffMarquee.pieces) {
        takeoffMarquee = null;
        if (draggedEnough && editingInstance) {
          const rect = {
            x0: Math.min(startPt.x, currentPt.x),
            x1: Math.max(startPt.x, currentPt.x),
            y0: Math.min(startPt.y, currentPt.y),
            y1: Math.max(startPt.y, currentPt.y),
          };
          for (const inst of sheetTakeoffInstances) {
            if (inst.id === editingInstance.id || inst.item_id !== editingInstance.item_id) continue;
            if (hiddenTakeoffItemIds.has(inst.item_id)) continue;
            if (takeoffInstanceTouchesRect(inst, rect)) extraSelectedInstanceIds.add(inst.id);
          }
          renderTakeoffInstances();
          updateSelectedPiecesReadout();
        }
        renderTakeoffEditOverlay(); // clears the rubber band
        return;
      }
      if (draggedEnough && editingInstance) {
        const x0 = Math.min(startPt.x, currentPt.x);
        const x1 = Math.max(startPt.x, currentPt.x);
        const y0 = Math.min(startPt.y, currentPt.y);
        const y1 = Math.max(startPt.y, currentPt.y);
        const selected = new Set();
        for (const [ring, ringPts] of takeoffEditRings()) {
          ringPts.forEach((p, i) => {
            if (p.x >= x0 && p.x <= x1 && p.y >= y0 && p.y <= y1) selected.add(`${ring}:${i}`);
          });
        }
        editSelectedPointIndices = selected;
        takeoffEditDefaultSelection = false;
        takeoffMarquee = null;
        renderTakeoffEditOverlay();
      } else {
        // No drag happened - a plain click on empty space exits edit mode.
        takeoffMarquee = null;
        exitTakeoffEditMode();
      }
    }
  }

  svg.addEventListener('mousedown', handleTakeoffEditPointerDown);
  svg.addEventListener('mousemove', handleTakeoffEditPointerMove);
  window.addEventListener('mouseup', finishTakeoffEditGesture);

  svg.addEventListener(
    'touchstart',
    (e) => {
      if (!isPrimaryTakeoffTouch(e)) return;
      // Claim the gesture immediately while editing. Without this, iOS both
      // delays committing to "this is a drag" (the "little bits, then
      // normal" stutter) AND, since preventDefault was never called,
      // synthesizes a phantom mousedown/mouseup/click ~300ms after touchend
      // at the same point - which hitTestTakeoffEditPoint sees as a second
      // tap on the same point within the double-click window, deleting it.
      if (editingInstance) e.preventDefault();
      handleTakeoffEditPointerDown(e);
    },
    { passive: false }
  );
  svg.addEventListener(
    'touchmove',
    (e) => {
      if (!isPrimaryTakeoffTouch(e)) return;
      if (takeoffEditDrag || takeoffMarquee || takeoffBrushStroke) e.preventDefault();
      handleTakeoffEditPointerMove(e);
    },
    { passive: false }
  );
  window.addEventListener('touchend', (e) => {
    if (e.touches.length > 0) return;
    finishTakeoffEditGesture();
  });

  svg.addEventListener('mouseleave', () => {
    if (takeoffEditSelectMode === 'brush' && !takeoffBrushStroke) {
      takeoffBrushCursorPt = null;
      renderTakeoffEditOverlay();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (!editingInstance) return;
    if (e.key === 'Escape') {
      exitTakeoffEditMode();
      return;
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && editSelectedPointIndices.size > 0) {
      const tag = (document.activeElement && document.activeElement.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      e.preventDefault();
      deleteTakeoffEditPoints([...editSelectedPointIndices]);
    }
  });

  // Right-click a selection (a marquee box, or the point(s)/segment already
  // selected) to spin it off into a brand-new item - e.g. tracing asphalt
  // paving, then reusing the same edge points for a "Concrete Curb" item
  // instead of retracing that same line by hand.
  svg.addEventListener('contextmenu', (e) => {
    if (!editingInstance || editSelectedPointIndices.size === 0) return;
    e.preventDefault();
    e.stopPropagation();
    showCopySelectionContextMenu(e.clientX, e.clientY);
  });
}

// ---------- Box vs. brush select mode, inside the shared #takeoff-toolbar ----------
// #takeoff-edit-select-group's own visibility (only while editingInstance is
// set - see updateTakeoffToolbar) is independent of the rest of the bar, same
// as #takeoff-item-actions-group's - box/brush is purely a selection-tool
// choice, not something meaningful outside point/segment editing.
// Keeps the Box/Brush buttons' active state and the brush-size control's
// visibility in sync with takeoffEditSelectMode - shared by entry (both
// buttons off) and the toggle click handler below.
function syncTakeoffEditModeButtons() {
  document
    .querySelectorAll('#takeoff-select-mode button')
    .forEach((b) => b.classList.toggle('active', b.dataset.mode === takeoffEditSelectMode));
  document.getElementById('takeoff-brush-size-wrap').style.display = takeoffEditSelectMode === 'brush' ? '' : 'none';
}

function setupTakeoffEditToolbar() {
  // Going straight from reviewing/selecting an already-placed shape to
  // adding another instance of the same item is handled by the shared
  // Start/Stop button in #takeoff-item-actions-group - currentBarItemId()
  // falls back to editingInstance.item_id, so that one button already covers
  // this case without a second dedicated Start button.
  const modeGroup = document.getElementById('takeoff-select-mode');
  modeGroup.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      // Clicking the already-armed tool turns selection back off rather
      // than being stuck between two mutually-exclusive buttons.
      const newMode = takeoffEditSelectMode === btn.dataset.mode ? null : btn.dataset.mode;
      const arming = newMode !== null; // null means the click just turned a tool OFF
      takeoffEditSelectMode = newMode;
      syncTakeoffEditModeButtons();
      // Arming a tool (including switching box<->brush) starts a fresh
      // selection-building session - entering edit mode's blanket
      // "everything selected" default (see enterTakeoffEditMode) needs to
      // get out of the way first, not linger and confuse what's about to be
      // selected. Turning a tool back OFF is the opposite: whatever got
      // selected while it was armed should carry over so it can be
      // click-dragged now that direct point interaction is available again -
      // that's the whole point of exiting select mode.
      if (arming) {
        editSelectedPointIndices = new Set();
        takeoffEditDefaultSelection = false;
      }
      // Switching modes mid-edit shouldn't leave a half-finished marquee/
      // brush stroke or a stale hover cursor from the other mode around.
      takeoffMarquee = null;
      takeoffBrushStroke = null;
      takeoffBrushCursorPt = null;
      renderTakeoffEditOverlay();
    });
  });

  document.getElementById('takeoff-brush-size').addEventListener('input', (e) => {
    takeoffBrushRadius = Number(e.target.value);
    renderTakeoffEditOverlay();
  });

  document.getElementById('takeoff-edit-clear-selection').addEventListener('click', () => {
    editSelectedPointIndices = new Set();
    takeoffEditDefaultSelection = false;
    renderTakeoffEditOverlay();
  });

  document.getElementById('takeoff-goto-btn').addEventListener('click', () => {
    const itemId = currentBarItemId();
    if (itemId) goToTakeoffItemInTakeoffs(itemId);
  });
}

// Selected points sorted back into their actual position along the shape
// (ring, then index) - NOT Set-insertion order. A single marquee or a
// single brush dab happens to add points in that order already, but a
// brush stroke that sweeps back and forth (or a dense run of arc-generated
// points) can easily touch them out of sequence, and copying in whatever
// order the Set accumulated them produced a visibly scrambled/crossed path
// instead of the same connected line.
function getSelectedEditPoints() {
  if (!editingInstance) return [];
  const ringMap = new Map(takeoffEditRings());
  return [...editSelectedPointIndices]
    .map((key) => {
      const [ring, idxStr] = key.split(':');
      return { ring, idx: Number(idxStr) };
    })
    .sort((a, b) => (a.ring === b.ring ? a.idx - b.idx : a.ring.localeCompare(b.ring)))
    .map(({ ring, idx }) => {
      const pts = ringMap.get(ring);
      return pts ? { ...pts[idx] } : null;
    })
    .filter(Boolean);
}

function showCopySelectionContextMenu(x, y) {
  const inst = sheetTakeoffInstances.find((i) => i.id === editingInstance?.id) || editingInstance;
  if (inst) {
    showTakeoffContextMenu(x, y, inst, true);
    return;
  }
  hideTakeoffContextMenu();
  const menu = document.createElement('div');
  menu.id = 'takeoff-context-menu';
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  menu.innerHTML = `
    <button type="button" data-action="copy-new">Copy selection to new item</button>
    <button type="button" data-action="copy-existing">Copy selection to existing item...</button>
  `;
  document.body.appendChild(menu);
  menu.querySelector('[data-action="copy-new"]').addEventListener('click', () => {
    hideTakeoffContextMenu();
    openCopySelectionModal();
  });
  menu.querySelector('[data-action="copy-existing"]').addEventListener('click', () => {
    hideTakeoffContextMenu();
    openCopySelectionToExistingModal();
  });
  setTimeout(() => {
    document.addEventListener('click', hideTakeoffContextMenu, { once: true });
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape') hideTakeoffContextMenu();
      },
      { once: true }
    );
  }, 0);
}

// What "Copy selection" copies: one {points, holes} per selected piece. The
// edited piece contributes just its selected points; Ctrl+clicked or
// "Select all" pieces come along whole.
function getCopySelectionShapes() {
  if (!editingInstance) return [];
  const selected = getSelectedEditPoints();
  if (extraSelectedInstanceIds.size === 0) return [{ points: selected, holes: [] }];
  const whole = (inst) => ({
    points: inst.geometry.points.map((p) => ({ ...p })),
    holes: (inst.geometry.holes || []).map((h) => h.map((p) => ({ ...p }))),
  });
  const totalPoints = takeoffEditRings().reduce((n, [, pts]) => n + pts.length, 0);
  const shapes = [];
  if (selected.length === totalPoints) shapes.push(whole(editingInstance));
  else if (selected.length) shapes.push({ points: selected, holes: [] });
  for (const inst of sheetTakeoffInstances) {
    if (extraSelectedInstanceIds.has(inst.id)) shapes.push(whole(inst));
  }
  return shapes;
}

// Adds one instance per shape to `item`, all as a single undo step. Shapes
// with too few points for the item's type are skipped.
async function postCopiedShapes(item, shapes) {
  const usable = shapes.filter((s) => s.points.length >= minTakeoffPoints(item.type));
  await inUndoStep(null, async (step) => {
    for (const { points, holes } of usable) {
      const isArea = item.type === 'area';
      await postTakeoffInstance(step, {
        item_id: item.id,
        geometry: isArea && holes.length ? { points, holes } : { points },
        quantity: isArea ? netAreaFeet(points, holes) : polylineLengthFeet(points),
        perimeter: isArea ? polygonPerimeterFeet(points) : null,
      });
    }
  });
}

function describeCopySelection(shapes) {
  return shapes.length > 1 ? `these ${shapes.length} selected pieces` : `these ${shapes[0].points.length} selected points`;
}

// Creates a whole new item (+ one instance per selected piece on this sheet)
// from what's currently selected in edit mode - a fast way to reuse a shape you've
// already traced for one item as the starting point for a different one,
// instead of tracing the same edge twice. Deliberately minimal (name/type/
// color only, no properties/formula, and no folder picker - it just lands in
// the remembered default folder) - the new item can be edited normally
// afterward if it needs those.
function openCopySelectionModal() {
  const shapes = getCopySelectionShapes().filter((s) => s.points.length >= 2);
  if (shapes.length === 0) {
    showToast('Select at least 2 points to copy.', 'error');
    return;
  }
  openModal(`
    <h2>Copy selection to new item</h2>
    <p class="muted">Creates a new take-off item from ${describeCopySelection(shapes)}, placed on this sheet.</p>
    <div class="field">
      <label>Name</label>
      <input id="copy-item-name" autocomplete="off" placeholder="e.g. Concrete Curb">
    </div>
    <div class="field">
      <label>Type</label>
      <select id="copy-item-type">
        <option value="linear">linear</option>
        <option value="perimeter">perimeter</option>
        <option value="area">area</option>
      </select>
    </div>
    <div class="field">
      <label>Color</label>
      <input type="color" id="copy-item-color" value="${nextTakeoffColor()}">
    </div>
    <p class="error" id="copy-item-error" style="display:none;"></p>
    <div class="modal-actions">
      <button type="button" id="modal-cancel">Cancel</button>
      <button class="primary" type="button" id="modal-create">Create</button>
    </div>
  `);
  document.getElementById('copy-item-name').focus();
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('modal-create').addEventListener('click', async () => {
    const name = document.getElementById('copy-item-name').value.trim();
    const type = document.getElementById('copy-item-type').value;
    const color = document.getElementById('copy-item-color').value;
    const errEl = document.getElementById('copy-item-error');
    if (!name) {
      errEl.textContent = 'Name is required.';
      errEl.style.display = 'block';
      return;
    }
    if (type === 'area' && !shapes.some((s) => s.points.length >= 3)) {
      errEl.textContent = 'Area needs at least 3 points.';
      errEl.style.display = 'block';
      return;
    }
    const createBtn = document.getElementById('modal-create');
    createBtn.disabled = true;
    try {
      const { item } = await api('POST', `/api/projects/${projectId}/take-off-items`, {
        name,
        type,
        color,
        folder_id: defaultTakeoffFolderId(),
      });
      await postCopiedShapes(item, shapes);
      closeModal();
      showToast(`Created "${name}" from the selection.`, 'success');
      await Promise.all([loadTakeoffItems(), loadSheetTakeoffInstances()]);
      renderTakeoffPane();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.style.display = 'block';
      createBtn.disabled = false;
    }
  });
}

// "Copy selection to existing item" - same trace as openCopySelectionModal,
// but instead of creating a new item, adds a new instance of the selected
// points onto an item that already exists in this project (e.g. tracing a
// curb line already outlined for the asphalt next to it). Excludes count
// items (a single-location marker has no use for a multi-point trace) and,
// if the selection is too short to close as a polygon, area items too - the
// same validation openCopySelectionModal applies when the type is fixed by
// the picked item instead of a dropdown.
function openCopySelectionToExistingModal() {
  const shapes = getCopySelectionShapes().filter((s) => s.points.length >= 2);
  if (shapes.length === 0) {
    showToast('Select at least 2 points to copy.', 'error');
    return;
  }
  const canBeArea = shapes.some((s) => s.points.length >= 3);
  const candidates = takeoffItems.filter((i) => i.type !== 'count' && (canBeArea || i.type !== 'area'));

  openModal(`
    <h2>Copy selection to existing item</h2>
    <p class="muted">Adds ${describeCopySelection(shapes)} to an item that already exists.</p>
    <input type="text" id="copy-existing-search" placeholder="Search take-offs..." autocomplete="off" style="width:100%;">
    <div class="takeoff-template-picker-list" id="copy-existing-list"></div>
    <div class="modal-actions">
      <button type="button" id="modal-cancel">Cancel</button>
    </div>
  `);
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  const searchInput = document.getElementById('copy-existing-search');
  const listEl = document.getElementById('copy-existing-list');
  searchInput.focus();

  function renderList() {
    const term = searchInput.value.trim().toLowerCase();
    const matches = term ? candidates.filter((i) => i.name.toLowerCase().includes(term)) : candidates;
    if (matches.length === 0) {
      listEl.innerHTML = `<p class="muted">${candidates.length === 0 ? 'No compatible take-off items in this project yet.' : 'No take-offs match your search.'}</p>`;
      return;
    }
    listEl.innerHTML = matches
      .map(
        (i) => `
        <button type="button" class="takeoff-template-picker-row" data-id="${i.id}">
          <span class="takeoff-color-dot" style="background:${i.color};"></span>
          <span class="takeoff-template-picker-name">${escapeHtml(i.name)}</span>
          <span class="muted">${i.type}</span>
        </button>`
      )
      .join('');
    listEl.querySelectorAll('.takeoff-template-picker-row').forEach((row) => {
      row.addEventListener('click', async () => {
        const item = candidates.find((i) => i.id === Number(row.dataset.id));
        row.disabled = true;
        try {
          await postCopiedShapes(item, shapes);
          closeModal();
          showToast(`Added to "${item.name}".`, 'success');
          await Promise.all([loadTakeoffItems(), loadSheetTakeoffInstances()]);
          renderTakeoffPane();
        } catch (err) {
          showToast(`Failed to add: ${err.message}`, 'error');
          row.disabled = false;
        }
      });
    });
  }
  searchInput.addEventListener('input', renderList);
  renderList();
}

function setupTakeoffCrosshair() {
  const wrap = document.getElementById('zoom-wrap');
  const vLine = document.getElementById('takeoff-crosshair-v');
  const hLine = document.getElementById('takeoff-crosshair-h');
  wrap.addEventListener('mousemove', (e) => {
    if (!takeoffTool && !measureTool && !(earthwork && earthwork.isArmed()) && !(alternatesController && alternatesController.isDrawing())) {
      hideTakeoffCrosshair();
      return;
    }
    // The slowed precision spot (hold middle mouse) replaces the real cursor.
    const p = precisionPos || e;
    const rect = wrap.getBoundingClientRect();
    vLine.style.left = `${p.clientX !== undefined ? p.clientX - rect.left : p.x - rect.left}px`;
    hLine.style.top = `${p.clientY !== undefined ? p.clientY - rect.top : p.y - rect.top}px`;
    vLine.style.display = '';
    hLine.style.display = '';
  });
  wrap.addEventListener('mouseleave', hideTakeoffCrosshair);
}

function hideTakeoffCrosshair() {
  document.getElementById('takeoff-crosshair-v').style.display = 'none';
  document.getElementById('takeoff-crosshair-h').style.display = 'none';
}

function persistActiveTakeoff() {
  if (activeTakeoffItemId) {
    localStorage.setItem(
      takeoffStorageKey(),
      JSON.stringify({ itemId: activeTakeoffItemId, extraIds: [...multiSelectExtraItemIds] })
    );
  } else {
    localStorage.removeItem(takeoffStorageKey());
  }
}

// Arms an item ready for a brand-new instance - shared by the pane's row
// click and the right-click context menu's "Activate Item".
function activateTakeoffItem(item) {
  if (!scaleFeetPerInch) {
    scalePrompt.open(() => activateTakeoffItem(item));
    return;
  }
  // A plain click on the already-active item is still meaningful when a
  // multi-select is in effect - it drops back down to just this one item.
  if (item.id === activeTakeoffItemId && !continuingInstanceId && multiSelectExtraItemIds.size === 0) return;
  exitTakeoffEditMode();
  if (freezeArmed) disarmFreezePane();
  clearMeasure();
  stopMeasureTool();
  if (markupsController) markupsController.forceSelectTool();
  clearTakeoffDraft();
  continuingInstanceId = null;
  continuingSeedPointCount = 0;
  subtractingIntoInstanceId = null;
  takeoffTool = item.type;
  activeTakeoffItemId = item.id;
  selectedTakeoffItemId = item.id;
  spacedCountOn = false; // spacing belongs to the item it was typed for
  multiSelectExtraItemIds = new Set();
  multiSelectExtraAssemblyIds = new Set();
  lastPlacedInstanceId = null;
  persistActiveTakeoff();
  updateTakeoffToolbar();
  renderTakeoffPane();
}

// A plain click on a pane row - selects it (highlighted row, bottom bar with
// a Start button) without arming placement, mirroring how clicking a placed
// shape on the drawing only enters edit mode rather than re-arming the tool.
function selectTakeoffItemRow(item) {
  if (item.id === selectedTakeoffItemId) return;
  selectedTakeoffItemId = item.id;
  renderTakeoffPane();
}

// Arms an assembly for box-only placement (takeoffTool === 'assembly-box') -
// mirrors activateTakeoffItem, but disarms via the same sequence
// armScaleZoneDraw already established (exit edit mode, clear measure,
// clear markup tool) since an assembly isn't a single-type placement tool.
function activateAssembly(assembly) {
  if (!scaleFeetPerInch) {
    scalePrompt.open(() => activateAssembly(assembly));
    return;
  }
  const hasAnyLink = ['area', 'top', 'bottom', 'left', 'right'].some((k) => assembly[`${k}_item_id`]);
  if (!hasAnyLink) {
    showToast('Link at least one item before drawing with this assembly.', 'error');
    return;
  }
  if (assembly.id === activeAssemblyId) return;
  deactivateTakeoff();
  exitTakeoffEditMode();
  if (freezeArmed) disarmFreezePane();
  clearMeasure();
  stopMeasureTool();
  if (markupsController) markupsController.forceSelectTool();
  clearTakeoffDraft();
  activeAssemblyId = assembly.id;
  selectedAssemblyId = assembly.id;
  selectedTakeoffItemId = null;
  takeoffTool = 'assembly-box';
  // Pin every linked item so it's visible (and thus highlightable, see
  // renderTakeoffPane's isAssemblyLinked) even before the first box places
  // any instances of it on this sheet - same reasoning as pinning a
  // just-armed plain item (see renderTakeoffPane).
  let pinnedChanged = false;
  for (const k of ['area', 'top', 'bottom', 'left', 'right']) {
    const itemId = assembly[`${k}_item_id`];
    if (itemId && !sheetPinnedItemIds.has(itemId)) {
      sheetPinnedItemIds.add(itemId);
      pinnedChanged = true;
    }
  }
  if (pinnedChanged) savePinnedTakeoffItemIds();
  updateTakeoffToolbar();
  renderTakeoffPane();
}

// A plain click on an assembly's pane row - selects without arming, mirrors
// selectTakeoffItemRow.
function selectAssemblyRow(assembly) {
  if (assembly.id === selectedAssemblyId) return;
  selectedTakeoffItemId = null;
  selectedAssemblyId = assembly.id;
  renderTakeoffPane();
}

// ---------- Assembly box placement (box-only, no point-to-point) ----------
let assemblyBoxFirstCorner = null; // set on the first of the 2 clicks, cleared on finish/Escape

function ensureAssemblyDraftLayer() {
  const svg = document.getElementById('markup-svg');
  let g = svg.querySelector('#assembly-draft-layer');
  if (!g) {
    g = measureSvgNs('g');
    g.id = 'assembly-draft-layer';
    svg.appendChild(g);
  }
  return g;
}

function redrawAssemblyDraft(livePt) {
  const g = ensureAssemblyDraftLayer();
  g.innerHTML = '';
  if (!assemblyBoxFirstCorner || !livePt) return;
  const r = rectFromCorners(assemblyBoxFirstCorner, livePt);
  const scale = zoomPan ? zoomPan.state.scale : 1;
  const assembly = takeoffAssemblies.find((a) => a.id === activeAssemblyId);
  const rect = measureSvgNs('rect');
  rect.setAttribute('x', r.x);
  rect.setAttribute('y', r.y);
  rect.setAttribute('width', r.width);
  rect.setAttribute('height', r.height);
  rect.setAttribute('fill', (assembly && assembly.area_item_id) ? 'rgba(37,99,235,0.12)' : 'none');
  rect.setAttribute('stroke', '#2563eb');
  rect.setAttribute('stroke-width', 2 / scale);
  rect.setAttribute('stroke-dasharray', `${5 / scale} ${3 / scale}`);
  g.appendChild(rect);
}

// Builds geometry/quantity/perimeter for each of the 5 slots exactly like
// any other take-off placement does (polygonAreaFeet/polygonPerimeterFeet
// for the area slot's 4-corner polygon, polylineLengthFeet for each edge's
// 2-point segment) - these already resolve scale zones internally, so
// nothing extra is needed here for that. Unlinked slots are simply skipped.
// left/right are always independent slots (can point at the same item,
// which just means that item gets two instances - no special-casing needed).
async function submitAssemblyInstances(assembly, box, step) {
  const { left, right, top, bottom } = box;
  const corners = [
    { x: left, y: top },
    { x: right, y: top },
    { x: right, y: bottom },
    { x: left, y: bottom },
  ];
  const slots = [
    { key: 'area', itemId: assembly.area_item_id, points: corners },
    { key: 'top', itemId: assembly.top_item_id, points: [{ x: left, y: top }, { x: right, y: top }] },
    { key: 'bottom', itemId: assembly.bottom_item_id, points: [{ x: left, y: bottom }, { x: right, y: bottom }] },
    { key: 'left', itemId: assembly.left_item_id, points: [{ x: left, y: top }, { x: left, y: bottom }] },
    { key: 'right', itemId: assembly.right_item_id, points: [{ x: right, y: top }, { x: right, y: bottom }] },
  ].filter((s) => s.itemId);

  if (slots.length === 0) {
    showToast('No slots linked - nothing to place.', 'error');
    return;
  }

  try {
    await inUndoStep(step, (undoStep) =>
      allSaved(
        slots.map((s) => {
          const isArea = s.key === 'area';
          const quantity = isArea ? polygonAreaFeet(s.points) : polylineLengthFeet(s.points);
          const perimeter = isArea ? polygonPerimeterFeet(s.points) : null;
          return postTakeoffInstance(undoStep, {
            item_id: s.itemId,
            geometry: { points: s.points },
            quantity,
            perimeter,
          });
        })
      )
    );
    await Promise.all([loadSheetTakeoffInstances(), loadTakeoffItems()]);
    renderTakeoffPane();
    showToast(`Placed on ${slots.length} item${slots.length === 1 ? '' : 's'}.`, 'success');
  } catch (err) {
    showToast(`Failed to save assembly placement: ${err.message}`, 'error');
  }
}

// Gated entirely on takeoffTool === 'assembly-box' (only ever set by
// activateAssembly), so this never interferes with the regular take-off/
// measure/markup listeners on the same element - registered once in init(),
// same pattern as setupScaleZoneDrawInteraction.
function setupAssemblyDrawInteraction() {
  const svg = document.getElementById('markup-svg');

  svg.addEventListener(
    'mousedown',
    (e) => {
      if (takeoffTool !== 'assembly-box' || !activeAssemblyId || e.button !== 0) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      const pt = getMeasureSvgPoint(e);
      if (!assemblyBoxFirstCorner) {
        assemblyBoxFirstCorner = pt;
        redrawAssemblyDraft(pt);
        return;
      }
      const box = rectFromCorners(assemblyBoxFirstCorner, pt);
      assemblyBoxFirstCorner = null;
      ensureAssemblyDraftLayer().innerHTML = '';
      const assembly = takeoffAssemblies.find((a) => a.id === activeAssemblyId);
      if (assembly) {
        submitAssemblyInstances(assembly, {
          left: box.x,
          top: box.y,
          right: box.x + box.width,
          bottom: box.y + box.height,
        });
      }
      // Stays armed - box mode is a continuous-placement tool, same as area
      // box mode elsewhere, so the next 2 clicks start the next box.
    },
    true
  );

  svg.addEventListener('mousemove', (e) => {
    if (takeoffTool !== 'assembly-box' || !assemblyBoxFirstCorner) return;
    redrawAssemblyDraft(getMeasureSvgPoint(e));
  });
  // Escape handling for an in-progress box lives in setupTakeoffInteraction's
  // existing takeoffTool Escape branch (registered earlier) - a separate
  // listener here would never get a chance to run first, since that one
  // already calls deactivateTakeoff() and clears takeoffTool before this
  // one's condition could even be checked.
}

// ---------- Several take-offs active at once ----------
// activeTakeoffItemId is the anchor and multiSelectExtraItemIds ride along:
// one trace is posted to every one of them.
function isTakeoffItemRunning(itemId) {
  return itemId === activeTakeoffItemId || multiSelectExtraItemIds.has(itemId);
}

// Why `item` can't run alongside what's already active (null = it can).
function cannotAddReason(item) {
  if (activeAssemblyId) return 'An assembly runs on its own.';
  if (continuingInstanceId) return '"Continue Item" extends a single shape, so nothing can run alongside it.';
  const anchor = takeoffItems.find((i) => i.id === activeTakeoffItemId);
  if (anchor && anchor.type !== item.type) {
    return `Only ${anchor.type} items can share a trace with what's active (this is a ${item.type} item).`;
  }
  return null;
}

function addExtraTakeoffItem(item) {
  multiSelectExtraItemIds.add(item.id);
  persistActiveTakeoff();
  renderTakeoffPane();
  if (takeoffPoints.length) redrawTakeoff();
}

function activeTakeoffDescription() {
  if (activeAssemblyId) {
    const assembly = takeoffAssemblies.find((a) => a.id === activeAssemblyId);
    return `"${assembly ? assembly.name : 'Assembly'}" is already active`;
  }
  if (multiSelectExtraItemIds.size > 0) return `${multiSelectExtraItemIds.size + 1} take-offs are already active`;
  const anchor = takeoffItems.find((i) => i.id === activeTakeoffItemId);
  return `"${anchor ? anchor.name : 'A take-off'}" is already active`;
}

// Resolves 'switch' | 'add' | 'cancel'. Keys are swallowed while it's up so
// Enter/Escape/Backspace can't reach the take-off underneath.
function askAlreadyActive({ switchLabel, addLabel, note }) {
  return new Promise((resolve) => {
    const backdrop = openModal(`
      <h2>${escapeHtml(activeTakeoffDescription())}</h2>
      ${note ? `<p class="muted">${escapeHtml(note)}</p>` : ''}
      <div class="takeoff-active-choices">
        ${addLabel ? `<button type="button" class="primary" data-choice="add">${escapeHtml(addLabel)}</button>` : ''}
        <button type="button" ${addLabel ? '' : 'class="primary"'} data-choice="switch">${escapeHtml(switchLabel)}</button>
        <button type="button" data-choice="cancel">Cancel</button>
      </div>
    `);
    const done = (choice) => {
      window.removeEventListener('keydown', onKey, true);
      observer.disconnect();
      if (backdrop.isConnected) closeModal();
      resolve(choice);
    };
    const onKey = (e) => {
      e.stopImmediatePropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        done('cancel');
      }
    };
    // Clicking outside the box closes it without going through a button.
    const observer = new MutationObserver(() => {
      if (!backdrop.isConnected) done('cancel');
    });
    observer.observe(document.body, { childList: true });
    window.addEventListener('keydown', onKey, true);
    backdrop.querySelectorAll('[data-choice]').forEach((b) => b.addEventListener('click', () => done(b.dataset.choice)));
    backdrop.querySelector('button').focus();
  });
}

// Every user-initiated "activate this item" goes through here, so a second
// take-off never starts without saying what happens to the first.
async function requestActivateItem(item) {
  if (!scaleFeetPerInch) {
    scalePrompt.open(() => requestActivateItem(item));
    return;
  }
  if ((!activeTakeoffItemId && !activeAssemblyId) || isTakeoffItemRunning(item.id)) {
    activateTakeoffItem(item);
    return;
  }
  const reason = cannotAddReason(item);
  const subtracting = !!subtractingIntoInstanceId;
  const choice = await askAlreadyActive({
    switchLabel: subtracting ? `Stop subtracting and switch to "${item.name}"` : `Switch to "${item.name}"`,
    addLabel: reason ? null : subtracting ? `Also add this shape to "${item.name}"` : multiSelectExtraItemIds.size ? 'Keep all active' : 'Keep both active',
    note: reason,
  });
  if (choice === 'add') addExtraTakeoffItem(item);
  else if (choice === 'switch') {
    stopTakeoff();
    activateTakeoffItem(item);
  }
}

async function requestActivateAssembly(assembly) {
  if (!scaleFeetPerInch) {
    scalePrompt.open(() => requestActivateAssembly(assembly));
    return;
  }
  if (assembly.id === activeAssemblyId) return;
  if (!activeTakeoffItemId && !activeAssemblyId) {
    activateAssembly(assembly);
    return;
  }
  if (!['area', 'top', 'bottom', 'left', 'right'].some((k) => assembly[`${k}_item_id`])) {
    showToast('Link at least one item before drawing with this assembly.', 'error');
    return;
  }
  const subtracting = !!subtractingIntoInstanceId;
  // Pairing needs Box mode; switching modes would drop a half-drawn trace.
  const canPair = subtracting && (takeoffPlacementMode === 'box' || takeoffPoints.length === 0);
  const choice = await askAlreadyActive({
    switchLabel: subtracting ? `Stop subtracting and switch to "${assembly.name}"` : `Switch to "${assembly.name}"`,
    addLabel: canPair ? `Also place "${assembly.name}" in this opening` : null,
    note: canPair && takeoffPlacementMode !== 'box' ? 'Pairing an assembly switches to Box placement.' : null,
  });
  if (choice === 'add') {
    if (takeoffPlacementMode !== 'box') setTakeoffPlacementMode('box');
    multiSelectExtraAssemblyIds.add(assembly.id);
    renderTakeoffAssembliesList();
    renderTakeoffPane();
  } else if (choice === 'switch') {
    stopTakeoff();
    activateAssembly(assembly);
  }
}

// Stops just one of the active items. Stopping the anchor hands the trace to
// the next one; stopping the only one is a normal Stop.
function stopRunningTakeoffItem(itemId) {
  if (multiSelectExtraItemIds.has(itemId)) {
    multiSelectExtraItemIds.delete(itemId);
  } else if (itemId === activeTakeoffItemId) {
    if (multiSelectExtraItemIds.size === 0) {
      stopTakeoff();
      return;
    }
    // An opening being subtracted from this item is finished first; what's
    // left running goes back to ordinary area placement.
    if (subtractingIntoInstanceId) {
      commitTakeoffDraft();
      subtractingIntoInstanceId = null;
      multiSelectExtraAssemblyIds = new Set();
    }
    const [next] = multiSelectExtraItemIds;
    multiSelectExtraItemIds.delete(next);
    activeTakeoffItemId = next;
    selectedTakeoffItemId = next;
    lastPlacedInstanceId = null;
  } else {
    return;
  }
  persistActiveTakeoff();
  updateTakeoffToolbar();
  renderTakeoffAssembliesList();
  renderTakeoffPane();
  redrawTakeoff();
}

// An item that's gone (removed/deleted) leaves the active set without saving
// anything to it.
function dropRunningTakeoffItem(itemId) {
  if (multiSelectExtraItemIds.delete(itemId)) {
    persistActiveTakeoff();
    return;
  }
  if (itemId !== activeTakeoffItemId) return;
  if (multiSelectExtraItemIds.size === 0 || subtractingIntoInstanceId) deactivateTakeoff();
  else stopRunningTakeoffItem(itemId);
}

// Shift+click in the pane - the no-questions-asked shortcut to add or remove
// an item from what's active.
function toggleMultiSelectExtraItem(item) {
  if (!activeTakeoffItemId) {
    requestActivateItem(item);
    return;
  }
  if (isTakeoffItemRunning(item.id)) {
    stopRunningTakeoffItem(item.id);
    return;
  }
  const reason = cannotAddReason(item);
  if (reason) {
    showToast(reason, 'error');
    return;
  }
  addExtraTakeoffItem(item);
}

// Shift+click on an assembly row while subtracting an area - arms that
// assembly to also get a full box placement (all its linked slots) using the
// same box the subtraction hole traces, so a masonry-wall opening can
// simultaneously carve the hole and count a window assembly from one trace
// (see finishTakeoffInstance's subtractingIntoInstanceId branch). Gated on
// Box placement mode, since an assembly's slots only make sense as real
// left/top/right/bottom edges - a freehand polygon has no such edges.
function toggleMultiSelectExtraAssembly(assembly) {
  if (!subtractingIntoInstanceId) {
    showToast('Shift+click an assembly while subtracting an area to pair it with the same trace.', 'error');
    return;
  }
  if (takeoffPlacementMode !== 'box') {
    showToast('Switch to Box placement mode to pair an assembly with a subtraction.', 'error');
    return;
  }
  if (takeoffPoints.length > 0) {
    showToast('Finish or cancel the current trace before changing selected assemblies.', 'error');
    return;
  }
  const hasAnyLink = ['area', 'top', 'bottom', 'left', 'right'].some((k) => assembly[`${k}_item_id`]);
  if (!hasAnyLink) {
    showToast('Link at least one item before pairing this assembly.', 'error');
    return;
  }
  if (multiSelectExtraAssemblyIds.has(assembly.id)) multiSelectExtraAssemblyIds.delete(assembly.id);
  else multiSelectExtraAssemblyIds.add(assembly.id);
  renderTakeoffAssembliesList();
  // The paired-count suffix on the bottom action bar (see
  // showTakeoffItemActionsBar) lives in the items pane's own render pass,
  // not this assembly list's - refresh it too so the count shows up live.
  renderTakeoffPane();
}

// "Continue Item" from the right-click menu - re-opens an already-placed
// instance as the live draft, seeded with its existing points, so the next
// clicks extend that same shape from its last point. Finishing (see
// finishTakeoffInstance) PATCHes this instance instead of creating a new one.
function continueTakeoffInstance(instance) {
  if (!scaleFeetPerInch) {
    scalePrompt.open(() => continueTakeoffInstance(instance));
    return;
  }
  exitTakeoffEditMode();
  if (freezeArmed) disarmFreezePane();
  clearMeasure();
  stopMeasureTool();
  if (markupsController) markupsController.forceSelectTool();
  takeoffTool = instance.item_type;
  activeTakeoffItemId = instance.item_id;
  multiSelectExtraItemIds = new Set();
  takeoffPoints = instance.geometry.points.map((p) => ({ ...p }));
  continuingSeedPointCount = takeoffPoints.length;
  awaitingArcThrough = false;
  arcThroughPoint = null;
  continuingInstanceId = instance.id;
  subtractingIntoInstanceId = null;
  multiSelectExtraAssemblyIds = new Set();
  lastPlacedInstanceId = null;
  persistActiveTakeoff();
  updateTakeoffToolbar();
  redrawTakeoff();
  renderTakeoffPane();
}

// "Subtract Area" from the right-click menu - arms the same area-placement
// flow as normal, but finishing (see finishTakeoffInstance) appends the
// traced points as a new hole on this instance instead of creating or
// extending an outer boundary.
function subtractFromTakeoffInstance(instance) {
  exitTakeoffEditMode();
  if (freezeArmed) disarmFreezePane();
  clearMeasure();
  stopMeasureTool();
  if (markupsController) markupsController.forceSelectTool();
  clearTakeoffDraft();
  continuingInstanceId = null;
  continuingSeedPointCount = 0;
  takeoffTool = 'area';
  activeTakeoffItemId = instance.item_id;
  multiSelectExtraItemIds = new Set();
  multiSelectExtraAssemblyIds = new Set();
  subtractingIntoInstanceId = instance.id;
  lastPlacedInstanceId = null;
  persistActiveTakeoff();
  updateTakeoffToolbar();
  renderTakeoffPane();
}

// What every Stop control does (bottom bar, pane row, right-click menu): an
// in-progress trace that already makes a valid shape is saved, then placement
// disarms. Escape and "Cancel trace" are the ways to throw a trace away.
function stopTakeoff() {
  commitTakeoffDraft();
  deactivateTakeoff();
}

function commitTakeoffDraft() {
  if (spacedCountActive() && takeoffPoints.length >= 2) finishSpacedCount([...takeoffPoints]);
  if (!takeoffTool || takeoffTool === 'count' || takeoffTool === 'assembly-box') return;
  const minPoints = takeoffTool === 'area' ? 3 : 2;
  if (takeoffPoints.length >= minPoints && takeoffPoints.length > continuingSeedPointCount) finishTakeoffInstance();
}

// Full disarm - Escape, Stop (via stopTakeoff), or switching to measure/
// markup all go through this. Draft points/holes/multi-select drop in one
// step, no two-tier clear like measure's points-only-vs-tool-off - but the
// item itself stays selected (see below) rather than vanishing, so Stop
// really only means "stop placing," not "forget what I was looking at."
function deactivateTakeoff() {
  if (!takeoffTool && !activeTakeoffItemId && !activeAssemblyId) return;
  // Stopping only disarms placement - the item (or assembly) stays selected
  // (bottom bar now offering Start again) rather than vanishing outright. A
  // second Escape with nothing armed is what fully clears the selection (see
  // the keydown handler in setupTakeoffInteraction).
  selectedTakeoffItemId = activeTakeoffItemId;
  selectedAssemblyId = activeAssemblyId || selectedAssemblyId;
  activeAssemblyId = null;
  takeoffTool = null;
  activeTakeoffItemId = null;
  multiSelectExtraItemIds = new Set();
  multiSelectExtraAssemblyIds = new Set();
  lastPlacedInstanceId = null;
  continuingInstanceId = null;
  continuingSeedPointCount = 0;
  subtractingIntoInstanceId = null;
  takeoffOmit = null; // never carry a silent "cut things out" setting into the next item
  spacedCountOn = false;
  clearTakeoffDraft();
  localStorage.removeItem(takeoffStorageKey());
  takeoffDoc().querySelectorAll('#takeoff-tool-grid .tool-btn').forEach((b) => b.classList.remove('active'));
  hideTakeoffCrosshair();
  updateTakeoffToolbar();
  renderTakeoffPane();
}

// Runs `work` as part of an undo step: the caller's, or one of its own.
async function inUndoStep(step, work) {
  const own = step ? null : takeoffHistory.begin();
  try {
    return await work(step || own);
  } finally {
    if (own) own.done();
  }
}

// Every new instance goes through here so Undo knows about it.
async function postTakeoffInstance(step, body) {
  const { instance } = await api('POST', `/api/projects/${projectId}/sheets/${sheetId}/take-off-instances`, body);
  step.add({ kind: 'create', id: instance.id, itemId: instance.item_id });
  return instance;
}

// Waits for every request even when one fails, so the ones that did save are
// all in the undo step.
async function allSaved(promises) {
  const results = await Promise.allSettled(promises);
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
  return results.map((r) => r.value);
}

async function submitTakeoffInstance(itemId, points, quantity, perimeter, holes, step) {
  try {
    const instance = await inUndoStep(step, (s) =>
      postTakeoffInstance(s, {
        item_id: itemId,
        geometry: holes && holes.length ? { points, holes } : { points },
        quantity,
        perimeter: perimeter ?? null,
      })
    );
    lastPlacedInstanceId = instance.id;
    await Promise.all([loadSheetTakeoffInstances(), loadTakeoffItems()]);
    renderTakeoffPane();
  } catch (err) {
    showToast(`Failed to save take-off: ${err.message}`, 'error');
  }
}

// Multi-select placement (see multiSelectExtraItemIds) - the exact same
// geometry/quantity POSTed once per selected item, since raw geometry is
// identical regardless of which item's formula later converts it. Backspace
// undo only reaches the last of the batch (lastPlacedInstanceId is single-
// valued) - a known, minor limitation, not worth an array of "last placed"
// ids just for this one edge case.
async function submitTakeoffInstances(itemIds, points, quantity, perimeter, holes, step) {
  try {
    const instances = await inUndoStep(step, (s) =>
      allSaved(
        itemIds.map((itemId) =>
          postTakeoffInstance(s, {
            item_id: itemId,
            geometry: holes && holes.length ? { points, holes } : { points },
            quantity,
            perimeter: perimeter ?? null,
          })
        )
      )
    );
    lastPlacedInstanceId = instances[instances.length - 1].id;
    await Promise.all([loadSheetTakeoffInstances(), loadTakeoffItems()]);
    renderTakeoffPane();
    showToast(`Placed on ${itemIds.length} items.`, 'success');
  } catch (err) {
    showToast(`Failed to save take-off: ${err.message}`, 'error');
  }
}

// Shared by the point/segment editor (applyTakeoffEditGeometry) and
// "Continue Item" finishing an extended draft - both update an existing
// instance's geometry+quantity rather than creating a new row.
// The only way an instance is changed in place, so Undo knows about it.
async function patchWithUndo(step, id, body) {
  const { instance, previous } = await api('PATCH', `/api/take-off-instances/${id}`, body);
  const { geometry, quantity, perimeter, item_id } = instance;
  step.add({ kind: 'update', id, before: previous, after: { geometry, quantity, perimeter, item_id } });
}

async function patchTakeoffInstance(id, points, quantity, holes, perimeter, step) {
  try {
    const geometry = holes && holes.length ? { points, holes } : { points };
    await inUndoStep(step, (s) => patchWithUndo(s, id, { geometry, quantity, perimeter: perimeter ?? null }));
    await Promise.all([loadSheetTakeoffInstances(), loadTakeoffItems()]);
    return true;
  } catch (err) {
    showToast(`Failed to save take-off: ${err.message}`, 'error');
    return false;
  }
}

// The naming modal already ran before the tool was armed (see
// setupTakeoffTools), so activeTakeoffItemId is always set by the time a
// measurement is actually being placed - this just records the instance.
// If continuingInstanceId is set ("Continue Item" from the right-click
// menu), this extends that existing instance instead of creating a new one.
// Holes for a new area shape under the current Omit setting - [] when Omit is
// off or nothing overlaps. The item being placed can be omitted from itself
// on purpose (e.g. separate carpet rooms kept as their own shapes for
// perimeter/base quantities, so none of them double-count shared ground).
function omitHolesFor(points) {
  if (!takeoffOmit) return [];
  const geometries = sheetTakeoffInstances
    .filter((i) => i.item_type === 'area' && takeoffOmit.has(i.item_id))
    .map((i) => i.geometry);
  try {
    const holes = computeOmitHoles(points, geometries);
    if (holes.length) {
      const sf = holes.reduce((sum, h) => sum + polygonAreaFeet(h), 0);
      showToast(`Omitted ${sf.toFixed(1)} SF (${holes.length} ${holes.length === 1 ? 'area' : 'areas'}).`, 'success');
    }
    return holes;
  } catch (err) {
    showToast(`Omit failed, placed without cutting anything out: ${err.message}`, 'error');
    return [];
  }
}

// Omit picker - "all area take-offs", or specific items that already have
// area instances on this sheet (the only ones with geometry to cut out).
function openTakeoffOmitModal() {
  const byItem = new Map();
  for (const i of sheetTakeoffInstances) {
    if (i.item_type !== 'area') continue;
    const entry = byItem.get(i.item_id) || { name: i.item_name, count: 0 };
    entry.count++;
    byItem.set(i.item_id, entry);
  }
  const isChecked = (id) => !!takeoffOmit && takeoffOmit.has(id);
  openModal(`
    <h2>Omit from new area take-offs</h2>
    <p class="muted">Anything already placed on this drawing that overlaps the area you trace next is cut out of it automatically. This includes the item you're tracing, if you pick it.</p>
    <button type="button" id="omit-toggle-all" style="margin-bottom:8px;">Select all</button>
    <div id="omit-item-list" style="max-height:260px; overflow:auto;">
      ${
        byItem.size === 0
          ? '<p class="muted">No area take-offs on this drawing yet.</p>'
          : [...byItem.entries()]
              .map(
                ([id, e]) => `<label style="display:block; padding:4px 0;">
        <input type="checkbox" class="omit-item" value="${id}"${isChecked(id) ? ' checked' : ''}> ${escapeHtml(e.name)}
        <span class="muted">(${e.count} on this drawing)</span></label>`
              )
              .join('')
      }
    </div>
    <div class="modal-actions">
      <button type="button" id="modal-cancel">Cancel</button>
      <button type="button" id="omit-off">Turn off</button>
      <button class="primary" type="button" id="modal-apply">Apply</button>
    </div>
  `);
  const itemBoxes = [...document.querySelectorAll('.omit-item')];
  // One button flips between "check every box" and "clear every box".
  const toggleAllBtn = document.getElementById('omit-toggle-all');
  const syncToggleAll = () => {
    toggleAllBtn.textContent = itemBoxes.length && itemBoxes.every((b) => b.checked) ? 'Select none' : 'Select all';
    toggleAllBtn.disabled = itemBoxes.length === 0;
  };
  toggleAllBtn.addEventListener('click', () => {
    const check = !itemBoxes.every((b) => b.checked);
    itemBoxes.forEach((b) => (b.checked = check));
    syncToggleAll();
  });
  itemBoxes.forEach((b) => b.addEventListener('change', syncToggleAll));
  syncToggleAll();
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('omit-off').addEventListener('click', () => {
    takeoffOmit = null;
    closeModal();
    updateTakeoffToolbar();
  });
  document.getElementById('modal-apply').addEventListener('click', () => {
    const picked = itemBoxes.filter((b) => b.checked).map((b) => Number(b.value));
    takeoffOmit = picked.length ? new Set(picked) : null;
    closeModal();
    updateTakeoffToolbar();
  });
}

function finishTakeoffInstance() {
  const points = [...takeoffPoints];
  clearTakeoffDraft();

  // "Subtract Area" - the traced points become a new hole on the target
  // instance rather than a new instance or an extension of its outer bounds.
  // Stays armed for further holes on the same instance (a user cutting out
  // several openings at once shouldn't have to re-open the context menu
  // each time) until they explicitly Stop the item.
  if (subtractingIntoInstanceId) {
    const id = subtractingIntoInstanceId;
    const target = sheetTakeoffInstances.find((i) => i.id === id);
    const step = takeoffHistory.begin();
    const saves = [];
    if (target) {
      const holes = [...(target.geometry.holes || []), points];
      const quantity = netAreaFeet(target.geometry.points, holes);
      // The outer boundary is untouched by subtracting a hole, so its
      // perimeter doesn't change - carry the existing value through as-is.
      saves.push(
        patchTakeoffInstance(id, target.geometry.points, quantity, holes, target.perimeter, step).then((ok) => {
          if (ok) renderTakeoffPane();
        })
      );
    }
    // Shift-selected extra items (see toggleMultiSelectExtraItem) don't get
    // a hole - subtraction only makes sense against the one target instance -
    // they get the identical traced shape added as a brand-new area instance
    // instead, so "carve this opening out of A" and "count this same opening
    // as new area for B" happen from a single trace.
    if (multiSelectExtraItemIds.size > 0) {
      saves.push(
        submitTakeoffInstances([...multiSelectExtraItemIds], points, polygonAreaFeet(points), polygonPerimeterFeet(points), undefined, step)
      );
    }
    // Shift-selected extra assemblies (see toggleMultiSelectExtraAssembly) -
    // the same box gets submitted as a full assembly placement (all its
    // linked slots), so "carve this window out of the wall" and "count this
    // window assembly" happen from the same trace. Only reachable in Box
    // placement mode (enforced when the assembly was selected), so `points`
    // is always the 4 corners of a rectangle - bounding box == the traced
    // shape, not an approximation of a freehand polygon.
    if (multiSelectExtraAssemblyIds.size > 0) {
      const xs = points.map((p) => p.x);
      const ys = points.map((p) => p.y);
      const box = { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
      for (const assemblyId of multiSelectExtraAssemblyIds) {
        const assembly = takeoffAssemblies.find((a) => a.id === assemblyId);
        if (assembly) saves.push(submitAssemblyInstances(assembly, box, step));
      }
    }
    Promise.allSettled(saves).then(() => step.done());
    return;
  }

  if (continuingInstanceId) {
    const id = continuingInstanceId;
    continuingInstanceId = null;
    continuingSeedPointCount = 0;
    // Preserve any existing holes when the outer boundary is extended -
    // the net area still needs to subtract them, not just the new outline.
    const target = sheetTakeoffInstances.find((i) => i.id === id);
    const holes = target && target.geometry.holes;
    const quantity = takeoffTool === 'area' ? netAreaFeet(points, holes) : polylineLengthFeet(points);
    const perimeter = takeoffTool === 'area' ? polygonPerimeterFeet(points) : null;
    patchTakeoffInstance(id, points, quantity, holes, perimeter).then((ok) => {
      if (ok) renderTakeoffPane();
    });
  } else {
    const holes = takeoffTool === 'area' ? omitHolesFor(points) : [];
    const quantity = takeoffTool === 'area' ? netAreaFeet(points, holes) : polylineLengthFeet(points);
    const perimeter = takeoffTool === 'area' ? polygonPerimeterFeet(points) : null;
    if (multiSelectExtraItemIds.size > 0) {
      submitTakeoffInstances([activeTakeoffItemId, ...multiSelectExtraItemIds], points, quantity, perimeter, holes);
    } else {
      submitTakeoffInstance(activeTakeoffItemId, points, quantity, perimeter, holes);
    }
  }
}

async function undoLastTakeoffPlacement() {
  if (!lastPlacedInstanceId) return;
  const id = lastPlacedInstanceId;
  lastPlacedInstanceId = null;
  await deleteTakeoffInstance(id);
}

function setupTakeoffInteraction() {
  const svg = document.getElementById('markup-svg');
  // True once a press-and-drag has started a linear/perimeter run; the click
  // fired by releasing the button then ends it (see the press handlers below).
  let dragDrawActive = false;
  // Capture phase, same reasoning as measure's listener - an existing markup
  // hit-area would otherwise swallow the click via stopPropagation() first.
  svg.addEventListener(
    'click',
    (e) => {
      if (!takeoffTool) return;
      // Assembly box placement is handled entirely by its own dedicated
      // mousedown listener (setupAssemblyDrawInteraction) - takeoffTool is
      // truthy while it's armed, so without this explicit exclusion this
      // generic click handler would ALSO process the same click (it only
      // recognizes 'linear'/'perimeter'/'area'/'count', so an unrecognized
      // 'assembly-box' value falls through into the general point-tracing
      // path below, silently accumulating stray points into takeoffPoints
      // and drawing them as a connecting dashed line across every box drawn).
      if (takeoffTool === 'assembly-box') return;
      e.stopPropagation();
      let pt = getMeasureSvgPoint(e);
      let pointSnapped = false;
      if (snapToPointsEnabled) {
        const nearby = findNearbyTakeoffSnapPoint(pt);
        if (nearby) {
          pt = { x: nearby.x, y: nearby.y };
          pointSnapped = true;
        }
      }

      // Arc mode (armed by pressing "A" - see the keydown handler below):
      // the next click is a point the curve passes through, and the one
      // after that is where it ends. No angle-snap here - a curve is
      // inherently not orthogonal.
      if (awaitingArcThrough) {
        awaitingArcThrough = false;
        arcThroughPoint = pt;
        redrawTakeoff();
        return;
      }
      if (arcThroughPoint) {
        const start = takeoffPoints[takeoffPoints.length - 1];
        const arc = arcPointsThrough(start, arcThroughPoint, pt);
        arcThroughPoint = null;
        // A segmented spaced count along a curve is done the moment the curve is.
        if (spacedCountActive() && !spacedCountContinuous) {
          redrawTakeoff();
          finishSpacedCount([...takeoffPoints, ...arc]);
          return;
        }
        pushDraftPoints(...arc);
        redrawTakeoff();
        // A curved "linear" take-off is still just a start and an end -
        // the arc supplies both in one motion, so finish immediately,
        // same as the always-exactly-2-points case below.
        if (takeoffTool === 'linear' && !continuingInstanceId) finishTakeoffInstance();
        return;
      }

      // Spaced line: first click (or the press that starts a drag) is one end.
      // Segmented, the next click is the other. Continuous, clicks keep adding
      // to the run until a double-click / click on the last point (or Enter).
      if (spacedCountActive()) {
        if (!spacedCountFeet) {
          showToast('Type a spacing first, e.g. 12" or 1\'-3".', 'error');
          document.getElementById('takeoff-spacing-input').focus();
          return;
        }
        if (takeoffPoints.length > 0) pt = computeTakeoffPreviewPoint(getMeasureSvgPoint(e), e);
        if (takeoffPoints.length > 0 && !spacedCountContinuous) {
          finishSpacedCount([takeoffPoints[0], pt]);
          return;
        }
        if (takeoffPoints.length >= 2) {
          const last = takeoffPoints[takeoffPoints.length - 1];
          const scale = zoomPan ? zoomPan.state.scale : 1;
          const dist = Math.hypot(pt.x - last.x, pt.y - last.y);
          const isDoubleClick = Date.now() - takeoffLastPointClickTime < 400 && dist < 40 / scale;
          if (dist < 6 / scale || isDoubleClick) {
            finishSpacedCount([...takeoffPoints]);
            return;
          }
        }
        takeoffLastPointClickTime = Date.now();
        pushDraftPoints(pt);
        redrawTakeoff();
        return;
      }

      // One click = one instance (quantity always 1) - no multi-point draft,
      // stays armed immediately for the next count.
      if (takeoffTool === 'count') {
        if (multiSelectExtraItemIds.size > 0) {
          submitTakeoffInstances([activeTakeoffItemId, ...multiSelectExtraItemIds], [pt], 1);
        } else {
          submitTakeoffInstance(activeTakeoffItemId, [pt], 1);
        }
        return;
      }

      // Shift locks the new point to 0/45/90/... relative to the last
      // placed point - nothing to snap against for the very first point.
      // axisLockPinned inverts the relationship: snap by default, Shift
      // temporarily releases it - see the bottom take-off toolbar.
      const inBoxPlacement = takeoffPlacementMode === 'box' && takeoffTool === 'area' && !continuingInstanceId;
      const wantsSnap = axisLockPinned ? !e.shiftKey : e.shiftKey;
      if (wantsSnap && takeoffPoints.length > 0 && !inBoxPlacement && !pointSnapped) {
        pt = snapToAngle(takeoffPoints[takeoffPoints.length - 1], pt);
      }

      // Box mode: 2 clicks (opposite corners) generate a rectangle instead of
      // point-by-point tracing. Only meaningful for a fresh area boundary or
      // a fresh subtraction hole - "Continue Item" always uses point-by-point,
      // since a box has no clear meaning when extending an existing shape.
      if (takeoffPlacementMode === 'box' && takeoffTool === 'area' && !continuingInstanceId) {
        if (takeoffPoints.length === 0) {
          pushDraftPoints(pt);
          redrawTakeoff();
          return;
        }
        takeoffPoints = boxCorners(takeoffPoints[0], pt);
        finishTakeoffInstance();
        return;
      }

      // Released a press-and-drag (see linePress below): the start point is
      // already down, so the release point ends the run - same as double-
      // clicking it. (A linear take-off finishes at 2 points just below.)
      if (dragDrawActive) {
        dragDrawActive = false;
        if (takeoffTool === 'perimeter' && takeoffPoints.length === 1) {
          const scale = zoomPan ? zoomPan.state.scale : 1;
          const start = takeoffPoints[0];
          if (Math.hypot(pt.x - start.x, pt.y - start.y) < 2 / scale) return; // released where it started - keep the start, carry on clicking
          pushDraftPoints(pt);
          redrawTakeoff();
          finishTakeoffInstance();
          return;
        }
      }

      // A fresh linear instance is always exactly 2 clicks; a linear
      // instance being extended via "Continue Item" already starts with 2+
      // seeded points, so it behaves like perimeter/area instead - keep
      // accumulating until the general close-to-last-point/Enter finish
      // below fires.
      if (takeoffTool === 'linear' && !continuingInstanceId) {
        pushDraftPoints(pt);
        redrawTakeoff();
        if (takeoffPoints.length === 2) finishTakeoffInstance();
        return;
      }

      // See continuingSeedPointCount's comment - while continuing, this
      // can't fire until a point has actually been placed past the seeded
      // ones, or the very first extension click (naturally right next to
      // the original endpoint) would silently finish the draft instead of
      // extending it.
      const minTracePoints = takeoffTool === 'area' ? 3 : 2;
      if (takeoffPoints.length >= minTracePoints && takeoffPoints.length > continuingSeedPointCount) {
        const last = takeoffPoints[takeoffPoints.length - 1];
        const scale = zoomPan ? zoomPan.state.scale : 1;
        const dist = Math.hypot(pt.x - last.x, pt.y - last.y);
        // A real double-click (two clicks fired in quick succession, roughly
        // the same spot) should also close the shape, even when the second
        // click drifts past the tight pixel radius above - mouse/trackpad
        // jitter between the two clicks of a fast double-click routinely
        // exceeds a few screen pixels, which was making "double-click to
        // stop" unreliable.
        const isDoubleClickFinish = Date.now() - takeoffLastPointClickTime < 400 && dist < 40 / scale;
        if (dist < 6 / scale || isDoubleClickFinish) {
          finishTakeoffInstance();
          return;
        }
      }
      takeoffLastPointClickTime = Date.now();
      pushDraftPoints(pt);
      redrawTakeoff();
    },
    true
  );

  // Shared by the mouse preview below and the touch hold-preview further
  // down, so both show exactly the same snapped position the eventual click
  // will actually place - factored out rather than duplicated so they can't
  // drift out of sync with each other.
  function computeTakeoffPreviewPoint(pt, e) {
    let pointSnapped = false;
    if (snapToPointsEnabled) {
      const nearby = findNearbyTakeoffSnapPoint(pt);
      if (nearby) {
        pt = { x: nearby.x, y: nearby.y };
        pointSnapped = true;
      }
    }
    const inBoxPlacement = takeoffPlacementMode === 'box' && takeoffTool === 'area' && !continuingInstanceId;
    const wantsSnap = axisLockPinned ? !e.shiftKey : e.shiftKey;
    if (wantsSnap && !inBoxPlacement && !awaitingArcThrough && !arcThroughPoint && !pointSnapped) {
      pt = snapToAngle(takeoffPoints[takeoffPoints.length - 1], pt);
    }
    return pt;
  }

  // Press-and-drag for a spaced line: once the mouse moves with the button
  // down, the press spot becomes the start; the click fired on release ends it.
  let spacedPress = null;
  svg.addEventListener('mousedown', (e) => {
    spacedPress =
      e.button === 0 && spacedCountActive() && spacedCountFeet && takeoffPoints.length === 0
        ? { x: e.clientX, y: e.clientY, pt: getMeasureSvgPoint(e) }
        : null;
  });
  window.addEventListener('mouseup', () => {
    spacedPress = null;
  });
  svg.addEventListener('mousemove', (e) => {
    if (!spacedPress || takeoffPoints.length > 0) return;
    if (Math.hypot(e.clientX - spacedPress.x, e.clientY - spacedPress.y) <= 6) return;
    const nearby = snapToPointsEnabled && findNearbyTakeoffSnapPoint(spacedPress.pt);
    pushDraftPoints(nearby ? { x: nearby.x, y: nearby.y } : spacedPress.pt);
  });

  // Press-and-drag for a linear / perimeter run, as an alternative to
  // click-click: once the mouse moves with the button down, the press spot
  // becomes the start, and releasing ends the run at the release point.
  let linePress = null;
  svg.addEventListener('mousedown', (e) => {
    linePress =
      e.button === 0 &&
      !e.ctrlKey &&
      !e.metaKey &&
      (takeoffTool === 'linear' || takeoffTool === 'perimeter') &&
      !spacedCountActive() &&
      !continuingInstanceId &&
      !awaitingArcThrough &&
      !arcThroughPoint &&
      takeoffPoints.length === 0
        ? { x: e.clientX, y: e.clientY, pt: getMeasureSvgPoint(e) }
        : null;
  });
  window.addEventListener('mouseup', () => {
    linePress = null;
    // The release's click fires right after this; clear the flag once it's had its chance.
    setTimeout(() => {
      dragDrawActive = false;
    }, 0);
  });
  svg.addEventListener('mousemove', (e) => {
    if (!linePress || takeoffPoints.length > 0) return;
    if (Math.hypot(e.clientX - linePress.x, e.clientY - linePress.y) <= 6) return;
    const nearby = snapToPointsEnabled && findNearbyTakeoffSnapPoint(linePress.pt);
    pushDraftPoints(nearby ? { x: nearby.x, y: nearby.y } : linePress.pt);
    dragDrawActive = true;
    linePress = null;
  });

  svg.addEventListener('mousemove', (e) => {
    if (!takeoffTool || takeoffPoints.length === 0) return;
    const pt = computeTakeoffPreviewPoint(getMeasureSvgPoint(e), e);
    redrawTakeoff(pt);
  });

  // Touch-only precision aid: iPad has no live mousemove preview (a touch
  // doesn't generate one until it lifts), and a fingertip covers the exact
  // spot you're trying to place a point on. Holding still for TAKEOFF_HOLD_MS
  // instead of tapping immediately brings up the corner magnifier and keeps
  // it (plus the normal rubber-band preview) tracking the finger live, so
  // you can slide into position before lifting.
  //
  // Committing the point on release can't just rely on iOS's normal
  // tap->click synthesis the way a quick tap does - that synthesis is
  // suppressed once a touch has actually moved, which is exactly what
  // happens every time this feature's drag-to-adjust is used. So once the
  // hold has engaged, touchend explicitly preventDefaults (killing whatever
  // native synthesis might otherwise fire, avoiding a double-placement) and
  // dispatches its own synthetic click at the final position instead -
  // reusing the click handler above completely unchanged rather than
  // duplicating its placement logic.
  const TAKEOFF_HOLD_MS = 300;
  let takeoffHoldTimer = null;
  let takeoffHoldActive = false;

  svg.addEventListener(
    'touchstart',
    (e) => {
      takeoffHoldActive = false;
      clearTimeout(takeoffHoldTimer);
      if (!takeoffTool || takeoffTool === 'assembly-box' || e.touches.length !== 1) return;
      takeoffHoldTimer = setTimeout(() => {
        takeoffHoldActive = true;
        const pt = takeoffPoints.length > 0 ? computeTakeoffPreviewPoint(getMeasureSvgPoint(e), e) : getMeasureSvgPoint(e);
        magnifierLens.showAtCorner(pt);
        if (takeoffPoints.length > 0) redrawTakeoff(pt);
      }, TAKEOFF_HOLD_MS);
    },
    { passive: true }
  );
  svg.addEventListener(
    'touchmove',
    (e) => {
      if (!takeoffHoldActive || e.touches.length !== 1) return;
      const pt = takeoffPoints.length > 0 ? computeTakeoffPreviewPoint(getMeasureSvgPoint(e), e) : getMeasureSvgPoint(e);
      magnifierLens.updateCorner(pt);
      if (takeoffPoints.length > 0) redrawTakeoff(pt);
    },
    { passive: true }
  );
  svg.addEventListener(
    'touchend',
    (e) => {
      clearTimeout(takeoffHoldTimer);
      if (!takeoffHoldActive) return; // quick tap - untouched native click synthesis places it, same as always
      takeoffHoldActive = false;
      magnifierLens.hideCorner();
      e.preventDefault();
      const t = e.changedTouches && e.changedTouches[0];
      if (t) {
        svg.dispatchEvent(new MouseEvent('click', { clientX: t.clientX, clientY: t.clientY, bubbles: true, cancelable: true }));
      }
    },
    { passive: false }
  );
  svg.addEventListener('touchcancel', () => {
    clearTimeout(takeoffHoldTimer);
    if (takeoffHoldActive) magnifierLens.hideCorner();
    takeoffHoldActive = false;
  });

  document.addEventListener('keydown', (e) => {
    // A fresh linear take-off is always exactly 2 clicks (finished
    // automatically, see the click handler above), so Enter has nothing to
    // do there - but a linear instance being extended via "Continue Item"
    // behaves like perimeter/area (accumulates points), so Enter should
    // still finish it same as those.
    if (e.key === 'Enter' && spacedCountActive()) {
      if (takeoffPoints.length >= 2) finishSpacedCount([...takeoffPoints]);
    } else if (e.key === 'Enter' && takeoffTool && (takeoffTool !== 'linear' || continuingInstanceId) && takeoffPoints.length >= 3) {
      finishTakeoffInstance();
    }

    // P/B switch between Point-to-point and Box, mirroring the segmented
    // control in the bottom toolbar - which only exists for Area, so the keys
    // only do anything there. P is also the freeze-pane shortcut, but that
    // one stays out of the way whenever a take-off tool is armed (see
    // setupFreezePaneTool), so the two never both fire.
    if (takeoffTool === 'area' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const mode = e.key === 'p' || e.key === 'P' ? 'points' : e.key === 'b' || e.key === 'B' ? 'box' : null;
      const tag = (document.activeElement && document.activeElement.tagName) || '';
      if (mode && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
        e.preventDefault();
        // Re-pressing the current mode's key is a no-op rather than a
        // draft-clearing "switch" - a stray keystroke shouldn't wipe a trace.
        if (mode !== takeoffPlacementMode) setTakeoffPlacementMode(mode);
        return;
      }
    }

    if ((e.key === 'a' || e.key === 'A') && takeoffTool) {
      const tag = (document.activeElement && document.activeElement.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA') return; // don't hijack typing elsewhere
      // Arcs need a real "from" point already placed, don't apply to one-click
      // counts (nothing to curve - spaced-line counts do), and box mode already has its own
      // 2-click shortcut for the one shape it draws (a rectangle).
      if (takeoffTool === 'count' && !spacedCountActive()) return;
      if (takeoffPlacementMode === 'box' && takeoffTool === 'area' && !continuingInstanceId) return;
      if (takeoffPoints.length === 0) return;
      e.preventDefault();
      awaitingArcThrough = true;
      arcThroughPoint = null;
      showToast('Click a point on the curve, then click where it ends.');
    }

    if (e.key === 'Escape' && takeoffTool) {
      // Back out of an in-progress arc first - Escape shouldn't nuke an
      // otherwise-fine draft just because the user changed their mind about
      // the curve. Same reasoning for an assembly box mid-draw (first corner
      // placed, second not yet clicked) - a stray first click shouldn't
      // disarm the whole assembly.
      if (awaitingArcThrough || arcThroughPoint) {
        awaitingArcThrough = false;
        arcThroughPoint = null;
        redrawTakeoff();
        return;
      }
      if (takeoffTool === 'assembly-box' && assemblyBoxFirstCorner) {
        assemblyBoxFirstCorner = null;
        ensureAssemblyDraftLayer().innerHTML = '';
        return;
      }
      deactivateTakeoff();
    } else if (e.key === 'Escape' && (selectedTakeoffItemId || selectedAssemblyId)) {
      // Nothing armed - just a pane row selected (see selectTakeoffItemRow/
      // selectAssemblyRow). Escape clears that too, same as it fully disarms
      // an active placement above, so it always means "back out completely"
      // either way.
      selectedTakeoffItemId = null;
      selectedAssemblyId = null;
      renderTakeoffPane();
    }

    if (e.key === 'Backspace' && takeoffTool) {
      // Ignore Backspace while an actual text field has focus (e.g. the
      // naming modal's name input) - it should delete text there, not undo.
      const tag = (document.activeElement && document.activeElement.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      e.preventDefault();
      if (arcThroughPoint) {
        arcThroughPoint = null;
        awaitingArcThrough = true; // back one step, not all the way out
        redrawTakeoff();
      } else if (awaitingArcThrough) {
        awaitingArcThrough = false;
        redrawTakeoff();
      } else if (spacedCountActive()) {
        // Take back the last click of a draft, otherwise undo the whole last run.
        if (!undoDraftStep()) undoTakeoff();
      } else if (takeoffTool === 'count') {
        undoLastTakeoffPlacement(); // no draft points to pop - undo the last submitted count instance instead
      } else if (takeoffPoints.length > 0) {
        takeoffPoints.pop();
        redrawTakeoff();
      }
    }
  });
}

function nextTakeoffColor() {
  // Golden-angle hue rotation, not a fixed palette - stays maximally spread
  // (never hard-repeats) at "50 or more" items, where a ~20-color fixed
  // palette would start visibly reusing colors.
  const hue = (takeoffItems.length * 137.508) % 360;
  return hslToHex(hue, 65, 45);
}

// For templates set to "random color": tries a handful of random hues and
// keeps the one furthest from the colors already used by this project's
// items, so a random pick doesn't land on a near-duplicate.
function hexToHue(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!m) return null;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), d = max - Math.min(r, g, b);
  if (d === 0) return null;
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h *= 60;
  return h < 0 ? h + 360 : h;
}
function randomTakeoffColor() {
  const used = takeoffItems.map((i) => hexToHue(i.color)).filter((h) => h !== null);
  let best = Math.random() * 360;
  let bestGap = -1;
  for (let i = 0; i < 12; i++) {
    const hue = Math.random() * 360;
    const gap = used.length ? Math.min(...used.map((u) => Math.min(Math.abs(u - hue), 360 - Math.abs(u - hue)))) : 360;
    if (gap > bestGap) {
      best = hue;
      bestGap = gap;
    }
  }
  return hslToHex(best, 65, 45);
}

function hslToHex(h, s, l) {
  s /= 100;
  l /= 100;
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const toHex = (x) =>
    Math.round(255 * x)
      .toString(16)
      .padStart(2, '0');
  return `#${toHex(f(0))}${toHex(f(8))}${toHex(f(4))}`;
}

// prefill (optional, used by "From Template"): { name, color, shape,
// properties, formula, outputLabel, colorRule } - pre-populates everything including
// the Advanced section, which starts expanded whenever there's anything to
// show there (existing properties/formula, or arriving from a template).
function openTakeoffNamingModal(type, onDone, prefill) {
  const isCount = type === 'count';
  let selectedShape = isCount ? (prefill && prefill.shape) || 'square' : null;
  openModal(`
    <h2>New take-off item</h2>
    <div class="field">
      <label>Name</label>
      <input id="takeoff-name" autocomplete="off" placeholder="e.g. 2x4 top plate, or [Width] x [Height] Footing">
      <div class="takeoff-name-preview muted" id="takeoff-name-preview" style="display:none;"></div>
    </div>
    <div class="field">
      <label>Color</label>
      <input type="color" id="takeoff-color" value="${prefill ? prefill.color : nextTakeoffColor()}">
    </div>
    ${
      isCount
        ? `<div class="field">
             <label>Shape</label>
             <div class="icon-tool-grid" id="takeoff-shape-grid"></div>
           </div>`
        : ''
    }
    <div id="takeoff-advanced-root"></div>
    <p class="error" id="takeoff-name-error" style="display:none;"></p>
    <div class="modal-actions">
      <button type="button" id="modal-cancel">Cancel</button>
      <button class="primary" type="button" id="modal-create">Create</button>
    </div>
  `);
  document.getElementById('takeoff-name').value = (prefill && prefill.name) || '';
  document.getElementById('takeoff-name').focus();

  const advancedRoot = document.getElementById('takeoff-advanced-root');
  const advanced = setupAdvancedFields(advancedRoot, {
    properties: prefill ? prefill.properties : [],
    formula: prefill ? prefill.formula : '',
    outputLabel: prefill ? prefill.outputLabel : '',
    expanded: !!prefill && (!!prefill.formula || (prefill.properties && prefill.properties.length > 0)),
    folders: takeoffFoldersCache || [],
    folderId: defaultTakeoffFolderId(),
    onCreateFolder: createTakeoffFolder,
    nestedFolders: true,
  });
  wireNamePreview(document.getElementById('takeoff-name'), document.getElementById('takeoff-name-preview'), advancedRoot, advanced);
  const ruleColor = bindRuleColor({
    colorInput: document.getElementById('takeoff-color'),
    rule: prefill && prefill.colorRule,
    advanced,
    advancedRoot,
  });

  // "Save as template" is specific to this one modal (not part of the
  // shared setupAdvancedFields component, which also backs the edit and
  // template modals where it wouldn't make sense) - appended directly into
  // the Advanced body it just rendered, rather than sitting outside it as
  // its own always-visible section.
  const advancedBody = advancedRoot.querySelector('#ta-body');
  const saveTemplateLabel = document.createElement('label');
  saveTemplateLabel.className = 'permission-option';
  saveTemplateLabel.innerHTML = `<input type="checkbox" id="takeoff-save-template"><span><b>Save as reusable template</b></span>`;
  advancedBody.appendChild(saveTemplateLabel);

  if (isCount) {
    const shapeGrid = document.getElementById('takeoff-shape-grid');
    for (const shape of Object.keys(TAKEOFF_SHAPE_ICONS)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tool-btn tool-icon-btn' + (shape === selectedShape ? ' active' : '');
      btn.title = shape;
      btn.innerHTML = TAKEOFF_SHAPE_ICONS[shape];
      btn.addEventListener('click', () => {
        selectedShape = shape;
        shapeGrid.querySelectorAll('.tool-btn').forEach((b) => b.classList.toggle('active', b.title === shape));
      });
      shapeGrid.appendChild(btn);
    }
  }

  document.getElementById('modal-cancel').addEventListener('click', () => {
    closeModal();
    onDone(null);
  });
  document.getElementById('modal-create').addEventListener('click', async () => {
    const rawName = document.getElementById('takeoff-name').value.trim();
    const color = document.getElementById('takeoff-color').value;
    const errEl = document.getElementById('takeoff-name-error');
    if (!rawName) {
      errEl.textContent = 'Name is required.';
      errEl.style.display = 'block';
      return;
    }
    if (!(await advanced.commitPendingFolder())) return; // folder typed but not yet added
    const advancedResult = advanced.validate();
    if (!advancedResult.ok) return; // setupAdvancedFields already shows its own inline error
    const { properties, formula, outputLabel, folderId } = advanced.getValue();
    // The actual item gets [Property] placeholders resolved to real values
    // ("2 x 2.5 Footing"); a template saved alongside it keeps the literal
    // bracket syntax so it stays reusable next time with different values.
    const name = resolveTakeoffName(rawName, properties);
    const saveAsTemplate = document.getElementById('takeoff-save-template').checked;

    const createBtn = document.getElementById('modal-create');
    createBtn.disabled = true;
    try {
      const { item } = await api('POST', `/api/projects/${projectId}/take-off-items`, {
        name,
        type,
        color,
        color_rule: ruleColor.getRule(),
        shape: selectedShape,
        properties,
        formula: formula || null,
        output_label: outputLabel || null,
        folder_id: folderId,
        source_item_id: (prefill && prefill.sourceItemId) || null,
      });
      setDefaultTakeoffFolderId(projectId, folderId);
      // Also catches a server still running pre-Compare code, which would
      // otherwise silently drop the link.
      if (prefill && prefill.sourceItemId && !item.source_item_id) {
        showToast("Item created, but it couldn't be linked to the original, so it won't show in Compare.", 'error');
      }
      if (saveAsTemplate) {
        try {
          await api('POST', '/api/take-off-templates', {
            name: rawName,
            type,
            color,
            color_rule: ruleColor.getRule(),
            shape: selectedShape,
            properties,
            formula: formula || null,
            output_label: outputLabel || null,
          });
        } catch (templateErr) {
          showToast(`Item created, but saving the template failed: ${templateErr.message}`, 'error');
        }
      }
      closeModal();
      onDone(item);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.style.display = 'block';
      createBtn.disabled = false;
    }
  });
}

// Edits an already-created item's name/color/properties/formula - type and
// shape are locked per item (same as takeoffs.html's edit modal always
// enforced for name/color) since every placed instance already assumes one
// unit of measure. Changing properties/formula here reflows every display
// of this item's total immediately (see computeTakeoffOutput) - no need to
// touch any already-placed geometry.
// An item's area fill opacity (null/undefined = the default look, 0.15).
function takeoffFillOpacity(value) {
  return String(value == null ? 0.15 : value);
}

function openTakeoffEditModal(item) {
  openModal(`
    <h2>Edit take-off item</h2>
    <div class="field">
      <label>Name</label>
      <input id="takeoff-edit-name" autocomplete="off">
      <div class="takeoff-name-preview muted" id="takeoff-edit-name-preview" style="display:none;"></div>
    </div>
    <div class="field">
      <label>Color</label>
      <div class="takeoff-color-row">
        <input type="color" id="takeoff-edit-color">
        <div class="takeoff-opacity-wrap" id="takeoff-edit-opacity-wrap" ${item.type === 'area' ? '' : 'hidden'}>
          <span class="muted">Fill opacity</span>
          <input type="range" id="takeoff-edit-opacity" min="5" max="100" step="5" title="How solid this item's area fill is on the drawing">
          <span id="takeoff-edit-opacity-val" class="muted"></span>
        </div>
      </div>
    </div>
    <div id="takeoff-edit-advanced-root"></div>
    <p class="error" id="takeoff-edit-error" style="display:none;"></p>
    <div class="modal-actions">
      <button type="button" id="modal-cancel">Cancel</button>
      <button class="primary" type="button" id="modal-save">Save</button>
    </div>
  `);
  document.getElementById('takeoff-edit-name').value = item.name;
  document.getElementById('takeoff-edit-color').value = item.color;
  const opacityEl = document.getElementById('takeoff-edit-opacity');
  const opacityValEl = document.getElementById('takeoff-edit-opacity-val');
  let opacityTouched = false;
  opacityEl.value = Math.round(Number(takeoffFillOpacity(item.fill_opacity)) * 100);
  opacityValEl.textContent = `${opacityEl.value}%`;
  opacityEl.addEventListener('input', () => {
    opacityTouched = true;
    opacityValEl.textContent = `${opacityEl.value}%`;
  });

  const editAdvancedRoot = document.getElementById('takeoff-edit-advanced-root');
  const advanced = setupAdvancedFields(editAdvancedRoot, {
    properties: parseTakeoffProperties(item.properties),
    formula: item.formula || '',
    outputLabel: item.output_label || '',
    folders: takeoffFoldersCache || [],
    folderId: item.folder_id,
    onCreateFolder: createTakeoffFolder,
    nestedFolders: true,
  });
  wireNamePreview(document.getElementById('takeoff-edit-name'), document.getElementById('takeoff-edit-name-preview'), editAdvancedRoot, advanced);
  const ruleColor = bindRuleColor({
    colorInput: document.getElementById('takeoff-edit-color'),
    rule: item.color_rule,
    advanced,
    advancedRoot: editAdvancedRoot,
  });

  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('modal-save').addEventListener('click', async () => {
    if (!(await advanced.commitPendingFolder())) return;
    const advancedResult = advanced.validate();
    if (!advancedResult.ok) return;
    const { properties, formula, outputLabel, folderId } = advanced.getValue();
    const saveBtn = document.getElementById('modal-save');
    saveBtn.disabled = true;
    try {
      await api('PATCH', `/api/projects/${projectId}/take-off-items/${item.id}`, {
        name: resolveTakeoffName(document.getElementById('takeoff-edit-name').value.trim(), properties),
        color: document.getElementById('takeoff-edit-color').value,
        color_rule: ruleColor.getRule(),
        ...(opacityTouched ? { fill_opacity: Number(opacityEl.value) / 100 } : {}),
        properties,
        formula: formula || null,
        output_label: outputLabel || null,
        folder_id: folderId,
      });
      // Only a real folder change counts as "assigning" - renaming an item
      // that's already in some folder shouldn't retarget where new ones go.
      if (folderId !== item.folder_id) setDefaultTakeoffFolderId(projectId, folderId);
      closeModal();
      showToast('Take-off item updated.', 'success');
      // Instances on the drawing carry a copy of the item's color/name, so
      // they must be re-fetched too or the old color stays until a refresh.
      await Promise.all([loadTakeoffItems(), loadSheetTakeoffInstances()]);
      if (editingInstance && editingInstance.item_id === item.id) {
        const fresh = sheetTakeoffInstances.find((i) => i.id === editingInstance.id);
        if (fresh) {
          editingInstance.item_color = fresh.item_color;
          editingInstance.item_fill_opacity = fresh.item_fill_opacity;
          editingInstance.item_name = fresh.item_name;
        }
        renderTakeoffEditOverlay();
      }
      renderTakeoffPane();
    } catch (err) {
      const errEl = document.getElementById('takeoff-edit-error');
      errEl.textContent = err.message;
      errEl.style.display = 'block';
      saveBtn.disabled = false;
    }
  });
}

// Shared by the 4 tool buttons and the "From Template" picker - both end
// with a freshly-POSTed item that should immediately arm for placement.
function armNewlyCreatedTakeoffItem(item, type) {
  if (!item) return; // cancelled - nothing armed
  if (freezeArmed) disarmFreezePane();
  takeoffItems.push({ ...item, total_quantity: 0, instance_count: 0 });
  if (activeTakeoffItemId || activeAssemblyId) {
    // Pinned so it stays listed even if the answer is Cancel.
    sheetPinnedItemIds.add(item.id);
    savePinnedTakeoffItemIds();
    renderTakeoffPane();
    requestActivateItem(takeoffItems[takeoffItems.length - 1]);
    return;
  }
  takeoffTool = type;
  activeTakeoffItemId = item.id;
  multiSelectExtraItemIds = new Set();
  multiSelectExtraAssemblyIds = new Set();
  lastPlacedInstanceId = null;
  persistActiveTakeoff();
  updateTakeoffToolbar();
  renderTakeoffPane();
}

// "From Existing" - continues an item already on this job (same
// activateTakeoffItem used when clicking a pane row - including ones already
// on this sheet, so Shift+A > Existing can resume any of them), or pulls one in
// from a different job as a starting point. Take-off items are
// project-scoped in the schema (see takeoffItems.routes.js), so a
// cross-project pick can never literally be the same row - it goes through
// the same pre-filled review modal "From Template" uses, then creates a
// brand-new item here.
// The project list is fetched once per page load and reused across opens of
// this modal; each *project's* item list (when you pick one from the
// dropdown) is cached only for this one open, since re-opening later should
// see anything created in the meantime.
let takeoffOtherProjectsCache = null;
async function openExistingItemPickerModal() {
  const sameProjectCandidates = takeoffItems;

  if (!takeoffOtherProjectsCache) {
    try {
      const { projects } = await api('GET', '/api/projects');
      takeoffOtherProjectsCache = projects;
    } catch (err) {
      takeoffOtherProjectsCache = [];
    }
  }
  const otherProjects = takeoffOtherProjectsCache.filter((p) => p.id !== Number(projectId));

  openModal(`
    <h2>Continue an existing take-off</h2>
    <div class="field">
      <label>Project</label>
      <select id="existing-picker-project">
        <option value="this">This project</option>
        <option value="all">All projects...</option>
        ${otherProjects.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join('')}
      </select>
    </div>
    <input type="text" id="existing-picker-search" placeholder="Search take-offs..." autocomplete="off" style="width:100%;">
    <div class="takeoff-template-picker-list" id="existing-picker-list"></div>
    <div class="modal-actions">
      <button type="button" id="modal-cancel">Cancel</button>
    </div>
  `);
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  const searchInput = document.getElementById('existing-picker-search');
  const listEl = document.getElementById('existing-picker-list');
  const projectSelect = document.getElementById('existing-picker-project');
  searchInput.focus();

  // Items from another project, keyed by that project's id - populated on
  // demand the first time it's selected in the dropdown.
  const otherProjectItemsCache = new Map();
  let searchDebounce = null;

  function selectExistingItem(item) {
    closeModal();
    if (item.project_id === Number(projectId)) {
      requestActivateItem(item);
      return;
    }
    const borrow = () =>
      openTakeoffNamingModal(item.type, (created) => armNewlyCreatedTakeoffItem(created, item.type), {
        name: item.name,
        color: item.color,
        shape: item.shape,
        properties: parseTakeoffProperties(item.properties),
        formula: item.formula || '',
        outputLabel: item.output_label || '',
        colorRule: parseColorRule(item.color_rule),
        sourceItemId: item.id,
      });
    const alreadyBorrowed = takeoffItems.filter((i) => i.source_item_id === item.id);
    if (alreadyBorrowed.length) openAlreadyBorrowedModal(item, alreadyBorrowed, borrow);
    else borrow();
  }

  function renderRows(items, { showProject } = {}) {
    if (items.length === 0) {
      listEl.innerHTML = '<p class="muted">No take-offs match your search.</p>';
      return;
    }
    listEl.innerHTML = items
      .map(
        (i) => `
        <button type="button" class="takeoff-template-picker-row" data-id="${i.id}" data-project-id="${i.project_id}">
          <span class="takeoff-color-dot" style="background:${i.color};"></span>
          <span class="takeoff-template-picker-name">${escapeHtml(i.name)}</span>
          ${showProject ? `<span class="muted">${escapeHtml(i.project_name || '')}</span>` : ''}
          <span class="muted">${i.type === 'count' ? `count (${i.shape})` : i.type}</span>
        </button>`
      )
      .join('');
    listEl.querySelectorAll('.takeoff-template-picker-row').forEach((row) => {
      row.addEventListener('click', () => {
        const item = items.find((i) => i.id === Number(row.dataset.id) && i.project_id === Number(row.dataset.projectId));
        if (item) selectExistingItem(item);
      });
    });
  }

  async function renderList() {
    const term = searchInput.value.trim().toLowerCase();
    const scope = projectSelect.value;

    if (scope === 'this') {
      const matches = term ? sameProjectCandidates.filter((i) => i.name.toLowerCase().includes(term)) : sameProjectCandidates;
      if (matches.length === 0 && !term && sameProjectCandidates.length === 0) {
        listEl.innerHTML = '<p class="muted">This project has no take-off items yet.</p>';
        return;
      }
      renderRows(matches);
      return;
    }

    if (scope === 'all') {
      if (!term) {
        listEl.innerHTML = '<p class="muted">Type to search take-off items across every job.</p>';
        return;
      }
      listEl.innerHTML = '<p class="muted">Searching...</p>';
      try {
        const { items } = await api('GET', `/api/take-off-items/search?q=${encodeURIComponent(term)}`);
        // Stale-response guard - a slower earlier request finishing after a
        // faster later one (or after the user switched away from "All
        // projects") would otherwise clobber a newer, already-rendered result.
        if (searchInput.value.trim().toLowerCase() !== term || projectSelect.value !== 'all') return;
        renderRows(items, { showProject: true });
      } catch (err) {
        listEl.innerHTML = `<p class="error">Search failed: ${escapeHtml(err.message)}</p>`;
      }
      return;
    }

    // A specific other project, chosen by id.
    const otherProjectId = Number(scope);
    if (!otherProjectItemsCache.has(otherProjectId)) {
      listEl.innerHTML = '<p class="muted">Loading...</p>';
      try {
        const { items } = await api('GET', `/api/projects/${otherProjectId}/take-off-items`);
        otherProjectItemsCache.set(otherProjectId, items);
      } catch (err) {
        listEl.innerHTML = `<p class="error">Failed to load: ${escapeHtml(err.message)}</p>`;
        return;
      }
      if (projectSelect.value !== scope) return; // switched again while this was in flight
    }
    const projectName = otherProjects.find((p) => p.id === otherProjectId)?.name || '';
    const items = otherProjectItemsCache.get(otherProjectId).map((i) => ({ ...i, project_name: projectName }));
    const matches = term ? items.filter((i) => i.name.toLowerCase().includes(term)) : items;
    renderRows(matches, { showProject: true });
  }

  searchInput.addEventListener('input', () => {
    clearTimeout(searchDebounce);
    // Only the cross-all-projects search actually hits the network per
    // keystroke - same-project and single-other-project filtering is plain
    // client-side array filtering over data already in hand, same as before.
    searchDebounce = setTimeout(renderList, projectSelect.value === 'all' ? 250 : 0);
  });
  projectSelect.addEventListener('change', renderList);
  renderList();
}

// Picking an original this project already has a copy of: continue one of
// those, or deliberately make another (Compare adds them together).
function openAlreadyBorrowedModal(original, copies, onCreateAnother) {
  openModal(`
    <h2>Already in this project</h2>
    <p>You've already borrowed "${escapeHtml(original.name)}". Continue ${copies.length === 1 ? 'that item' : 'one of those items'}, or create another. Compare adds their quantities together.</p>
    <div class="takeoff-template-picker-list">
      ${copies
        .map(
          (c) => `
        <button type="button" class="takeoff-template-picker-row" data-id="${c.id}">
          <span class="takeoff-color-dot" style="background:${c.color};"></span>
          <span class="takeoff-template-picker-name">${escapeHtml(c.name)}</span>
          <span class="muted">Continue</span>
        </button>`
        )
        .join('')}
    </div>
    <div class="modal-actions">
      <button type="button" id="modal-cancel">Cancel</button>
      <button type="button" id="modal-create-another">Create another</button>
    </div>
  `);
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('modal-create-another').addEventListener('click', () => {
    closeModal();
    onCreateAnother();
  });
  document.querySelectorAll('.takeoff-template-picker-row[data-id]').forEach((row) => {
    row.addEventListener('click', () => {
      closeModal();
      requestActivateItem(copies.find((c) => c.id === Number(row.dataset.id)));
    });
  });
}

// "From Template" - fetches the global template library once per pane
// session, shows a search box over the list, and clicking one opens the
// exact same creation modal used by the 4 tool buttons, just pre-filled
// (name/color/shape/properties/formula/output label) with Advanced already
// expanded so the user can review/adjust property values (e.g. this
// specific wall's actual height) before creating.
// Folders - project-scoped (unlike the global template cache above), so the
// cache key is implicitly this page's own project. Refetched (not just
// appended to) after creating one so every open modal on this page picks up
// the new list next time it's opened.
let takeoffFoldersCache = null;
async function loadTakeoffFolders() {
  try {
    const { folders } = await api('GET', `/api/projects/${projectId}/take-off-folders`);
    takeoffFoldersCache = folders;
    return folders;
  } catch (err) {
    // Offline, older/unrestarted server, or forbidden - the folder picker
    // just won't have options this session. Must never throw here: this is
    // awaited from setupTakeoffTools() during page init, and an uncaught
    // rejection there aborts the rest of init() - i.e. the whole sheet
    // fails to load over a feature as minor as folder organization.
    return takeoffFoldersCache || [];
  }
}
// Folder new items land in unless the user picks otherwise - the last one
// they assigned a take-off to (see takeoffDefaultFolder.js).
function defaultTakeoffFolderId() {
  return getDefaultTakeoffFolderId(projectId, takeoffFoldersCache);
}
async function createTakeoffFolder(name, parentFolderId = null) {
  try {
    const { folder } = await api('POST', `/api/projects/${projectId}/take-off-folders`, { name, parent_folder_id: parentFolderId });
    await loadTakeoffFolders();
    return folder;
  } catch (err) {
    showToast(`Failed to create folder: ${err.message}`, 'error');
    return null;
  }
}

let takeoffTemplatesCache = null;
async function openTemplatePickerModal() {
  if (!takeoffTemplatesCache) {
    try {
      const { templates } = await api('GET', '/api/take-off-templates');
      takeoffTemplatesCache = templates;
    } catch (err) {
      showToast(`Failed to load templates: ${err.message}`, 'error');
      return;
    }
  }

  openModal(`
    <h2>Start from a template</h2>
    <input type="text" id="template-picker-search" placeholder="Search templates..." autocomplete="off" style="width:100%;">
    <div class="takeoff-template-picker-list" id="template-picker-list"></div>
    <div class="modal-actions">
      <button type="button" id="modal-cancel">Cancel</button>
    </div>
  `);
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  const searchInput = document.getElementById('template-picker-search');
  const listEl = document.getElementById('template-picker-list');
  searchInput.focus();

  function renderList() {
    const term = searchInput.value.trim().toLowerCase();
    const matches = term ? takeoffTemplatesCache.filter((t) => t.name.toLowerCase().includes(term)) : takeoffTemplatesCache;
    if (matches.length === 0) {
      listEl.innerHTML = `<p class="muted">${takeoffTemplatesCache.length === 0 ? 'No templates yet - create one from the Take-offs page.' : 'No templates match your search.'}</p>`;
      return;
    }
    listEl.innerHTML = matches
      .map(
        (t) => `
        <button type="button" class="takeoff-template-picker-row" data-id="${t.id}">
          <span class="takeoff-color-dot" style="${templateSwatchStyle(t)}"></span>
          <span class="takeoff-template-picker-name">${escapeHtml(t.name)}</span>
          <span class="muted">${t.type === 'count' ? `count (${t.shape})` : t.type}</span>
        </button>`
      )
      .join('');
    listEl.querySelectorAll('.takeoff-template-picker-row').forEach((row) => {
      row.addEventListener('click', () => {
        const template = takeoffTemplatesCache.find((t) => t.id === Number(row.dataset.id));
        closeModal();
        openTakeoffNamingModal(template.type, (item) => armNewlyCreatedTakeoffItem(item, template.type), {
          name: template.name,
          color: template.random_color ? randomTakeoffColor() : template.color,
          shape: template.shape,
          properties: parseTakeoffProperties(template.properties),
          formula: template.formula || '',
          outputLabel: template.output_label || '',
          colorRule: parseColorRule(template.color_rule),
        });
      });
    });
  }
  searchInput.addEventListener('input', renderList);
  renderList();
}

// ---------- Assembly picker (From Assembly... button) ----------
function openAssemblyPickerModal() {
  openModal(`
    <h2>From Assembly</h2>
    <div class="takeoff-template-picker-list" id="assembly-picker-list"></div>
    <div class="modal-actions">
      <button type="button" id="modal-cancel">Cancel</button>
      <button type="button" class="primary" id="assembly-picker-new-btn">+ New from template...</button>
    </div>
  `);
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('assembly-picker-new-btn').addEventListener('click', () => {
    closeModal();
    openAssemblyTemplatePickerModal();
  });

  const listEl = document.getElementById('assembly-picker-list');
  if (takeoffAssemblies.length === 0) {
    listEl.innerHTML = '<p class="muted">No assemblies in this project yet - create one from a template.</p>';
    return;
  }
  listEl.innerHTML = takeoffAssemblies
    .map((a) => {
      const linkedCount = ['area', 'top', 'bottom', 'left', 'right'].filter((k) => a[`${k}_item_id`]).length;
      return `
      <button type="button" class="takeoff-template-picker-row" data-id="${a.id}">
        <span class="takeoff-template-picker-name">${escapeHtml(a.name)}</span>
        <span class="muted">${linkedCount}/5 linked</span>
      </button>`;
    })
    .join('');
  listEl.querySelectorAll('.takeoff-template-picker-row').forEach((row) => {
    row.addEventListener('click', () => {
      const assembly = takeoffAssemblies.find((a) => a.id === Number(row.dataset.id));
      closeModal();
      requestActivateAssembly(assembly);
    });
  });
}

// "+ New from template" - fetches the global assembly-template library once
// per pane session (mirrors takeoffTemplatesCache), picking one creates a
// new project-scoped assembly (blank links) and immediately opens the links
// modal so it's ready to arm right away.
// Creates a brand-new global assembly template (name + the 5 slots' default
// labels, never linked to real items - see take_off_assembly_templates).
// Reopens the picker afterward so the new template is immediately usable.
function openAssemblyTemplateFormModal() {
  const defaults = { area: 'Area', top: 'Head', bottom: 'Sill', left: 'Left Jamb', right: 'Right Jamb' };
  openModal(`
    <h2>New assembly template</h2>
    <div class="field">
      <label>Name</label>
      <input id="assembly-template-name" autocomplete="off" placeholder="e.g. Window">
    </div>
    ${Object.entries(defaults)
      .map(
        ([key, label]) => `
      <div class="field">
        <label>${key === 'area' ? 'Area slot label' : `${key[0].toUpperCase()}${key.slice(1)} slot label`}</label>
        <input id="assembly-template-${key}-label" autocomplete="off" value="${label}">
      </div>`
      )
      .join('')}
    <p class="error" id="assembly-template-error" style="display:none;"></p>
    <div class="modal-actions">
      <button type="button" id="modal-cancel">Cancel</button>
      <button type="button" class="primary" id="modal-create">Create</button>
    </div>
  `);
  document.getElementById('assembly-template-name').focus();
  document.getElementById('modal-cancel').addEventListener('click', () => {
    closeModal();
    openAssemblyTemplatePickerModal();
  });
  document.getElementById('modal-create').addEventListener('click', async () => {
    const name = document.getElementById('assembly-template-name').value.trim();
    const errEl = document.getElementById('assembly-template-error');
    if (!name) {
      errEl.textContent = 'Name is required.';
      errEl.style.display = 'block';
      return;
    }
    const body = { name };
    for (const key of Object.keys(defaults)) {
      body[`${key}_label`] = document.getElementById(`assembly-template-${key}-label`).value.trim() || defaults[key];
    }
    const createBtn = document.getElementById('modal-create');
    createBtn.disabled = true;
    try {
      await api('POST', '/api/take-off-assembly-templates', body);
      takeoffAssemblyTemplatesCache = null; // force a refetch so the new template shows up
      closeModal();
      openAssemblyTemplatePickerModal();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.style.display = 'block';
      createBtn.disabled = false;
    }
  });
}

async function openAssemblyTemplatePickerModal() {
  if (!takeoffAssemblyTemplatesCache) {
    try {
      const { templates } = await api('GET', '/api/take-off-assembly-templates');
      takeoffAssemblyTemplatesCache = templates;
    } catch (err) {
      showToast(`Failed to load assembly templates: ${err.message}`, 'error');
      return;
    }
  }

  openModal(`
    <h2>New assembly from template</h2>
    <input type="text" id="assembly-template-picker-search" placeholder="Search templates..." autocomplete="off" style="width:100%;">
    <div class="takeoff-template-picker-list" id="assembly-template-picker-list"></div>
    <div class="modal-actions">
      <button type="button" id="modal-cancel">Cancel</button>
      <button type="button" id="assembly-template-new-btn">+ New template...</button>
    </div>
  `);
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('assembly-template-new-btn').addEventListener('click', () => {
    closeModal();
    openAssemblyTemplateFormModal();
  });
  const searchInput = document.getElementById('assembly-template-picker-search');
  const listEl = document.getElementById('assembly-template-picker-list');
  searchInput.focus();

  function renderList() {
    const term = searchInput.value.trim().toLowerCase();
    const matches = term
      ? takeoffAssemblyTemplatesCache.filter((t) => t.name.toLowerCase().includes(term))
      : takeoffAssemblyTemplatesCache;
    if (matches.length === 0) {
      listEl.innerHTML = `<p class="muted">${
        takeoffAssemblyTemplatesCache.length === 0
          ? 'No assembly templates yet - create one first (name + the 5 slot labels).'
          : 'No templates match your search.'
      }</p>`;
      return;
    }
    listEl.innerHTML = matches
      .map(
        (t) => `
        <button type="button" class="takeoff-template-picker-row" data-id="${t.id}">
          <span class="takeoff-template-picker-name">${escapeHtml(t.name)}</span>
          <span class="muted">${escapeHtml(`${t.area_label} / ${t.top_label} / ${t.bottom_label} / ${t.left_label} / ${t.right_label}`)}</span>
        </button>`
      )
      .join('');
    listEl.querySelectorAll('.takeoff-template-picker-row').forEach((row) => {
      row.addEventListener('click', async () => {
        const template = takeoffAssemblyTemplatesCache.find((t) => t.id === Number(row.dataset.id));
        const name = await promptModal({ title: 'Name this assembly', message: 'Name:', defaultValue: template.name, required: true });
        if (!name || !name.trim()) return;
        closeModal();
        try {
          const { assembly } = await api('POST', `/api/projects/${projectId}/take-off-assemblies`, {
            name: name.trim(),
            template_id: template.id,
          });
          await loadTakeoffAssemblies();
          openAssemblyLinksModal(assembly);
        } catch (err) {
          showToast(`Failed to create assembly: ${err.message}`, 'error');
        }
      });
    });
  }
  searchInput.addEventListener('input', renderList);
  renderList();
}

// ---------- Assembly links modal (link each of the 5 slots to an item) ----------
const ASSEMBLY_SLOTS = [
  { key: 'area', type: 'area' },
  { key: 'top', type: 'linear' },
  { key: 'bottom', type: 'linear' },
  { key: 'left', type: 'linear' },
  { key: 'right', type: 'linear' },
];

function openAssemblyLinksModal(assembly) {
  openModal(`
    <h2>${escapeHtml(assembly.name)} - links</h2>
    <p class="muted">Link each slot to a take-off item - existing or new. Unlinked slots are simply skipped when you draw a box. Left and right jambs are always independent, so pick the same item twice when they match.</p>
    <div id="assembly-links-rows"></div>
    <p class="error" id="assembly-links-error" style="display:none;"></p>
    <div class="modal-actions">
      <button type="button" id="modal-cancel">Close</button>
      <button type="button" class="primary" id="modal-save">Save</button>
    </div>
  `);
  const rowsEl = document.getElementById('assembly-links-rows');
  rowsEl.innerHTML = ASSEMBLY_SLOTS.map(
    (s) => `
    <div class="field assembly-link-row" data-slot="${s.key}">
      <label>${escapeHtml(assembly[`${s.key}_label`])}</label>
      <div class="row" style="gap:6px;">
        <select id="assembly-link-${s.key}" style="flex:1;"></select>
        <button type="button" class="icon-btn" data-action="new-item" title="Create a new ${s.type} item">+</button>
      </div>
    </div>`
  ).join('');

  function populateSelect(slotKey, itemType, selectedId) {
    const select = document.getElementById(`assembly-link-${slotKey}`);
    const candidates = takeoffItems.filter((i) => i.type === itemType);
    select.innerHTML =
      '<option value="">Unlinked</option>' +
      candidates.map((i) => `<option value="${i.id}" ${i.id === selectedId ? 'selected' : ''}>${escapeHtml(i.name)}</option>`).join('');
  }
  for (const s of ASSEMBLY_SLOTS) {
    populateSelect(s.key, s.type, assembly[`${s.key}_item_id`]);
  }

  rowsEl.querySelectorAll('[data-action="new-item"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const slotKey = btn.closest('.assembly-link-row').dataset.slot;
      const slot = ASSEMBLY_SLOTS.find((s) => s.key === slotKey);
      closeModal();
      openTakeoffNamingModal(slot.type, async (item) => {
        if (item) {
          await loadTakeoffItems();
          assembly[`${slotKey}_item_id`] = item.id;
        }
        openAssemblyLinksModal(assembly);
      });
    });
  });

  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('modal-save').addEventListener('click', async () => {
    const body = {};
    for (const s of ASSEMBLY_SLOTS) {
      const val = document.getElementById(`assembly-link-${s.key}`).value;
      body[`${s.key}_item_id`] = val === '' ? null : Number(val);
    }
    const errEl = document.getElementById('assembly-links-error');
    const saveBtn = document.getElementById('modal-save');
    saveBtn.disabled = true;
    try {
      await api('PATCH', `/api/projects/${projectId}/take-off-assemblies/${assembly.id}`, body);
      // Relinking mid-session (while armed) only affects the *next* box
      // drawn - takeoffAssemblies is reloaded here and submitAssemblyInstances
      // always looks the assembly up fresh from that array at click time, so
      // boxes already drawn keep whatever they were placed with.
      await loadTakeoffAssemblies();
      renderTakeoffPane();
      closeModal();
      showToast('Links updated.', 'success');
    } catch (err) {
      errEl.textContent = err.message;
      errEl.style.display = 'block';
      saveBtn.disabled = false;
    }
  });
}

function groupTakeoffInstancesByItem() {
  const map = new Map();
  for (const inst of sheetTakeoffInstances) {
    if (!map.has(inst.item_id)) map.set(inst.item_id, []);
    map.get(inst.item_id).push(inst);
  }
  return map;
}

// Applies the item's output formula (if any) before formatting - see
// computeTakeoffOutput in takeoffFormula.js. Items with no formula (every
// item before this feature existed, and the common case going forward)
// format exactly as before.
function formatRawTakeoffQuantity(type, value) {
  if (type === 'area') return `${value.toLocaleString(undefined, { maximumFractionDigits: 0 })} SF`;
  if (type === 'count') return `${Math.round(value)}`;
  return `${value.toFixed(1)} ft`;
}

function formatTakeoffQuantity(item, rawValue) {
  const { value, isOutput, label } = computeTakeoffOutput(item, rawValue);
  if (isOutput) {
    const formatted = value.toLocaleString(undefined, { maximumFractionDigits: 2 });
    // The output is the headline number, but the underlying raw take-off
    // (e.g. the linear footage a wall-height multiplier was applied to) is
    // still useful to see at a glance, not just buried in an edit modal.
    const raw = formatRawTakeoffQuantity(item.type, rawValue);
    return `${label ? `${formatted} ${label}` : formatted} (${raw})`;
  }
  return formatRawTakeoffQuantity(item.type, value);
}

async function deleteTakeoffInstance(id) {
  try {
    await inUndoStep(null, async (step) => {
      const { item_id } = await api('DELETE', `/api/take-off-instances/${id}`);
      step.add({ kind: 'delete', id, itemId: item_id });
    });
    await Promise.all([loadSheetTakeoffInstances(), loadTakeoffItems()]);
    renderTakeoffPane();
  } catch (err) {
    showToast(`Failed to delete: ${err.message}`, 'error');
  }
}

async function removeTakeoffItemFromSheet(item) {
  const ok = await confirmModal({
    title: 'Remove from this sheet?',
    message: `All placed instances of "${item.name}" on this sheet will be removed. Other sheets are unaffected.`,
    confirmLabel: 'Remove',
    danger: true,
  });
  if (!ok) return;
  try {
    const { ids } = await api('DELETE', `/api/projects/${projectId}/sheets/${sheetId}/take-off-instances?item_id=${item.id}`);
    const step = takeoffHistory.begin();
    for (const id of ids) step.add({ kind: 'delete', id, itemId: item.id });
    step.done();
    dropRunningTakeoffItem(item.id);
    // Otherwise a pinned item (see sheetPinnedItemIds) would immediately
    // reappear despite "Remove from this sheet" - being armed pins it, but
    // explicitly removing it is a clearer signal than just backing out.
    if (sheetPinnedItemIds.delete(item.id)) savePinnedTakeoffItemIds();
    await Promise.all([loadSheetTakeoffInstances(), loadTakeoffItems()]);
    renderTakeoffPane();
  } catch (err) {
    showToast(`Failed to remove: ${err.message}`, 'error');
  }
}

async function performDeleteTakeoffItem(item) {
  try {
    await api('DELETE', `/api/projects/${projectId}/take-off-items/${item.id}`);
    dropRunningTakeoffItem(item.id);
    takeoffHistory.purgeItem(item.id);
    takeoffItems = takeoffItems.filter((i) => i.id !== item.id);
    await loadSheetTakeoffInstances();
    renderTakeoffPane();
  } catch (err) {
    showToast(`Failed to delete: ${err.message}`, 'error');
  }
}

async function deleteTakeoffItemFromProject(item) {
  const ok = await confirmModal({
    title: 'Delete this take-off item?',
    message: `"${item.name}" and all its placed instances across every sheet will be permanently removed.`,
    confirmLabel: 'Delete',
    danger: true,
  });
  if (!ok) return;
  await performDeleteTakeoffItem(item);
}

function renderTakeoffPane() {
  renderTakeoffAssembliesList();
  // Committed geometry must stop being clickable (edit-enabled) the instant
  // a placement tool arms, not just whenever instance data next reloads -
  // renderTakeoffPane() already runs on every arm/disarm/resume transition,
  // so it's the reliable place to keep this in sync.
  const instancesLayer = document.getElementById('takeoff-instances-layer');
  if (instancesLayer) instancesLayer.classList.toggle('edit-enabled', !takeoffTool);
  document.getElementById('zoom-wrap')?.classList.toggle('takeoff-active', !!takeoffTool);
  // #markup-svg sits on top of #zoom-wrap and covers the whole canvas, and
  // markups.js sets its own inline cursor style on it (default/crosshair
  // depending on the markup tool) - an inline style always wins over the
  // .zoom-wrap.takeoff-active CSS rule for that element, so the CSS alone
  // never actually changed the visible cursor. Set it directly here instead,
  // and clear it (rather than force 'default') when idle so markups.js's own
  // management resumes normal control.
  const markupSvg = document.getElementById('markup-svg');
  if (markupSvg) markupSvg.style.cursor = takeoffTool ? 'crosshair' : '';
  syncTakeoffOverlaySvgVisibility();

  takeoffDoc().querySelectorAll('#takeoff-tool-grid .tool-btn[data-tool]').forEach((b) => {
    b.classList.toggle('active', b.dataset.tool === takeoffTool);
  });

  // The action bar tracks activeTakeoffItemId/selectedTakeoffItemId (or the
  // assembly equivalents) directly rather than the filtered row list below -
  // a search term hiding the row shouldn't also hide the way to
  // edit/remove/delete/stop-or-start it. Armed always wins over selected,
  // and an item always wins over an assembly when somehow both are set
  // (shouldn't normally happen - activating either disarms the other).
  const activeItem = takeoffItems.find((i) => i.id === activeTakeoffItemId);
  const selectedItem = !activeItem && takeoffItems.find((i) => i.id === selectedTakeoffItemId);
  const activeAssembly = !activeItem && !selectedItem && takeoffAssemblies.find((a) => a.id === activeAssemblyId);
  const selectedAssembly =
    !activeItem && !selectedItem && !activeAssembly && takeoffAssemblies.find((a) => a.id === selectedAssemblyId);
  // Clicking an item with instances already on this sheet enters point/
  // segment edit mode instead of just selecting the row (see the row click
  // handler below) - that shouldn't cost you the Edit/Remove/Delete/Start
  // bar, it should just show it for whatever's being edited, alongside the
  // separate box/brush-select toolbar edit mode already has.
  const editingItem =
    !activeItem &&
    !selectedItem &&
    !activeAssembly &&
    !selectedAssembly &&
    editingInstance &&
    takeoffItems.find((i) => i.id === editingInstance.item_id);
  if (activeItem) showTakeoffItemActionsBar(activeItem, true);
  else if (selectedItem) showTakeoffItemActionsBar(selectedItem, false);
  else if (activeAssembly) showAssemblyActionsBar(activeAssembly, true);
  else if (selectedAssembly) showAssemblyActionsBar(selectedAssembly, false);
  else if (editingItem) showTakeoffItemActionsBar(editingItem, false);
  else hideTakeoffItemActionsBar();
  // Many call sites update renderTakeoffPane() without also calling
  // updateTakeoffToolbar() directly - folding this in here is what keeps
  // #takeoff-toolbar's own visibility (now also driven by whether there's
  // an active/selected item or assembly, not just axis-lock placement -
  // see updateTakeoffToolbar) correct everywhere, without auditing every
  // call site individually. Cheap and idempotent, safe to call redundantly.
  updateTakeoffToolbar();

  // Pin whatever just got armed so it survives Escape/Stop with zero
  // instances placed - see sheetPinnedItemIds above. An empty item created
  // (or pulled in via From Existing) specifically to be part of a later
  // multi-select take-off shouldn't disappear the moment you back out of it.
  for (const id of activeTakeoffItemId ? [activeTakeoffItemId, ...multiSelectExtraItemIds] : []) {
    if (sheetPinnedItemIds.has(id)) continue;
    sheetPinnedItemIds.add(id);
    savePinnedTakeoffItemIds();
  }

  // Just the total on this sheet per item - not a breakdown of every
  // individual placement (that level of detail lives in takeoffs.html's
  // per-item, per-sheet expand instead). The active item is shown by
  // highlighting its row (no separate banner above the list).
  const grouped = groupTakeoffInstancesByItem();
  const list = takeoffDoc().getElementById('takeoff-items-list');
  const hideAllBtn = takeoffDoc().getElementById('takeoff-hide-all-btn');
  list.innerHTML = '';
  if (takeoffItems.length === 0) {
    list.innerHTML = '<p class="muted">No take-off items yet - pick a tool above to create one.</p>';
    hideAllBtn.style.display = 'none';
    return;
  }
  // Only items actually placed on THIS sheet - a job can easily have
  // hundreds of items project-wide and nobody wants to scroll past every
  // one of them on every single drawing. The just-armed item stays visible
  // even before its first click lands (0 instances here yet, or even none
  // ever - see sheetPinnedItemIds), otherwise it would vanish from the list
  // the moment you create/select it and back out without placing anything.
  const onThisSheet = takeoffItems.filter(
    (i) => grouped.has(i.id) || i.id === activeTakeoffItemId || i.id === selectedTakeoffItemId || sheetPinnedItemIds.has(i.id)
  );
  // Hide-all's own state tracks every item on this sheet, not just the
  // search-filtered subset below - searching shouldn't change what "all"
  // means for the hide toggle.
  hideAllBtn.style.display = onThisSheet.length ? '' : 'none';
  const allHidden = onThisSheet.length > 0 && onThisSheet.every((i) => hiddenTakeoffItemIds.has(i.id));
  hideAllBtn.textContent = allHidden ? 'Unhide all' : 'Hide all';
  // Active items stay listed through a search - nothing runs out of sight.
  const visibleItems = takeoffSearchTerm
    ? onThisSheet.filter((i) => isTakeoffItemRunning(i.id) || i.name.toLowerCase().includes(takeoffSearchTerm))
    : onThisSheet;
  if (visibleItems.length === 0) {
    list.innerHTML = takeoffSearchTerm
      ? '<p class="muted">No take-off items match your search.</p>'
      : '<p class="muted">No take-offs on this drawing yet - pick a tool above, or use From Template / From Existing.</p>';
    return;
  }
  // While an assembly is armed, every item currently linked to one of its 5
  // slots gets the same "active" row treatment multi-select already gives
  // several rows at once - lets you see at a glance what a box will feed.
  const activeAssemblyForHighlight = activeAssemblyId && takeoffAssemblies.find((a) => a.id === activeAssemblyId);
  const activeAssemblyLinkedIds = activeAssemblyForHighlight
    ? new Set(['area', 'top', 'bottom', 'left', 'right'].map((k) => activeAssemblyForHighlight[`${k}_item_id`]).filter(Boolean))
    : null;
  for (const item of visibleItems) {
    const instances = grouped.get(item.id) || [];
    const sheetTotal = instances.reduce((sum, i) => sum + i.quantity, 0);
    const isArmed = item.id === activeTakeoffItemId;
    const isEditing = !!editingInstance && editingInstance.item_id === item.id;
    const isSelected = !isEditing && item.id === selectedTakeoffItemId;
    const isMultiSelected = multiSelectExtraItemIds.has(item.id);
    const isAssemblyLinked = !!activeAssemblyLinkedIds && activeAssemblyLinkedIds.has(item.id);
    const isHidden = hiddenTakeoffItemIds.has(item.id);
    const row = document.createElement('div');
    row.className =
      'takeoff-item-row' +
      (isArmed || isSelected || isEditing || isMultiSelected || isAssemblyLinked ? ' active' : '') +
      (isArmed || isMultiSelected ? ' running' : '') +
      (isHidden ? ' takeoff-hidden-item' : '');
    // Committed total as of this render, stashed on the row so the live
    // placement loop (see updateLiveTakeoffItemTotals) can overlay an
    // in-progress delta on top of it with a plain textContent write - no
    // re-grouping sheetTakeoffInstances, no re-rendering the list, on every
    // mousemove.
    row.dataset.itemId = String(item.id);
    row.dataset.sheetTotal = String(sheetTotal);
    row.innerHTML = `
      <span class="takeoff-color-dot" style="background:${item.color};"></span>
      <span class="takeoff-item-text">
        <span class="takeoff-item-name">${escapeHtml(item.name)}</span>
        <span class="takeoff-item-total muted">${formatTakeoffQuantity(item, sheetTotal)}</span>
      </span>
      ${(isSelected || isEditing || isArmed) && !isMultiSelected ? '<button type="button" class="icon-btn takeoff-row-edit-btn" data-action="edit" title="Edit properties &amp; formula">&#9998;</button>' : ''}
      ${takeoffRowRunButton(isArmed || isMultiSelected)}
      <button type="button" class="icon-btn takeoff-row-hide-btn" data-action="hide" title="${isHidden ? 'Unhide on this drawing' : 'Hide on this drawing'}">${isHidden ? EYE_OFF_SVG : '&#128065;'}</button>`;
    // A plain click behaves like clicking this item's shape on the drawing
    // itself: if it's already placed on this sheet, it enters the same
    // point/segment edit mode (points selected, the edit toolbar's Start
    // button available to arm placement - see enterTakeoffEditMode/
    // setupTakeoffEditToolbar). Nothing placed yet (or none of its
    // instances are on this sheet) falls back to just selecting the row
    // (see selectTakeoffItemRow), since there's no shape here to edit.
    // Double-click, the row's own Activate button, or the bottom bar's
    // Start button all arm placement directly either way.
    row.addEventListener('click', (e) => {
      if (e.shiftKey) {
        toggleMultiSelectExtraItem(item);
        return;
      }
      if (instances.length > 0) enterTakeoffEditMode(instances[0]);
      else selectTakeoffItemRow(item);
    });
    row.addEventListener('dblclick', () => {
      requestActivateItem(item);
    });
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showTakeoffItemContextMenu(e.clientX, e.clientY, item);
    });
    wireTakeoffRowRunButton(row, () => {
      if (isTakeoffItemRunning(item.id)) stopRunningTakeoffItem(item.id);
      else requestActivateItem(item);
    });
    const rowEditBtn = row.querySelector('.takeoff-row-edit-btn');
    if (rowEditBtn) {
      rowEditBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openTakeoffEditModal(item);
      });
      rowEditBtn.addEventListener('dblclick', (e) => e.stopPropagation());
    }
    row.querySelector('[data-action="hide"]').addEventListener('click', (e) => {
      e.stopPropagation();
      toggleHideTakeoffItem(item);
    });
    list.appendChild(row);
  }
}

// The play button on a pane row, which turns into Stop while active.
function takeoffRowRunButton(running) {
  return running
    ? '<button type="button" class="icon-btn takeoff-row-stop-btn" data-action="run" title="Stop">&#9632;</button>'
    : '<button type="button" class="icon-btn takeoff-row-activate-btn" data-action="run" title="Activate">&#9654;</button>';
}

function wireTakeoffRowRunButton(row, onPress) {
  const btn = row.querySelector('[data-action="run"]');
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    onPress();
  });
  btn.addEventListener('dblclick', (e) => e.stopPropagation());
}

// ---------- Item-actions group, inside the shared #takeoff-toolbar ----------
// #takeoff-item-actions-group's own show/hide is independent of the rest of
// #takeoff-toolbar (axis-lock/snap/box-mode) - see updateTakeoffToolbar,
// which is what actually decides whether the bar itself is visible at all.

// isArmed distinguishes actually placing (activeTakeoffItemId) from just
// having picked the row (selectedTakeoffItemId) - see renderTakeoffPane.
// Only the Stop/Start button's label and click target change; Edit/Remove/
// Delete apply to either state exactly the same way.
function showTakeoffItemActionsBar(item, isArmed) {
  const group = document.getElementById('takeoff-item-actions-group');
  // Reset the live-quantity readout's baseline on every (re)render of this
  // group - a stale number from whatever was last being traced shouldn't
  // linger after switching items until the next mousemove happens to fire.
  document.getElementById('takeoff-item-actions-live-qty').textContent = '';
  updateLiveSegmentLength(null);
  const isMulti = isArmed && multiSelectExtraItemIds.size > 0;
  document.getElementById('takeoff-item-actions-dot').style.background = item.color;
  // Edit/Remove/Delete are single-item actions - with several items combined
  // into one trace, which one they'd apply to is ambiguous, so only Stop
  // stays available until the selection narrows back down to one. A paired
  // assembly (see multiSelectExtraAssemblyIds) doesn't add that ambiguity -
  // it always places on its own linked items, never the anchor - so it only
  // needs a name-suffix, not the same button-hiding treatment.
  const assemblySuffix =
    isArmed && multiSelectExtraAssemblyIds.size > 0
      ? ` + ${multiSelectExtraAssemblyIds.size} assembl${multiSelectExtraAssemblyIds.size === 1 ? 'y' : 'ies'} paired`
      : '';
  document.getElementById('takeoff-item-actions-name').textContent = isMulti
    ? `${multiSelectExtraItemIds.size + 1} ${item.type} take-offs active${assemblySuffix}`
    : `${item.name}${assemblySuffix}`;
  const hideBtn = document.getElementById('takeoff-item-actions-hide');
  hideBtn.style.display = isMulti ? 'none' : '';
  hideBtn.textContent = hiddenTakeoffItemIds.has(item.id) ? 'Show' : 'Hide';
  hideBtn.title = hiddenTakeoffItemIds.has(item.id) ? 'Show this item on this drawing' : 'Hide this item on this drawing';
  document.getElementById('takeoff-item-actions-edit').style.display = isMulti ? 'none' : '';
  document.getElementById('takeoff-item-actions-edit').title = 'Edit properties & formula'; // reset in case showAssemblyActionsBar last changed it
  document.getElementById('takeoff-item-actions-remove').style.display = isMulti ? 'none' : '';
  document.getElementById('takeoff-item-actions-delete').style.display = isMulti ? 'none' : '';
  document.getElementById('takeoff-item-actions-stop').textContent = isArmed ? 'Stop' : 'Start';
  group.style.display = 'flex';
  updateSelectedPiecesReadout();
}

// Assemblies reuse the exact same group DOM as an item's - just a different
// populate function, since an assembly has no color/type/sheet-removal
// concept but otherwise fits the same "name + Stop-or-Start + Edit + Delete"
// shape. Edit opens the links modal instead of the item-properties modal;
// Remove doesn't apply (assemblies aren't sheet-scoped) so it's hidden.
function showAssemblyActionsBar(assembly, isArmed) {
  const group = document.getElementById('takeoff-item-actions-group');
  document.getElementById('takeoff-item-actions-live-qty').textContent = '';
  updateLiveSegmentLength(null);
  document.getElementById('takeoff-item-actions-dot').style.background = 'var(--border)';
  const linkedCount = ['area', 'top', 'bottom', 'left', 'right'].filter((k) => assembly[`${k}_item_id`]).length;
  document.getElementById('takeoff-item-actions-name').textContent = `${assembly.name} (${linkedCount}/5 linked)`;
  document.getElementById('takeoff-item-actions-hide').style.display = 'none';
  document.getElementById('takeoff-item-actions-edit').style.display = '';
  document.getElementById('takeoff-item-actions-edit').title = 'Edit links';
  document.getElementById('takeoff-item-actions-remove').style.display = 'none';
  document.getElementById('takeoff-item-actions-delete').style.display = '';
  document.getElementById('takeoff-item-actions-stop').textContent = isArmed ? 'Stop' : 'Start';
  group.style.display = 'flex';
}

function hideTakeoffItemActionsBar() {
  document.getElementById('takeoff-item-actions-group').style.display = 'none';
}

// The item a click-to-edit shape is currently showing (see enterTakeoffEditMode) -
// falls back to editingInstance.item_id when there's no separately armed/
// selected item, so the bottom bar's buttons work for that case too (see
// renderTakeoffPane's editingItem branch).
function currentBarItemId() {
  return activeTakeoffItemId || selectedTakeoffItemId || (editingInstance && editingInstance.item_id) || null;
}

function setupTakeoffItemActionsBar() {
  document.getElementById('takeoff-item-actions-stop').addEventListener('click', () => {
    // Same button, two meanings depending on state (see showTakeoffItemActionsBar):
    // armed -> Stop disarms placement; selected-only -> Start arms it.
    if (activeAssemblyId || activeTakeoffItemId) {
      stopTakeoff();
      return;
    }
    if (selectedAssemblyId) {
      const assembly = takeoffAssemblies.find((a) => a.id === selectedAssemblyId);
      if (assembly) requestActivateAssembly(assembly);
      return;
    }
    const item = takeoffItems.find((i) => i.id === currentBarItemId());
    if (item) requestActivateItem(item);
  });
  document.getElementById('takeoff-item-actions-edit').addEventListener('click', () => {
    const assembly = takeoffAssemblies.find((a) => a.id === (activeAssemblyId || selectedAssemblyId));
    if (assembly) {
      openAssemblyLinksModal(assembly);
      return;
    }
    const item = takeoffItems.find((i) => i.id === currentBarItemId());
    if (item) openTakeoffEditModal(item);
  });
  document.getElementById('takeoff-item-actions-hide').addEventListener('click', () => {
    const item = takeoffItems.find((i) => i.id === currentBarItemId());
    if (item) toggleHideTakeoffItem(item); // re-renders the pane, which refreshes this button's label
  });
  document.getElementById('takeoff-item-actions-remove').addEventListener('click', () => {
    const item = takeoffItems.find((i) => i.id === currentBarItemId());
    if (item) removeTakeoffItemFromSheet(item);
  });
  document.getElementById('takeoff-item-actions-delete').addEventListener('click', () => {
    const assembly = takeoffAssemblies.find((a) => a.id === (activeAssemblyId || selectedAssemblyId));
    if (assembly) {
      deleteAssembly(assembly);
      return;
    }
    const item = takeoffItems.find((i) => i.id === currentBarItemId());
    if (item) deleteTakeoffItemFromProject(item);
  });
}

// ---------- Right-click context menu on a pane item row ----------
// Reuses #takeoff-context-menu's id/styling (and hideTakeoffContextMenu) -
// the on-canvas geometry context menu and this one are never open at the
// same time, so sharing the element is safe.
function showTakeoffItemContextMenu(x, y, item) {
  hideTakeoffContextMenu();
  const menu = document.createElement('div');
  menu.id = 'takeoff-context-menu';
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  const isHidden = hiddenTakeoffItemIds.has(item.id);
  const actions = [
    { action: 'select-all', label: 'Select all on this drawing' },
    { action: 'edit', label: 'Edit properties & formula' },
    { action: 'hide', label: isHidden ? 'Unhide on this drawing' : 'Hide on this drawing' },
    { action: 'remove', label: 'Remove from this sheet' },
    { action: 'delete', label: 'Delete from project' },
  ];
  menu.innerHTML = actions.map((a) => `<button type="button" data-action="${a.action}">${escapeHtml(a.label)}</button>`).join('');
  const menuDoc = takeoffDoc();
  menuDoc.body.appendChild(menu);
  menu.querySelector('[data-action="select-all"]').addEventListener('click', () => {
    hideTakeoffContextMenu();
    selectAllTakeoffInstancesOfItem(item.id);
  });
  menu.querySelector('[data-action="edit"]').addEventListener('click', () => {
    hideTakeoffContextMenu();
    openTakeoffEditModal(item);
  });
  menu.querySelector('[data-action="hide"]').addEventListener('click', () => {
    hideTakeoffContextMenu();
    toggleHideTakeoffItem(item);
  });
  menu.querySelector('[data-action="remove"]').addEventListener('click', () => {
    hideTakeoffContextMenu();
    removeTakeoffItemFromSheet(item);
  });
  menu.querySelector('[data-action="delete"]').addEventListener('click', () => {
    hideTakeoffContextMenu();
    deleteTakeoffItemFromProject(item);
  });
  setTimeout(() => {
    menuDoc.addEventListener('click', hideTakeoffContextMenu, { once: true });
    menuDoc.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape') hideTakeoffContextMenu();
      },
      { once: true }
    );
  }, 0);
}

async function loadTakeoffItems() {
  try {
    const { items } = await api('GET', `/api/projects/${projectId}/take-off-items`);
    takeoffItems = items;
  } catch (err) {
    // Offline (or genuinely forbidden, in which case this is just empty -
    // syncProject() never caches take-off data for a non-take-off user
    // either, see offline-store.js) - read whatever was cached at last
    // sync instead of leaving the pane on stale in-memory state.
    takeoffItems = await getCachedTakeoffItems(projectId);
  }
  updateTakeoffTotalsReadout();
  // Totals just changed, so the whole-project alternate split did too.
  if (alternatesController) alternatesController.refreshSummary();
}

async function loadTakeoffAssemblies() {
  try {
    const { assemblies } = await api('GET', `/api/projects/${projectId}/take-off-assemblies`);
    takeoffAssemblies = assemblies;
  } catch (err) {
    takeoffAssemblies = await getCachedTakeoffAssemblies(projectId);
  }
  renderTakeoffAssembliesList();
}

function renderTakeoffAssembliesList() {
  const list = takeoffDoc().getElementById('takeoff-assemblies-list');
  if (!list) return;
  if (takeoffAssemblies.length === 0) {
    list.innerHTML = '';
    list.style.display = 'none';
    return;
  }
  list.style.display = '';
  list.innerHTML = '';
  for (const assembly of takeoffAssemblies) {
    const isArmed = assembly.id === activeAssemblyId;
    const isSelected = assembly.id === selectedAssemblyId;
    const isMultiSelected = multiSelectExtraAssemblyIds.has(assembly.id);
    const linkedCount = ['area', 'top', 'bottom', 'left', 'right'].filter((k) => assembly[`${k}_item_id`]).length;
    const row = document.createElement('div');
    row.className = 'takeoff-item-row takeoff-assembly-row' + (isArmed || isSelected || isMultiSelected ? ' active' : '');
    row.innerHTML = `
      <span class="takeoff-item-text">
        <span class="takeoff-item-name">${escapeHtml(assembly.name)}</span>
        <span class="takeoff-item-total muted">${linkedCount}/5 linked</span>
      </span>
      ${takeoffRowRunButton(isArmed || isMultiSelected)}`;
    if (isArmed || isMultiSelected) row.classList.add('running');
    row.addEventListener('click', (e) => {
      if (e.shiftKey) {
        toggleMultiSelectExtraAssembly(assembly);
        return;
      }
      selectAssemblyRow(assembly);
    });
    row.addEventListener('dblclick', () => requestActivateAssembly(assembly));
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showAssemblyContextMenu(e.clientX, e.clientY, assembly);
    });
    wireTakeoffRowRunButton(row, () => {
      if (assembly.id === activeAssemblyId) stopTakeoff();
      else if (multiSelectExtraAssemblyIds.has(assembly.id)) {
        multiSelectExtraAssemblyIds.delete(assembly.id);
        renderTakeoffAssembliesList();
        renderTakeoffPane();
      } else requestActivateAssembly(assembly);
    });
    list.appendChild(row);
  }
}

// ---------- Right-click context menu on an assembly row ----------
function showAssemblyContextMenu(x, y, assembly) {
  hideTakeoffContextMenu();
  const menu = document.createElement('div');
  menu.id = 'takeoff-context-menu';
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  const actions = [
    { action: 'edit', label: 'Edit links' },
    { action: 'rename', label: 'Rename' },
    { action: 'delete', label: 'Delete assembly' },
  ];
  menu.innerHTML = actions.map((a) => `<button type="button" data-action="${a.action}">${escapeHtml(a.label)}</button>`).join('');
  const menuDoc = takeoffDoc();
  menuDoc.body.appendChild(menu);
  menu.querySelector('[data-action="edit"]').addEventListener('click', () => {
    hideTakeoffContextMenu();
    openAssemblyLinksModal(assembly);
  });
  menu.querySelector('[data-action="rename"]').addEventListener('click', async () => {
    hideTakeoffContextMenu();
    const name = await promptModal({ title: 'Rename assembly', message: 'Name:', defaultValue: assembly.name, required: true });
    if (!name || !name.trim()) return;
    try {
      await api('PATCH', `/api/projects/${projectId}/take-off-assemblies/${assembly.id}`, { name: name.trim() });
      await loadTakeoffAssemblies();
    } catch (err) {
      showToast(`Failed to rename: ${err.message}`, 'error');
    }
  });
  menu.querySelector('[data-action="delete"]').addEventListener('click', () => {
    hideTakeoffContextMenu();
    deleteAssembly(assembly);
  });
  setTimeout(() => {
    menuDoc.addEventListener('click', hideTakeoffContextMenu, { once: true });
    menuDoc.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape') hideTakeoffContextMenu();
      },
      { once: true }
    );
  }, 0);
}

async function deleteAssembly(assembly) {
  const ok = await confirmModal({
    title: 'Delete this assembly?',
    message: `"${assembly.name}" will be removed. Items and instances it already created are not affected.`,
    confirmLabel: 'Delete',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('DELETE', `/api/projects/${projectId}/take-off-assemblies/${assembly.id}`);
    if (assembly.id === activeAssemblyId) deactivateTakeoff();
    if (assembly.id === selectedAssemblyId) selectedAssemblyId = null;
    await loadTakeoffAssemblies();
    renderTakeoffPane();
    showToast(`Deleted "${assembly.name}".`, 'success');
  } catch (err) {
    showToast(`Failed to delete: ${err.message}`, 'error');
  }
}

async function loadSheetTakeoffInstances() {
  try {
    const { instances } = await api('GET', `/api/projects/${projectId}/sheets/${sheetId}/take-off-instances`);
    sheetTakeoffInstances = instances;
  } catch (err) {
    // Offline (or forbidden) - fall back to what was cached at last sync
    // (see offline-store.js's cacheTakeoffInstances/syncProject) instead of
    // rendering nothing.
    sheetTakeoffInstances = await getCachedTakeoffInstancesForSheet(sheetId);
  }
  renderTakeoffInstances();
  updateTakeoffTotalsReadout();
}

// Moves the pane's actual #takeoff-pane-body node into a second top-level
// window (rather than cloning it) so every click handler and render
// function already wired to it keeps working with zero duplication -
// takeoffDoc() above is the only thing that needed to change. Modals,
// toasts, and the on-canvas #takeoff-toolbar stay anchored to the main
// window regardless (see shell.js) - only the list/search/tool-grid portion
// actually moves.
function openTakeoffPopout() {
  if (takeoffPopoutWin && !takeoffPopoutWin.closed) {
    takeoffPopoutWin.focus();
    return;
  }
  const win = window.open(
    '/takeoff-popout.html',
    'hammgrid-takeoff-popout',
    'width=380,height=760,resizable=yes,menubar=no,toolbar=no,location=no,status=no'
  );
  if (!win) {
    showToast('Pop-out was blocked - allow pop-ups for this site and try again.', 'error');
    return;
  }
  takeoffPopoutWin = win;
  document.getElementById('takeoff-popout-btn').classList.add('active');
  document.getElementById('takeoff-popout-placeholder').style.display = '';
  // Always wait for the popup's own 'load' - immediately after window.open()
  // returns, win.document is still the browser's placeholder document for
  // about:blank (already "complete"), not /takeoff-popout.html, so checking
  // readyState here instead would race and miss the real page.
  win.addEventListener(
    'load',
    () => {
      // The user (or a sheet switch - see the beforeunload handler below)
      // could close the popup before its own page finished loading.
      if (!takeoffPopoutWin || takeoffPopoutWin.closed) return;
      const content = win.document.getElementById('takeoff-popout-content');
      const body = document.getElementById('takeoff-pane-body');
      if (content && body) content.appendChild(body);
      win.addEventListener('beforeunload', restoreTakeoffFromPopout, { once: true });
    },
    { once: true }
  );
}

// Fires either from the popup's own beforeunload (user closed the window)
// or from the pane's "Bring back to panel" button - either way the node
// goes back where it came from and the placeholder disappears.
function restoreTakeoffFromPopout() {
  if (!takeoffPopoutWin) return;
  const win = takeoffPopoutWin;
  takeoffPopoutWin = null;
  const body = win.document.getElementById('takeoff-pane-body');
  const section = document.getElementById('section-takeoffs');
  if (body) section.appendChild(body);
  document.getElementById('takeoff-popout-placeholder').style.display = 'none';
  document.getElementById('takeoff-popout-btn').classList.remove('active');
  if (!win.closed) win.close();
  renderTakeoffPane();
}

// Shift+A: small type picker (Linear / Perimeter / Area / Count), then it
// "clicks" the matching toolbar button so the flow is identical to the normal
// new take-off path (scale check, draft clearing, naming modal). Runs in the
// capture phase so keys typed into the picker never reach the other handlers
// (plain A = arc, P = freeze pane, etc.).
// ---------- Undo / redo (take-offs on this drawing) ----------
const takeoffHistory = createTakeoffHistory({
  api: (...args) => api(...args),
  showToast,
  onChange: () => updateUndoButtons(),
  onApplied: refreshAfterTakeoffUndo,
});

async function refreshAfterTakeoffUndo() {
  const editingId = editingInstance && editingInstance.id;
  exitTakeoffEditMode();
  lastPlacedInstanceId = null;
  await Promise.all([loadSheetTakeoffInstances(), loadTakeoffItems()]);
  if (subtractingIntoInstanceId && !sheetTakeoffInstances.some((i) => i.id === subtractingIntoInstanceId)) deactivateTakeoff();
  const stillThere = editingId && !takeoffTool && sheetTakeoffInstances.find((i) => i.id === editingId);
  if (stillThere) enterTakeoffEditMode(stillThere);
  renderTakeoffPane();
}

function updateUndoButtons() {
  const undoBtn = document.getElementById('takeoff-undo-btn');
  if (!undoBtn) return;
  const midTrace = takeoffPoints.length > continuingSeedPointCount || awaitingArcThrough || !!arcThroughPoint;
  undoBtn.disabled = !midTrace && !takeoffHistory.canUndo();
  document.getElementById('takeoff-redo-btn').disabled = draftRedo.length === 0 && (midTrace || !takeoffHistory.canRedo());
}

function undoTakeoff() {
  if (takeoffTool && undoDraftStep()) return;
  // "Continue Item" with nothing added yet: let go of the shape before it changes.
  if (continuingInstanceId) deactivateTakeoff();
  takeoffHistory.undo();
}

function redoTakeoff() {
  if (takeoffTool && redoDraftStep()) return;
  if (takeoffTool && takeoffPoints.length > continuingSeedPointCount) return;
  if (continuingInstanceId) deactivateTakeoff();
  takeoffHistory.redo();
}

function setupTakeoffUndoKeys() {
  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const key = e.key.toLowerCase();
    const redo = key === 'y' || (key === 'z' && e.shiftKey);
    if (!redo && key !== 'z') return;
    const el = document.activeElement;
    if (el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName))) return;
    if (document.querySelector('.modal-backdrop')) return;
    e.preventDefault();
    if (redo) redoTakeoff();
    else undoTakeoff();
  });
}

// ---------- Topbar tools: undo, redo, find ----------
const TOPBAR_ICON = (paths) =>
  `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

function setupSheetTopbarTools() {
  const row = document.querySelector('#topbar .topbar-actions');
  if (!row) return;
  const make = (id, title, paths, onClick) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = id;
    btn.className = 'topbar-tool-btn';
    btn.title = title;
    btn.innerHTML = TOPBAR_ICON(paths);
    btn.addEventListener('click', onClick);
    return btn;
  };
  const buttons = [];
  if (canTakeoff) {
    buttons.push(
      make('takeoff-undo-btn', 'Undo take-off (Ctrl+Z)', '<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>', undoTakeoff),
      make('takeoff-redo-btn', 'Redo take-off (Ctrl+Y)', '<path d="m15 14 5-5-5-5"/><path d="M20 9H9a5 5 0 0 0 0 10h3"/>', redoTakeoff)
    );
    setupTakeoffUndoKeys();
  }
  buttons.push(make('sheet-find-btn', 'Find on this drawing (Ctrl+F)', '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>', openSheetFind));
  row.prepend(...buttons);
  updateUndoButtons();
  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'f') return;
    if (document.querySelector('.modal-backdrop')) return;
    e.preventDefault();
    if (!overlayActive) sheetFind.open();
    else openSheetFind();
  });
}

// ---------- Right-click on the drawing while a take-off is active ----------
function setupActiveTakeoffContextMenu() {
  const wrap = document.getElementById('zoom-wrap');
  wrap.addEventListener(
    'contextmenu',
    (e) => {
      if (!takeoffTool) return;
      e.preventDefault();
      e.stopPropagation();
      if (takeoffDragMoved) return; // that was a right-drag pan
      showActiveTakeoffMenu(e.clientX, e.clientY);
    },
    true
  );
}

function showActiveTakeoffMenu(x, y) {
  hideTakeoffContextMenu();
  const tracing = takeoffPoints.length > continuingSeedPointCount;
  const menu = document.createElement('div');
  menu.id = 'takeoff-context-menu';
  menu.innerHTML = `
    <button type="button" data-action="stop">Stop</button>
    ${tracing ? '<button type="button" data-action="undo">Undo last point</button><button type="button" data-action="cancel">Cancel trace</button>' : ''}`;
  document.body.appendChild(menu);
  menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - menu.offsetWidth - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - menu.offsetHeight - 4))}px`;

  // The click that dismisses the menu must not also place a point.
  const listeners = new AbortController();
  const close = () => {
    listeners.abort();
    menu.remove();
  };
  const swallow = (e) => {
    if (!menu.isConnected) return listeners.abort(); // something else removed it
    if (menu.contains(e.target)) return;
    e.stopPropagation();
    e.preventDefault();
    if (e.type === 'click') close();
  };
  const opts = { capture: true, signal: listeners.signal };
  window.addEventListener('click', swallow, opts);
  window.addEventListener(
    'mousedown',
    (e) => {
      if (e.button === 0) swallow(e);
      else if (!menu.contains(e.target)) close(); // right-button: pan, or reopen elsewhere
    },
    opts
  );
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Escape') return close();
      e.stopImmediatePropagation(); // Escape closes the menu, not the take-off
      close();
    },
    opts
  );

  const on = (action, run) =>
    menu.querySelector(`[data-action="${action}"]`)?.addEventListener('click', () => {
      close();
      run();
    });
  on('stop', stopTakeoff);
  on('undo', () => undoDraftStep());
  on('cancel', () => {
    // A cancelled "Continue Item" leaves the original shape as it was.
    if (continuingInstanceId) deactivateTakeoff();
    else clearTakeoffDraft();
  });
}

function openNewTakeoffItem(type) {
  openTakeoffNamingModal(type, (item) => armNewlyCreatedTakeoffItem(item, type));
}

function setupTakeoffTypeShortcut(grid, defs) {
  const hotkeys = { l: 'linear', p: 'perimeter', a: 'area', c: 'count' };
  const pick = (tool) => {
    closeModal();
    const btn = grid.querySelector(`[data-tool="${tool}"]`);
    if (!btn || btn.disabled) return;
    // The toolbar button toggles off when its own tool is already armed;
    // this shortcut always starts a fresh item.
    if (activeTakeoffItemId || activeAssemblyId) openNewTakeoffItem(tool);
    else btn.click();
  };
  document.addEventListener(
    'keydown',
    (e) => {
      const modePicker = document.getElementById('takeoff-mode-picker');
      if (modePicker) {
        const k = e.key.toLowerCase();
        if (e.key === 'Escape') {
          closeModal();
        } else if ((k === 'n' || k === 'e' || k === 't') && !e.ctrlKey && !e.metaKey && !e.altKey) {
          chooseMode(k);
        } else {
          return;
        }
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      const picker = document.getElementById('takeoff-type-picker');
      if (picker) {
        const idx = Number(e.key) - 1;
        const tool = defs[idx] ? defs[idx].tool : hotkeys[e.key.toLowerCase()];
        if (e.key === 'Escape') {
          closeModal();
        } else if (tool && !e.ctrlKey && !e.metaKey && !e.altKey) {
          pick(tool);
        } else {
          return;
        }
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      if (e.key !== 'A' || !e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
      const tag = (document.activeElement && document.activeElement.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (document.querySelector('.modal-backdrop')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!scaleFeetPerInch) {
        scalePrompt.open(openModePicker);
        return;
      }
      openModePicker();
    },
    true
  );

  function openModePicker() {
      const backdrop = openModal(`
        <div id="takeoff-mode-picker">
          <h2>Add take-off item</h2>
          <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;">
            <button type="button" class="tool-btn" data-mode="n" style="padding:10px;">New <span class="muted">(N)</span></button>
            <button type="button" class="tool-btn" data-mode="e" style="padding:10px;">Existing <span class="muted">(E)</span></button>
            <button type="button" class="tool-btn" data-mode="t" style="padding:10px;">Template <span class="muted">(T)</span></button>
          </div>
        </div>
      `);
      backdrop.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => chooseMode(b.dataset.mode)));
  }

  function chooseMode(mode) {
    closeModal();
    if (mode === 'e') {
      openExistingItemPickerModal();
      return;
    }
    if (mode === 't') {
      openTemplatePickerModal();
      return;
    }
    const labels = { linear: 'Linear', perimeter: 'Perimeter', area: 'Area', count: 'Count' };
    const keyFor = (tool) => Object.keys(hotkeys).find((k) => hotkeys[k] === tool).toUpperCase();
    const backdrop = openModal(`
      <div id="takeoff-type-picker">
        <h2>New take-off item</h2>
        <div class="takeoff-type-picker-list" style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
          ${defs
            .map(
              (d) =>
                `<button type="button" class="tool-btn" data-pick="${d.tool}" style="padding:10px;">${labels[d.tool]} <span class="muted">(${keyFor(d.tool)})</span></button>`
            )
            .join('')}
        </div>
      </div>
    `);
    backdrop.querySelectorAll('[data-pick]').forEach((b) => b.addEventListener('click', () => pick(b.dataset.pick)));
  }
}

// Experimental cut/fill section (see earthwork.js and docs/earthwork.md). All
// the tool's own logic lives there; this only hands it the viewer's coordinate
// helpers and keeps the other tools from being armed at the same time.
async function setupEarthwork() {
  document.getElementById('section-earthwork').style.display = '';
  earthwork = createEarthwork({
    projectId,
    sheetId,
    getSvg: () => document.getElementById('markup-svg'),
    getSvgPoint: getMeasureSvgPoint,
    getRenderScale: () => currentRenderScale,
    getZoomScale: () => (zoomPan ? zoomPan.state.scale : 1),
    getFeetPerInch: () => scaleFeetPerInch || null,
    hasScaleZones: () => scaleZones.length > 0,
    getVersionId: () => displayedVersionId,
    getSheetNumber: () => currentSheet && currentSheet.sheet_number,
    onDisarm: hideTakeoffCrosshair,
    dragMoved: () => takeoffDragMoved,
    showToast,
    promptModal,
    confirmModal,
    openModal,
    closeModal,
    onArm: () => {
      if (overlayActive) {
        showToast('Leave overlay compare to use Earthwork.', 'error');
        return false;
      }
      clearMeasure();
      stopMeasureTool();
      deactivateTakeoff();
      exitTakeoffEditMode();
      if (markupsController) markupsController.forceSelectTool();
      return true;
    },
    otherToolActive: () =>
      !!(takeoffTool || measureTool || editingInstance || (markupsController && markupsController.isToolActive())),
  });
  await earthwork.init(document.getElementById('earthwork-pane-body'));
}

async function setupTakeoffTools() {
  document.getElementById('section-takeoffs').style.display = '';
  document.getElementById('sheet-pane').classList.add('pane-wide');
  const grid = document.getElementById('takeoff-tool-grid');
  const defs = [
    { tool: 'linear', title: 'Linear take-off' },
    { tool: 'perimeter', title: 'Perimeter take-off' },
    { tool: 'area', title: 'Area take-off' },
    { tool: 'count', title: 'Count take-off' },
  ];
  for (const def of defs) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tool-btn tool-icon-btn';
    btn.dataset.tool = def.tool;
    btn.title = def.title;
    btn.innerHTML = def.tool === 'count' ? TAKEOFF_COUNT_ICON : MEASURE_ICONS[def.tool === 'linear' ? 'line' : def.tool];
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      if (!scaleFeetPerInch) {
        scalePrompt.open(() => btn.click());
        return;
      }
      // Clicking the already-armed tool turns it off. Otherwise this always
      // starts a brand-new item - resuming an existing one happens by
      // clicking its row in the pane list instead - so name/color are
      // collected up front, before any geometry is placed, not after.
      if (takeoffTool === def.tool && activeTakeoffItemId) {
        stopTakeoff();
        return;
      }
      // With something else active, leave it running while the new item is
      // named - armNewlyCreatedTakeoffItem then asks what to do with it.
      if (activeTakeoffItemId || activeAssemblyId) {
        openNewTakeoffItem(def.tool);
        return;
      }
      exitTakeoffEditMode();
      clearTakeoffDraft();
      clearMeasure();
      stopMeasureTool();
      continuingInstanceId = null;
  continuingSeedPointCount = 0;
      subtractingIntoInstanceId = null;
      if (markupsController) markupsController.forceSelectTool();
      openNewTakeoffItem(def.tool);
    });
    grid.appendChild(btn);
  }
  // Not a take-off item type (no data-tool, needs no scale): it reads a
  // schedule off the sheet instead of measuring it.
  const scheduleBtn = document.createElement('button');
  scheduleBtn.type = 'button';
  scheduleBtn.id = 'takeoff-schedule-btn';
  scheduleBtn.className = 'tool-btn tool-icon-btn';
  scheduleBtn.title = 'Schedule scanner - box a schedule to filter, count and total it';
  scheduleBtn.innerHTML = TAKEOFF_SCHEDULE_ICON;
  grid.appendChild(scheduleBtn);

  setupTakeoffTypeShortcut(grid, defs);
  setupTakeoffInteraction();
  {
    alternatesController = createAlternates({
      api,
      projectId,
      canEdit: canManage,
      getSheetId: () => sheetId,
      getPoint: getMeasureSvgPoint,
      getScale: () => (zoomPan ? zoomPan.state.scale : 1),
      toolArmed: () => !!(takeoffTool || measureTool || scaleZoneDraft),
      snapToPointsOn: () => snapToPointsEnabled,
      axisLockOn: () => axisLockPinned,
      findSnapPoint: findNearbyTakeoffSnapPoint,
      snapAngle: snapToAngle,
      // Same switches as the bottom take-off toolbar - keep its chips in step.
      setAxisLock: (on) => {
        axisLockPinned = on;
        const box = document.getElementById('takeoff-axis-lock-checkbox');
        if (box) box.checked = on;
        const chip = document.getElementById('takeoff-axis-lock-chip');
        if (chip) chip.classList.toggle('checked', on);
      },
      setSnapPoints: (on) => {
        snapToPointsEnabled = on;
        const box = document.getElementById('takeoff-snap-points-checkbox');
        if (box) box.checked = on;
        const chip = document.getElementById('takeoff-snap-points-chip');
        if (chip) chip.classList.toggle('checked', on);
      },
      disarmTools: () => {
        deactivateTakeoff();
        exitTakeoffEditMode();
        clearMeasure();
        stopMeasureTool();
        if (markupsController) markupsController.forceSelectTool();
      },
      showToast,
      promptModal,
      confirmModal,
      openModal,
      closeModal,
      escapeHtml,
    });
    alternatesController.setup();
    // Opens the floating Alternates window (add / edit / draw / hide) rather
    // than putting all of that in the already-busy pane.
    const altBtn = document.createElement('button');
    altBtn.type = 'button';
    altBtn.id = 'takeoff-alt-btn';
    altBtn.className = 'tool-btn tool-icon-btn alt-tool-btn';
    altBtn.title = 'Alternates - draw areas whose take-offs are totalled separately';
    altBtn.textContent = 'ALT';
    altBtn.addEventListener('click', () => alternatesController.toggleWindow());
    grid.appendChild(altBtn);
  }
  setupTakeoffCrosshair();
  setupTakeoffEditInteraction();
  setupTakeoffEditToolbar();
  setupTakeoffToolbar();
  setupTakeoffItemActionsBar();
  setupActiveTakeoffContextMenu();
  const scheduleTool = createScheduleTool({
    projectId,
    toggleButton: scheduleBtn,
    getSheetId: () => sheetId,
    getVersionId: () => displayedVersionId,
    getSheetNumber: () => currentSheet && currentSheet.sheet_number,
    // Until the drawing has rendered, a box can't be placed on it accurately.
    isBlocked: () => {
      if (overlayActive) return 'Leave overlay compare to box a schedule.';
      return currentPdfPage ? null : 'Wait for the drawing to finish loading.';
    },
    // While a drawing tool is in use, a click on a saved schedule's box is the tool's.
    isBusy: () =>
      !!(overlayActive || freezeArmed || takeoffTool || activeTakeoffItemId || activeAssemblyId || editingInstance || measureTool) ||
      !!(markupsController && (markupsController.isToolActive() || markupsController.isMultiSelecting())),
    onArm: () => {
      if (takeoffTool || activeTakeoffItemId || activeAssemblyId) stopTakeoff();
      exitTakeoffEditMode();
      clearTakeoffDraft();
      clearMeasure();
      stopMeasureTool();
      if (freezeArmed) disarmFreezePane();
      if (markupsController) markupsController.forceSelectTool();
    },
  });
  scheduleBtn.addEventListener('click', () => scheduleTool.toggle());
  scheduleTool.init(Number(params.get('scheduleId')) || null);
  document.getElementById('takeoff-search').addEventListener('input', (e) => {
    takeoffSearchTerm = e.target.value.trim().toLowerCase();
    e.target.classList.toggle('filter-active', !!takeoffSearchTerm);
    renderTakeoffPane();
  });
  document.getElementById('takeoff-hide-all-btn').addEventListener('click', toggleHideAllTakeoffs);
  document.getElementById('takeoff-from-template-btn').addEventListener('click', () => {
    if (!scaleFeetPerInch) {
      scalePrompt.open(openTemplatePickerModal);
      return;
    }
    openTemplatePickerModal();
  });
  document.getElementById('takeoff-from-existing-btn').addEventListener('click', () => {
    if (!scaleFeetPerInch) {
      scalePrompt.open(openExistingItemPickerModal);
      return;
    }
    openExistingItemPickerModal();
  });
  document.getElementById('takeoff-from-assembly-btn').addEventListener('click', () => {
    if (!scaleFeetPerInch) {
      scalePrompt.open(openAssemblyPickerModal);
      return;
    }
    openAssemblyPickerModal();
  });
  document.getElementById('takeoff-popout-btn').addEventListener('click', openTakeoffPopout);
  document.getElementById('takeoff-popout-return-btn').addEventListener('click', restoreTakeoffFromPopout);
  // A sheet switch is a full page navigation (see sheetUrl/window.location.href
  // throughout this file) - closing the popup here avoids leaving it open
  // with event handlers bound to a JS realm that's about to be torn down.
  window.addEventListener('beforeunload', () => {
    if (takeoffPopoutWin && !takeoffPopoutWin.closed) takeoffPopoutWin.close();
  });

  const legendToggleBtn = document.getElementById('takeoff-legend-toggle-btn');
  legendToggleBtn.style.display = '';
  legendToggleBtn.addEventListener('click', toggleTakeoffLegend);
  loadTakeoffLegendPrefs();
  legendToggleBtn.classList.toggle('active', takeoffLegendEnabled);

  loadHiddenTakeoffItemIds();
  loadPinnedTakeoffItemIds();
  await loadTakeoffItems();
  await loadSheetTakeoffInstances();
  applySoloTakeoffFromUrl();
  await loadTakeoffFolders();
  await loadTakeoffAssemblies();
  setupAssemblyDrawInteraction();

  // Resume an item left armed on a previous sheet, if it still exists.
  try {
    const saved = JSON.parse(localStorage.getItem(takeoffStorageKey()) || 'null');
    if (saved && saved.itemId) {
      const item = takeoffItems.find((i) => i.id === saved.itemId);
      if (item) {
        const arm = () => {
          takeoffTool = item.type;
          activeTakeoffItemId = item.id;
          multiSelectExtraItemIds = new Set(
            (saved.extraIds || []).filter((id) => takeoffItems.some((i) => i.id === id && i.type === item.type))
          );
        };
        if (scaleFeetPerInch) arm();
        else {
          scalePrompt.open(() => {
            if (markupsController) markupsController.forceSelectTool();
            arm();
            persistActiveTakeoff();
            updateTakeoffToolbar();
            renderTakeoffPane();
          });
        }
      } else {
        localStorage.removeItem(takeoffStorageKey());
      }
    }
  } catch (err) {
    localStorage.removeItem(takeoffStorageKey());
  }
  updateTakeoffToolbar();
  renderTakeoffPane();
}

// ---------- Bottom take-off toolbar (item actions + box/point mode + axis-lock) ----------
// One shared bar rather than two stacked ones - #takeoff-item-actions-group
// (name/Stop-or-Start/Edit/Remove/Delete) used to be its own separate bar
// docked to the pane, then a separate floating bar stacked above this one;
// both were flagged as easy to lose or visually noisy on a short iPad
// viewport. Merged in per explicit request. Its own sub-visibility (see
// updateTakeoffToolbar) is independent of the axis-lock controls' - an
// armed 'count' item, or a merely-selected/being-edited item with nothing
// armed, shows the group with axis-lock/snap/box-mode hidden, since none of
// those apply outside active linear/perimeter/area placement.
// Shared by the Point-to-point/Box buttons and the P/B keyboard shortcuts.
function setTakeoffPlacementMode(mode) {
  takeoffPlacementMode = mode;
  document
    .querySelectorAll('#takeoff-placement-mode button')
    .forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  clearTakeoffDraft();
  // Paired assemblies (see toggleMultiSelectExtraAssembly) only make
  // sense against a rectangle - drop them the moment placement mode
  // leaves Box rather than silently reusing a freehand polygon's
  // bounding box as if it were the traced shape.
  if (takeoffPlacementMode !== 'box' && multiSelectExtraAssemblyIds.size > 0) {
    multiSelectExtraAssemblyIds = new Set();
    renderTakeoffAssembliesList();
  }
}

function setupTakeoffToolbar() {
  const modeGroup = document.getElementById('takeoff-placement-mode');
  modeGroup.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => setTakeoffPlacementMode(btn.dataset.mode));
  });

  document.getElementById('takeoff-omit-btn').addEventListener('click', openTakeoffOmitModal);
  setupSpacedCountControls();

  const axisLockInput = document.getElementById('takeoff-axis-lock-checkbox');
  axisLockInput.addEventListener('change', () => {
    axisLockPinned = axisLockInput.checked;
    document.getElementById('takeoff-axis-lock-chip').classList.toggle('checked', axisLockPinned);
  });

  const snapPointsInput = document.getElementById('takeoff-snap-points-checkbox');
  snapPointsInput.addEventListener('change', () => {
    snapToPointsEnabled = snapPointsInput.checked;
    document.getElementById('takeoff-snap-points-chip').classList.toggle('checked', snapToPointsEnabled);
  });
}

// Span the bar across the drawing area (the sidebar and topbar shift it).
function positionTakeoffToolbar() {
  const bar = document.getElementById('takeoff-toolbar');
  const wrap = document.getElementById('zoom-wrap');
  if (!bar || !wrap) return;
  const r = wrap.getBoundingClientRect();
  bar.style.left = `${r.left}px`;
  bar.style.right = `${Math.max(0, window.innerWidth - r.right)}px`;
}
window.addEventListener('resize', positionTakeoffToolbar);

function updateTakeoffToolbar() {
  const bar = document.getElementById('takeoff-toolbar');
  positionTakeoffToolbar();
  const placementActive = takeoffTool === 'linear' || takeoffTool === 'perimeter' || takeoffTool === 'area';
  // Same conditions renderTakeoffPane() resolves to an actual item/assembly
  // for showTakeoffItemActionsBar/showAssemblyActionsBar - only need "is
  // ANY of them set" here, not which one, so this stays a cheap independent
  // check rather than duplicating that resolution.
  const itemActionsRelevant = !!(
    activeTakeoffItemId ||
    selectedTakeoffItemId ||
    activeAssemblyId ||
    selectedAssemblyId ||
    (editingInstance && takeoffItems.some((i) => i.id === editingInstance.item_id))
  );
  bar.style.display = placementActive || itemActionsRelevant ? '' : 'none';
  document.getElementById('takeoff-placement-mode').style.display = takeoffTool === 'area' ? '' : 'none';
  const omitBtn = document.getElementById('takeoff-omit-btn');
  omitBtn.style.display = takeoffTool === 'area' ? '' : 'none';
  omitBtn.classList.toggle('active', !!takeoffOmit);
  omitBtn.textContent = takeoffOmit ? `Omit: ${takeoffOmit.size} item${takeoffOmit.size === 1 ? '' : 's'}` : 'Omit';
  // Axis-lock/snap only ever mean something while actively tracing a
  // line/perimeter/area - hide them (not just the whole bar) for the
  // item-actions-only cases (a merely-selected item, an armed count item,
  // editing an existing instance's points) so the bar doesn't show
  // controls that don't apply to what's actually happening.
  const tracingLine = placementActive || spacedCountActive();
  document.getElementById('takeoff-axis-lock-chip').style.display = tracingLine ? '' : 'none';
  document.getElementById('takeoff-snap-points-chip').style.display = tracingLine ? '' : 'none';
  const setChip = (chipId, checkboxId, checked, shown) => {
    const chip = document.getElementById(chipId);
    chip.style.display = shown ? '' : 'none';
    chip.classList.toggle('checked', checked);
    document.getElementById(checkboxId).checked = checked;
  };
  setChip('takeoff-spaced-chip', 'takeoff-spaced-checkbox', spacedCountOn, takeoffTool === 'count');
  setChip('takeoff-spaced-continuous-chip', 'takeoff-spaced-continuous-checkbox', spacedCountContinuous, spacedCountActive());
  setChip('takeoff-spaced-ends-chip', 'takeoff-spaced-ends-checkbox', spacedCountBothEnds, spacedCountActive());
  document.getElementById('takeoff-spacing-field').style.display = spacedCountActive() ? '' : 'none';
  // Box/brush point-select only means something while click-to-edit is
  // active (editingInstance set) - mutually exclusive with placementActive,
  // since the committed-instances layer that's clickable to enter edit mode
  // is itself disabled the moment a placement tool arms (see
  // renderTakeoffPane's edit-enabled toggle).
  document.getElementById('takeoff-edit-select-group').style.display = editingInstance ? 'flex' : 'none';
  // Always the bar's last child, so it stays rightmost regardless of what
  // else is showing. Only meaningful when there's an actual item to go to
  // (an assembly has no row on the take-offs page to land on).
  const gotoItemId = currentBarItemId();
  document.getElementById('takeoff-goto-btn').style.display =
    gotoItemId && takeoffItems.some((i) => i.id === gotoItemId) ? '' : 'none';
  updateTakeoffTotalsReadout();
}

// Rebuilds the <option> list and re-syncs the selected value from current
// state - called on initial load and again any time scaleZones changes, so
// picking/leaving "Multiple scales" always reflects reality without a full
// page reload.
function syncScaleSelectDisplay() {
  const select = document.getElementById('scale-select');
  // Native <select> doesn't fire `change` when you reselect the option
  // that's already active, so re-entering the management window once
  // "Multiple scales" is already selected needs its own always-clickable
  // button rather than depending on the dropdown alone.
  document.getElementById('scale-zones-manage-btn').style.display = scaleZones.length > 0 ? '' : 'none';
  select.innerHTML =
    '<option value="">Select scale...</option>' +
    (!scaleFeetPerInch && recentScales().length ? `<option value="last">Last used: ${scaleLabelFor(recentScales()[0])}</option>` : '') +
    STANDARD_SCALES.map((s, i) => `<option value="${i}">${s.label}</option>`).join('') +
    '<option value="custom">Custom...</option>' +
    '<option value="multiple">Multiple scales...</option>';

  if (scaleZones.length > 0) {
    // Zones exist - the dropdown always shows "Multiple scales" regardless
    // of the base scale value underneath, since that's the mode this sheet
    // is actually in. Clicking it again (even though it's already selected)
    // reopens the management window - the only way in or further edits.
    select.value = 'multiple';
    return;
  }

  if (scaleFeetPerInch) {
    const idx = STANDARD_SCALES.findIndex((s) => Math.abs(s.feetPerInch - scaleFeetPerInch) < 0.0001);
    if (idx >= 0) {
      select.value = String(idx);
    } else {
      let opt = select.querySelector('option[value="saved"]');
      if (!opt) {
        opt = document.createElement('option');
        opt.value = 'saved';
        select.insertBefore(opt, select.querySelector('option[value="custom"]'));
      }
      opt.textContent = `Custom (1"=${scaleFeetPerInch}')`;
      select.value = 'saved';
    }
  } else {
    select.value = '';
  }
}

async function setupScaleSelect(sheet) {
  const select = document.getElementById('scale-select');
  scaleFeetPerInch = sheet.scale_feet_per_inch || null;
  await loadScaleZones();
  syncScaleSelectDisplay();

  document.getElementById('scale-zones-manage-btn').addEventListener('click', () => {
    openScaleZonesModal();
  });

  select.addEventListener('change', async () => {
    const val = select.value;

    if (val === 'multiple') {
      openScaleZonesModal();
      syncScaleSelectDisplay(); // opening the modal doesn't itself change anything - just restore the real state
      return;
    }

    // Leaving "Multiple" mode for a single concrete scale is a deliberate,
    // confirmed action (see the plan's "Leaving Multiple mode" decision) -
    // the zones aren't just dormant, they're actually deleted, since a stray
    // zone left behind with no way to see it again would be confusing.
    if (scaleZones.length > 0) {
      const ok = await confirmModal({
        title: 'Switch to a single scale?',
        message: `This sheet has ${scaleZones.length} scale zone${scaleZones.length === 1 ? '' : 's'} defined. Choosing a single scale will delete ${scaleZones.length === 1 ? 'it' : 'them'} and use this scale everywhere on the sheet.`,
        confirmLabel: 'Delete zones & switch',
        danger: true,
      });
      if (!ok) {
        syncScaleSelectDisplay();
        return;
      }
      try {
        await api('DELETE', `/api/projects/${projectId}/sheets/${sheetId}/scale-zones`);
      } catch (err) {
        showToast(`Failed to clear scale zones: ${err.message}`, 'error');
      }
      scaleZones = [];
      renderScaleZoneOverlay();
    }

    if (val === '') {
      scaleFeetPerInch = null;
    } else if (val === 'custom') {
      const input = await promptModal({
        title: 'Custom scale',
        message: 'Feet represented by 1 inch on the printed sheet (e.g. 4 for 1/4"=1\'-0"):',
        required: false,
      });
      const parsed = parseFloat(input);
      if (!parsed || parsed <= 0) {
        syncScaleSelectDisplay();
        return;
      }
      scaleFeetPerInch = parsed;
    } else if (val === 'saved') {
      // keep existing scaleFeetPerInch
    } else if (val === 'last') {
      scaleFeetPerInch = recentScales()[0];
    } else {
      scaleFeetPerInch = STANDARD_SCALES[Number(val)].feetPerInch;
    }
    await saveSheetScale();
    // Picked from the top bar while the prompt was waiting - carry on.
    if (scaleFeetPerInch && scalePrompt.isOpen()) scalePrompt.resume();
  });
}

async function saveSheetScale() {
  rememberScale(scaleFeetPerInch);
  syncScaleSelectDisplay();
  try {
    await api('PATCH', `/api/projects/${projectId}/sheets/${sheetId}`, { scale_feet_per_inch: scaleFeetPerInch });
    // Keeps the offline cache correct immediately rather than leaving it
    // stale until the next full sync - see updateCachedSheetMetadata.
    await updateCachedSheetMetadata(projectId, { id: sheetId, scale_feet_per_inch: scaleFeetPerInch });
  } catch (err) {
    // read-only role or offline - scale still usable locally this session, just won't persist
  }
}

// ---------- Manage scale zones modal ----------
function openScaleZonesModal() {
  openModal(`
    <h2>Multiple scales</h2>
    <p class="muted">Draw a box around any area of this sheet plotted at a different scale (e.g. an enlarged detail). Anything measured or taken off inside a box uses that box's scale; everywhere else keeps using this sheet's normal scale (currently ${scaleFeetPerInch ? scaleLabelFor(scaleFeetPerInch) : 'not set'}).</p>
    <div class="takeoff-template-picker-list" id="scale-zone-list"></div>
    <div class="modal-actions">
      <button type="button" id="modal-cancel">Close</button>
      <button type="button" class="primary" id="scale-zone-add-btn">+ Add zone</button>
    </div>
  `);
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('scale-zone-add-btn').addEventListener('click', () => {
    openScaleZoneFormModal({ zone: null });
  });

  const listEl = document.getElementById('scale-zone-list');
  if (scaleZones.length === 0) {
    listEl.innerHTML = '<p class="muted">No scale zones yet.</p>';
    return;
  }
  listEl.innerHTML = scaleZones
    .map(
      (z) => `
      <div class="takeoff-template-picker-row" data-id="${z.id}" style="cursor:default;">
        <span class="takeoff-template-picker-name">${escapeHtml(z.label)}</span>
        <span class="muted">${escapeHtml(scaleLabelFor(z.scale_feet_per_inch))}</span>
        <button type="button" class="icon-btn" data-action="edit" title="Edit label/scale">&#9998;</button>
        <button type="button" class="icon-btn" data-action="redraw" title="Redraw box">&#9634;</button>
        <button type="button" class="icon-btn" data-action="delete" title="Delete">&#128465;</button>
      </div>`
    )
    .join('');
  listEl.querySelectorAll('.takeoff-template-picker-row').forEach((row) => {
    const zone = scaleZones.find((z) => z.id === Number(row.dataset.id));
    row.querySelector('[data-action="edit"]').addEventListener('click', () => {
      openScaleZoneFormModal({ zone });
    });
    row.querySelector('[data-action="redraw"]').addEventListener('click', () => {
      closeModal();
      armScaleZoneDraw({ zoneId: zone.id, label: zone.label, scaleFeetPerInch: zone.scale_feet_per_inch, firstCorner: null });
      showToast('Click two opposite corners to redraw this zone’s box.');
    });
    row.querySelector('[data-action="delete"]').addEventListener('click', async () => {
      const ok = await confirmModal({
        title: 'Delete this scale zone?',
        message: `"${zone.label}" will be removed - anything in that area will fall back to the sheet's normal scale.`,
        confirmLabel: 'Delete',
        danger: true,
      });
      if (!ok) return;
      try {
        await api('DELETE', `/api/projects/${projectId}/sheets/${sheetId}/scale-zones/${zone.id}`);
        await loadScaleZones();
        syncScaleSelectDisplay();
        showToast(`Deleted "${zone.label}".`, 'success');
      } catch (err) {
        showToast(`Failed to delete: ${err.message}`, 'error');
      }
      openScaleZonesModal();
    });
  });
}

// Label + scale fields for a new zone (then arms the box-draw) or an
// existing one (label/scale only - redrawing the box is a separate action
// from the list row, see openScaleZonesModal).
function openScaleZoneFormModal({ zone }) {
  const isNew = !zone;
  openModal(`
    <h2>${isNew ? 'Add scale zone' : 'Edit scale zone'}</h2>
    <div class="field">
      <label>Label</label>
      <input id="scale-zone-label" autocomplete="off" placeholder="e.g. Gym Enlarged Plan" value="${zone ? escapeHtml(zone.label) : ''}">
    </div>
    <div class="field">
      <label>Scale</label>
      <select id="scale-zone-scale-select">
        <option value="">Select scale...</option>
        ${STANDARD_SCALES.map((s, i) => `<option value="${i}">${s.label}</option>`).join('')}
        <option value="custom">Custom...</option>
      </select>
    </div>
    <p class="error" id="scale-zone-error" style="display:none;"></p>
    <div class="modal-actions">
      <button type="button" id="modal-cancel">Cancel</button>
      <button type="button" class="primary" id="modal-save">${isNew ? 'Save & draw box' : 'Save'}</button>
    </div>
  `);
  const scaleSelect = document.getElementById('scale-zone-scale-select');
  let customScaleValue = null;
  if (zone) {
    const idx = STANDARD_SCALES.findIndex((s) => Math.abs(s.feetPerInch - zone.scale_feet_per_inch) < 0.0001);
    if (idx >= 0) {
      scaleSelect.value = String(idx);
    } else {
      const opt = document.createElement('option');
      opt.value = 'saved';
      opt.textContent = `Custom (1"=${zone.scale_feet_per_inch}')`;
      scaleSelect.insertBefore(opt, scaleSelect.querySelector('option[value="custom"]'));
      scaleSelect.value = 'saved';
      customScaleValue = zone.scale_feet_per_inch;
    }
  }
  scaleSelect.addEventListener('change', async () => {
    if (scaleSelect.value !== 'custom') return;
    const input = await promptModal({
      title: 'Custom scale',
      message: 'Feet represented by 1 inch on the printed sheet (e.g. 4 for 1/4"=1\'-0"):',
      required: false,
    });
    const parsed = parseFloat(input);
    if (!parsed || parsed <= 0) {
      scaleSelect.value = '';
      return;
    }
    customScaleValue = parsed;
  });

  document.getElementById('modal-cancel').addEventListener('click', () => {
    closeModal();
    openScaleZonesModal();
  });
  document.getElementById('modal-save').addEventListener('click', async () => {
    const label = document.getElementById('scale-zone-label').value.trim();
    const errEl = document.getElementById('scale-zone-error');
    const scaleVal = scaleSelect.value;
    const scaleFeetPerInchValue =
      scaleVal === 'custom' || scaleVal === 'saved' ? customScaleValue : scaleVal === '' ? null : STANDARD_SCALES[Number(scaleVal)].feetPerInch;
    if (!label) {
      errEl.textContent = 'Label is required.';
      errEl.style.display = 'block';
      return;
    }
    if (!scaleFeetPerInchValue) {
      errEl.textContent = 'Choose a scale.';
      errEl.style.display = 'block';
      return;
    }
    if (isNew) {
      closeModal();
      armScaleZoneDraw({ zoneId: null, label, scaleFeetPerInch: scaleFeetPerInchValue, firstCorner: null });
      showToast('Click two opposite corners to draw the scale zone box.');
      return;
    }
    const saveBtn = document.getElementById('modal-save');
    saveBtn.disabled = true;
    try {
      await api('PATCH', `/api/projects/${projectId}/sheets/${sheetId}/scale-zones/${zone.id}`, {
        label,
        scale_feet_per_inch: scaleFeetPerInchValue,
      });
      await loadScaleZones();
      syncScaleSelectDisplay();
      closeModal();
      openScaleZonesModal();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.style.display = 'block';
      saveBtn.disabled = false;
    }
  });
}

// ---------- Offline fallback ----------
async function loadSheetOffline() {
  const cachedSheets = await getCachedSheets(projectId);
  const cached = cachedSheets.find((s) => String(s.sheet_id) === String(sheetId));
  if (!cached) return null;
  return {
    sheet: {
      id: cached.sheet_id,
      sheet_number: cached.sheet_number,
      discipline: cached.discipline,
      current_version_id: cached.current_version_id,
      scale_feet_per_inch: cached.scale_feet_per_inch ?? null,
    },
    versions: [
      {
        id: cached.current_version_id,
        revision_id: cached.current_revision_id,
        revision_title: 'Current (offline)',
        title: cached.current_title,
        pdf_path: cached.current_pdf_path || '',
        published_at: '',
      },
    ],
  };
}

(async function init() {
  const me = await requireSession();
  if (!me) return;
  currentUserId = me.id;
  canManage = me.role === 'admin' || me.role === 'editor';
  canTakeoff = me.role === 'admin' || !!me.can_takeoff;
  isAdmin = me.role === 'admin';
  magnifierCorner = me.settings && me.settings.magnifierCorner === 'bottom-right' ? 'bottom-right' : 'bottom-left';
  takeoffLineWidth = Number(me.settings && me.settings.takeoffLineWidth) || TAKEOFF_LINE_WIDTH_DEFAULT;
  // Live-apply a change saved from the Settings popup without a reload.
  window.addEventListener('storage', (e) => {
    if (e.key !== 'hammgrid:last-user') return;
    try {
      const user = JSON.parse(e.newValue || 'null');
      if (user && String(user.id) === String(me.id)) setTakeoffLineWidth(user.settings && user.settings.takeoffLineWidth);
    } catch (err) {
      // ignore malformed cache value
    }
  });
  setupPaneSectionOrder(me);

  let sheet;
  let versions;
  let offlineMode = false;
  try {
    ({ sheet, versions } = await api('GET', `/api/projects/${projectId}/sheets/${sheetId}`));
  } catch (err) {
    const offline = await loadSheetOffline();
    await renderShell({
      topbarEl: document.getElementById('topbar'),
      sidebarEl: document.getElementById('sidebar'),
      projectId,
      combinedProjectIds,
      active: 'viewer',
      viewingSheet: true,
      me,
    });
    if (!offline) {
      document.getElementById('pdf-status').textContent = 'Offline, and this sheet has never been synced to this device.';
      return;
    }
    ({ sheet, versions } = offline);
    offlineMode = true;
  }

  currentSheet = sheet;
  allVersions = versions;
  displayedVersionId = sheet.current_version_id;
  setPageTitle(sheet.sheet_number, projectId);
  ensureCurrentSheetInOpenTabs();
  renderTabStrip();

  if (!offlineMode) {
    const currentVersion = versions.find((v) => v.id === sheet.current_version_id) || versions[0];
    await renderShell({
      topbarEl: document.getElementById('topbar'),
      sidebarEl: document.getElementById('sidebar'),
      projectId,
      combinedProjectIds,
      active: 'viewer',
      viewingSheet: true,
      me,
      onOverlayClick: openOverlayPicker,
      sheetHistoryEntry: {
        sheetId,
        sheetNumber: sheet.sheet_number,
        title: currentVersion ? currentVersion.title : '',
      },
    });
  }

  setupDownloadButton();
  setupEditSheetButton();
  setupCompositeLayoutButton();
  setupSheetTopbarTools();
  if (currentSheet.is_composite) {
    setupCompositeLayoutInteraction();
    const bringInBtn = document.getElementById('composite-bring-in-btn');
    if (bringInBtn) bringInBtn.addEventListener('click', openBringInFragmentFlow);
  }
  setupSheetNavButtons();
  updateVersionBadge();
  renderSearchTermChip();
  setupZoomPan();
  magnifierLens = setupMagnifierLens();
  setupPrecisionCursor();
  setupFreezePaneTool();
  restorePersistedFreezePanes();
  setupOverlayAlignDrag();
  await setupScaleSelect(sheet);
  setupScaleZoneDrawInteraction();
  setupMeasureTools();
  if (canTakeoff) await setupTakeoffTools();
  if (me.role === 'admin' || me.can_earthwork) await setupEarthwork();

  let documents = [];
  let folders = [];
  if (!offlineMode) {
    try {
      [{ documents }, { folders }] = await Promise.all([
        api('GET', `/api/projects/${projectId}/documents`),
        api('GET', `/api/projects/${projectId}/documents/folders`),
      ]);
    } catch (err) {
      // offline - markup link picker just won't have options this session
    }
  }

  markupsController = initMarkups({
    sheetId,
    apiBase: `/api/sheets/${sheetId}`,
    projectId,
    me,
    svgEl: document.getElementById('markup-svg'),
    canvasEl: document.getElementById('pdf-canvas'),
    documents,
    folders,
    onLinkDrawn: (rect) => openManualLinkPicker(rect),
    onToolChange: (tool) => {
      if (tool !== 'select') {
        clearMeasure();
        stopMeasureTool();
        deactivateTakeoff();
      }
      if (tool === 'flag' && overlayAlignActive) document.getElementById('overlay-align-btn').click();
      syncTakeoffOverlaySvgVisibility();
    },
    onFlagDrawn: (rect) => {
      if (!overlayActive) return false;
      openOverlayFlagModal(rect);
      return true;
    },
    // Lets a rect/line/arrow markup's Edit panel offer precise real-world
    // length/width entry - reuses the exact same zone-aware scale lookup
    // and currentRenderScale conversion measure/take-off geometry already
    // does (effectiveScaleFeetPerInch/pixelsToFeet), rather than a second
    // parallel implementation. Omitted entirely for document markups (see
    // document-view.js's initMarkups call) - documents have no scale.
    getScaleFeetPerInch: (renderPxPoint) => effectiveScaleFeetPerInch([renderPxPoint]),
    getRenderScale: () => currentRenderScale,
  });

  await renderPdf(displayedVersionId);
  await markupsController.load();

  // Arriving from a pinned detail: open already zoomed to it.
  const focus = (params.get('focus') || '').split(',').map(Number);
  if (focus.length === 4 && focus.every(Number.isFinite) && focus[2] > 0 && focus[3] > 0) {
    focusPageRegion(...focus);
  }

  if (flagIdParam) {
    const geometry = markupsController.focusMarkup(flagIdParam);
    if (geometry) {
      userHasZoomedOrPanned = true;
      panToRect(geometry.x, geometry.y, geometry.w, geometry.h);
    }
  }
})();
