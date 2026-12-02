// Pinned details: a personal, saved region of a sheet link's target sheet,
// shown when that callout is hovered (mouse) or tapped (touch). This module
// owns the picker window, the pop-up and the "lost pins" chip; sheet.js owns
// the hotspots and their context menu. Server side: lib/linkPins.js.
import * as pdfjsLib from '/vendor/pdfjs/pdf.min.mjs';
import { setupZoomPan } from '/js/zoomPan.js';
import { openModal, closeModal, showToast } from '/js/shell.js';
import { getCachedAsset, getCachedPinImage, cachePinImage } from '/js/offline-store.js';

const HOVER_OPEN_MS = 250;
const HOVER_CLOSE_MS = 300;
const PEEK_MIN_WIDTH = 280;
const RESIZE_DIRS = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];
// Preferred pop-up widths, per device. Keyed by what is shown rather than pin
// id, so pasted copies of one detail share a size.
const SIZES_KEY = 'hammgrid-pin-sizes';

const sizeKey = (pin) => `${pin.target_sheet_id}:${[pin.region.x, pin.region.y, pin.region.w, pin.region.h].map((n) => n.toFixed(4)).join(',')}`;

function loadSizes() {
  try {
    return JSON.parse(localStorage.getItem(SIZES_KEY)) || {};
  } catch (err) {
    return {};
  }
}

function saveSize(pin, width) {
  const sizes = loadSizes();
  sizes[sizeKey(pin)] = Math.round(width);
  localStorage.setItem(SIZES_KEY, JSON.stringify(sizes));
}

function esc(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
}

function offlineMessage(err, what) {
  return err && err.status ? err.message : `${what} needs a connection.`;
}

// Local copy first, so a synced pin never waits on the network.
async function loadPinImage(pin) {
  let blob = await getCachedPinImage(pin.image_key).catch(() => null);
  if (!blob) {
    const res = await fetch(pin.image_url, { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`Pinned image not available (${res.status})`);
    blob = await res.blob();
    cachePinImage(pin.image_key, blob).catch(() => {});
  }
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.src = url;
  try {
    await img.decode();
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
  return img;
}

export function createPinnedDetails({ projectId, targetUrl, onChanged, keepOpen }) {
  let peek = null; // {el, linkId, hover, img}
  let openTimer = null;
  let closeTimer = null;
  let picker = null; // {close}
  let paste = null; // {source: link, selected: Set of link ids, bar, busy}
  const hotspots = new Map(); // link id -> {link, el}, for the drawing on screen

  const focusUrl = (targetSheetId, region) =>
    `${targetUrl(targetSheetId)}&focus=${[region.x, region.y, region.w, region.h].map((n) => n.toFixed(5)).join(',')}`;

  // ---------- Pop-up ----------

  function closePeek() {
    clearTimeout(openTimer);
    clearTimeout(closeTimer);
    openTimer = null;
    if (!peek) return;
    if (peek.img) URL.revokeObjectURL(peek.img.src);
    peek.el.remove();
    peek = null;
  }

  function scheduleClose() {
    clearTimeout(openTimer);
    openTimer = null;
    if (!peek || !peek.hover || peek.dragging) return;
    clearTimeout(closeTimer);
    closeTimer = setTimeout(closePeek, HOVER_CLOSE_MS);
  }

  function hoverStart(link, anchorEl) {
    clearTimeout(closeTimer);
    if (picker || paste || (peek && peek.linkId === link.id)) return;
    clearTimeout(openTimer);
    openTimer = setTimeout(() => openPeek(link, anchorEl, { hover: true }), HOVER_OPEN_MS);
  }

  // Beside the callout where it fits, otherwise wherever keeps it on screen.
  function placePeek(el, anchor) {
    const gap = 12;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left;
    let top = anchor.top + anchor.height / 2 - h / 2;
    if (anchor.right + gap + w <= vw - 8) left = anchor.right + gap;
    else if (anchor.left - gap - w >= 8) left = anchor.left - gap - w;
    else {
      left = anchor.left + anchor.width / 2 - w / 2;
      top = anchor.top - gap - h >= 8 ? anchor.top - gap - h : anchor.bottom + gap;
    }
    el.style.left = `${Math.max(8, Math.min(left, vw - w - 8))}px`;
    el.style.top = `${Math.max(8, Math.min(top, vh - h - 8))}px`;
  }

  // Wherever it's put, enough of the header stays on screen to grab it again.
  function clampPeek(el, left = el.offsetLeft, top = el.offsetTop) {
    const keep = 60;
    el.style.left = `${Math.max(keep - el.offsetWidth, Math.min(left, window.innerWidth - keep))}px`;
    el.style.top = `${Math.max(0, Math.min(top, window.innerHeight - 40))}px`;
  }

  // Drag by the title bar, to uncover whatever the pop-up landed on.
  function setupPeekMove(el, state) {
    const header = el.querySelector('.pin-peek-header');
    let drag = null;
    header.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || drag || e.target.closest('button')) return;
      e.preventDefault();
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, left: el.offsetLeft, top: el.offsetTop };
      header.setPointerCapture(e.pointerId);
      state.dragging = true;
      clearTimeout(closeTimer);
    });
    header.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!state.moved && Math.hypot(dx, dy) < 3) return;
      // Once placed by hand it stays until dismissed, even if opened by hover.
      state.moved = true;
      state.hover = false;
      clampPeek(el, drag.left + dx, drag.top + dy);
    });
    const end = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      drag = null;
      state.dragging = false;
    };
    header.addEventListener('pointerup', end);
    header.addEventListener('pointercancel', end);
  }

  async function openPeek(link, anchorEl, { hover }) {
    const pin = link.pin;
    closePeek();
    if (picker || paste || !pin || !anchorEl.isConnected) return;
    const anchor = anchorEl.getBoundingClientRect();
    const el = document.createElement('div');
    el.className = `pin-peek${pin.check ? ' pin-peek-check' : ''}`;
    const updating = pin.image_version_id !== link.target_version_id;
    const warning =
      pin.check === 'revised'
        ? `${esc(link.target_sheet_number)} was revised since you pinned this.${updating ? ' The image is still updating.' : ''}`
        : 'The callout moved on this drawing since you pinned this.';
    el.innerHTML = `
      <div class="pin-peek-header">
        <span class="pin-peek-title"><strong>${esc(link.target_sheet_number)}</strong> ${esc(link.target_title)}</span>
        <button type="button" data-action="keep" title="Turn into a floating reference pane">Keep open</button>
        <button type="button" data-action="go">Go to detail</button>
      </div>
      ${
        pin.check
          ? `<div class="pin-peek-warning"><span>${warning}</span>
               <button type="button" data-action="confirm" ${updating ? 'disabled' : ''}>Looks right</button>
               <button type="button" data-action="repin">Re-pin</button></div>`
          : ''
      }
      <div class="pin-peek-image" title="Scroll or pinch to zoom, drag to pan, double-click to reset"><span class="muted">Loading...</span></div>
    `;
    document.body.appendChild(el);
    const state = { el, linkId: link.id, hover, img: null };
    peek = state;

    const go = () => {
      window.location.href = focusUrl(link.target_sheet_id, pin.region);
    };
    el.addEventListener('mouseenter', () => clearTimeout(closeTimer));
    el.addEventListener('mouseleave', scheduleClose);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    setupPeekMove(el, state);
    el.querySelector('[data-action="go"]').addEventListener('click', go);
    el.querySelector('[data-action="keep"]').addEventListener('click', () => {
      if (!state.img) return;
      const box = el.querySelector('.pin-peek-image').getBoundingClientRect(); // not the img, which may be zoomed
      const copy = new Image();
      copy.width = state.img.naturalWidth;
      copy.height = state.img.naturalHeight;
      const src = state.img.src;
      state.img.style.transform = '';
      state.img = null; // the pane now owns this object URL
      copy.onload = () => {
        keepOpen({ img: copy, left: box.left, top: box.top, width: box.width, height: box.height, versionId: pin.image_version_id, label: link.target_sheet_number });
        closePeek();
      };
      copy.src = src;
    });
    el.querySelector('[data-action="confirm"]')?.addEventListener('click', () => {
      closePeek();
      confirmPin(link);
    });
    el.querySelector('[data-action="repin"]')?.addEventListener('click', () => {
      closePeek();
      openPicker(link);
    });

    // Size the image box before it loads so the pop-up doesn't jump.
    const box = el.querySelector('.pin-peek-image');
    const saved = loadSizes()[sizeKey(pin)];
    const maxW = Math.min(640, window.innerWidth - 24);
    const maxH = Math.min(480, window.innerHeight * 0.65);
    box.style.width = `${Math.min(maxW, 420)}px`;
    box.style.height = `${Math.min(maxH, 280)}px`;
    placePeek(el, anchor);
    try {
      const img = await loadPinImage(pin);
      if (peek !== state) {
        URL.revokeObjectURL(img.src);
        return;
      }
      state.img = img;
      // A size the user chose may exceed the default box, up to the screen.
      const chrome = el.offsetHeight - box.offsetHeight;
      const k = saved
        ? Math.min(saved / img.naturalWidth, (window.innerWidth - 24) / img.naturalWidth, (window.innerHeight - chrome - 24) / img.naturalHeight)
        : Math.min(maxW / img.naturalWidth, maxH / img.naturalHeight);
      box.style.width = `${Math.round(img.naturalWidth * k)}px`;
      box.style.height = `${Math.round(img.naturalHeight * k)}px`;
      box.replaceChildren(img);
      const zoom = setupPeekZoom(box, img, state);
      setupPeekResize(box, img, state, zoom, pin);
      if (state.moved) clampPeek(el); // stay where the user dragged it
      else placePeek(el, anchor);
    } catch (err) {
      console.warn('Could not load pinned detail', err);
      if (peek === state) box.innerHTML = '<span class="muted">This pinned detail isn\'t saved on this device yet.</span>';
    }
  }

  // Zoom and pan within the pinned image. It never shrinks below a full fit,
  // since there is nothing outside the pinned region to reveal. Listeners all
  // live on the box, so they go away with the pop-up.
  function setupPeekZoom(box, img, state) {
    let zoom = 1;
    let x = 0;
    let y = 0;
    const pointers = new Map();

    function apply() {
      x = Math.min(0, Math.max(box.clientWidth * (1 - zoom), x));
      y = Math.min(0, Math.max(box.clientHeight * (1 - zoom), y));
      img.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
    }

    // Keeps whatever is under (clientX, clientY) in place.
    function zoomAt(clientX, clientY, factor) {
      const rect = box.getBoundingClientRect();
      const cx = clientX - rect.left;
      const cy = clientY - rect.top;
      const max = Math.max(8, (2 * img.naturalWidth) / box.clientWidth);
      const next = Math.min(max, Math.max(1, zoom * factor));
      x = cx - (cx - x) * (next / zoom);
      y = cy - (cy - y) * (next / zoom);
      zoom = next;
      apply();
    }

    box.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        zoomAt(e.clientX, e.clientY, e.deltaY < 0 ? 1.15 : 1 / 1.15);
      },
      { passive: false }
    );
    box.addEventListener('dblclick', () => {
      zoom = 1;
      apply();
    });
    box.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      box.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      state.dragging = true;
      clearTimeout(closeTimer);
    });
    // One pointer pans; two pinch about (and pan with) their midpoint.
    box.addEventListener('pointermove', (e) => {
      const prev = pointers.get(e.pointerId);
      if (!prev) return;
      const other = [...pointers].find(([id]) => id !== e.pointerId)?.[1];
      const next = { x: e.clientX, y: e.clientY };
      pointers.set(e.pointerId, next);
      if (!other) {
        x += next.x - prev.x;
        y += next.y - prev.y;
        apply();
        return;
      }
      x += (next.x - prev.x) / 2;
      y += (next.y - prev.y) / 2;
      const before = Math.hypot(prev.x - other.x, prev.y - other.y);
      const after = Math.hypot(next.x - other.x, next.y - other.y);
      zoomAt((next.x + other.x) / 2, (next.y + other.y) / 2, before ? after / before : 1);
    });
    const release = (e) => {
      if (!pointers.delete(e.pointerId) || pointers.size) return;
      state.dragging = false;
      // A mouse released outside the pop-up has, in effect, just left it.
      if (e.pointerType === 'mouse' && !state.el.matches(':hover')) scheduleClose();
    };
    box.addEventListener('pointerup', release);
    box.addEventListener('pointercancel', release);

    // Called after the box changes size, to keep the same part in view.
    return {
      rescale(k) {
        x *= k;
        y *= k;
        apply();
      },
    };
  }

  // Edge and corner handles, like a reference pane's. The image keeps its
  // proportions; the opposite edge stays put.
  function setupPeekResize(box, img, state, zoom, pin) {
    const { el } = state;
    const ratio = img.naturalWidth / img.naturalHeight;
    for (const dir of RESIZE_DIRS) {
      const handle = document.createElement('div');
      handle.className = `freeze-pane-resize-handle freeze-pane-resize-${dir}`;
      el.appendChild(handle);
      handle.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        handle.setPointerCapture(e.pointerId);
        state.dragging = true;
        clearTimeout(closeTimer);
        const start = { x: e.clientX, y: e.clientY, w: box.offsetWidth, h: box.offsetHeight, left: el.offsetLeft, top: el.offsetTop, elW: el.offsetWidth, elH: el.offsetHeight };
        const chromeW = start.elW - start.w;
        const chromeH = start.elH - start.h;
        const move = (ev) => {
          const dw = dir.includes('e') ? ev.clientX - start.x : dir.includes('w') ? start.x - ev.clientX : null;
          const dh = dir.includes('s') ? ev.clientY - start.y : dir.includes('n') ? start.y - ev.clientY : null;
          // Corners blend both axes; edges use their own, as a width change.
          const delta = dw !== null && dh !== null ? (dw + dh * ratio) / 2 : dw !== null ? dw : dh * ratio;
          const roomW = (dir.includes('w') ? start.left + start.elW : window.innerWidth - start.left) - chromeW - 4;
          const roomH = (dir.includes('n') ? start.top + start.elH : window.innerHeight - start.top) - chromeH - 4;
          const width = Math.round(Math.max(PEEK_MIN_WIDTH, Math.min(start.w + delta, roomW, roomH * ratio)));
          const before = box.offsetWidth;
          box.style.width = `${width}px`;
          box.style.height = `${Math.round(width / ratio)}px`;
          // Measured, since the header can wrap differently at a new width.
          if (dir.includes('w')) el.style.left = `${start.left + start.elW - el.offsetWidth}px`;
          if (dir.includes('n')) el.style.top = `${start.top + start.elH - el.offsetHeight}px`;
          zoom.rescale(width / before);
        };
        // Deliberately no close on release: after shrinking, the mouse can end
        // up outside. The pop-up closes on the next leave or outside click.
        const up = () => {
          handle.removeEventListener('pointermove', move);
          handle.removeEventListener('pointerup', up);
          handle.removeEventListener('pointercancel', up);
          state.dragging = false;
          saveSize(pin, box.offsetWidth);
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', up);
        handle.addEventListener('pointercancel', up);
      });
    }
  }

  // Anything that happens outside the pop-up dismisses it - it is anchored to
  // the screen, so it would otherwise be left behind when the drawing moves.
  const dismissOutside = (e) => {
    if (peek && !peek.el.contains(e.target)) closePeek();
    else if (!peek) {
      clearTimeout(openTimer);
      openTimer = null;
    }
  };
  document.addEventListener('pointerdown', dismissOutside, true);
  document.addEventListener('wheel', dismissOutside, { capture: true, passive: true });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    closePeek();
    if (picker) picker.close();
    endPaste();
  });

  // ---------- Copy a pin and paste it onto other links ----------

  // Only links to the same sheet can take the pin.
  const pasteTargets = () =>
    [...hotspots.values()].filter(({ link }) => link.target_sheet_id === paste.source.target_sheet_id && link.id !== paste.source.id);

  function paintPaste() {
    for (const { link, el } of hotspots.values()) {
      const isSource = !!paste && link.id === paste.source.id;
      const isTarget = !!paste && !isSource && link.target_sheet_id === paste.source.target_sheet_id;
      el.classList.toggle('paste-source', isSource);
      el.classList.toggle('paste-target', isTarget);
      el.classList.toggle('paste-selected', isTarget && paste.selected.has(link.id));
      el.classList.toggle('paste-dim', !!paste && !isSource && !isTarget);
    }
    if (!paste) return;
    const total = pasteTargets().length;
    const count = paste.selected.size;
    paste.bar.querySelector('[data-role="count"]').textContent = `${count} of ${total} selected`;
    paste.bar.querySelector('[data-action="all"]').textContent = count === total ? 'Select none' : `Select all ${total}`;
    const go = paste.bar.querySelector('[data-action="paste"]');
    go.disabled = !count || paste.busy;
    go.textContent = paste.busy ? 'Pasting...' : 'Paste';
  }

  function endPaste() {
    if (!paste) return;
    paste.bar.remove();
    paste = null;
    paintPaste();
  }

  function startPaste(link) {
    closePeek();
    endPaste();
    const others = [...hotspots.values()].some((h) => h.link.target_sheet_id === link.target_sheet_id && h.link.id !== link.id);
    if (!others) {
      showToast(`There are no other ${link.target_sheet_number} links on this drawing.`, 'error');
      return;
    }
    const bar = document.createElement('div');
    bar.className = 'selection-bar pin-paste-bar';
    bar.innerHTML = `
      <span>Click the <strong>${esc(link.target_sheet_number)}</strong> links to paste this pin onto &middot; <span data-role="count"></span></span>
      <button type="button" data-action="all"></button>
      <button type="button" class="primary" data-action="paste">Paste</button>
      <button type="button" data-action="cancel">Cancel</button>
    `;
    paste = { source: link, selected: new Set(), bar, busy: false };
    document.body.appendChild(bar);
    bar.querySelector('[data-action="cancel"]').addEventListener('click', endPaste);
    bar.querySelector('[data-action="all"]').addEventListener('click', () => {
      const targets = pasteTargets();
      paste.selected = new Set(paste.selected.size === targets.length ? [] : targets.map((t) => t.link.id));
      paintPaste();
    });
    bar.querySelector('[data-action="paste"]').addEventListener('click', async () => {
      const session = paste;
      session.busy = true;
      paintPaste();
      try {
        const { pasted } = await api('POST', `/api/projects/${projectId}/link-pins/${session.source.pin.id}/paste`, { link_ids: [...session.selected] });
        showToast(`Pin pasted onto ${pasted} link${pasted === 1 ? '' : 's'}.`, 'success');
      } catch (err) {
        showToast(offlineMessage(err, 'Pasting a pin'), 'error');
        session.busy = false;
        if (paste === session) paintPaste();
        return;
      }
      if (paste === session) endPaste();
      onChanged();
    });
    paintPaste();
  }

  // True if the click was a paste selection, so the link mustn't navigate.
  function pasteClick(link) {
    if (!paste) return false;
    if (link.target_sheet_id !== paste.source.target_sheet_id) {
      showToast(`That link goes to ${link.target_sheet_number}, not ${paste.source.target_sheet_number}.`, 'error');
    } else if (link.id !== paste.source.id && !paste.busy) {
      if (!paste.selected.delete(link.id)) paste.selected.add(link.id);
      paintPaste();
    }
    return true;
  }

  // sheet.js rebuilds the hotspots on every link load; selections survive.
  function resetHotspots() {
    hotspots.clear();
  }

  function addHotspot(link, el) {
    hotspots.set(link.id, { link, el });
    if (paste) paintPaste();
  }

  // ---------- Changes ----------

  async function confirmPin(link) {
    try {
      await api('POST', `/api/projects/${projectId}/link-pins/${link.pin.id}/confirm`, { link_id: link.id });
    } catch (err) {
      showToast(offlineMessage(err, 'Updating a pin'), 'error');
    }
    onChanged();
  }

  async function removePin(pinId) {
    try {
      await api('DELETE', `/api/projects/${projectId}/link-pins/${pinId}`);
    } catch (err) {
      showToast(offlineMessage(err, 'Unpinning'), 'error');
      return false;
    }
    onChanged();
    return true;
  }

  // ---------- Picker window ----------

  async function openPicker(link) {
    closePeek();
    if (picker) picker.close();
    if (!link.target_version_id) {
      showToast('The linked sheet has no current version.', 'error');
      return;
    }
    const versionId = link.target_version_id;
    const el = document.createElement('div');
    el.className = 'pin-picker';
    el.innerHTML = `
      <div class="pin-picker-header">
        <span class="pin-picker-title">Pin detail &mdash; <strong>${esc(link.target_sheet_number)}</strong> ${esc(link.target_title)}</span>
        <button type="button" class="icon-btn" data-action="close" title="Close">&#10005;</button>
      </div>
      <div class="pin-picker-view"><div class="pin-picker-inner"></div><p class="pin-picker-status">Loading ${esc(link.target_sheet_number)}...</p></div>
      <div class="pin-picker-footer">
        <span class="muted">Pan and zoom until the detail fills the window.</span>
        <button type="button" data-action="close">Cancel</button>
        <button type="button" class="primary" data-action="pin" disabled>Pin this view</button>
        <span class="pin-picker-resize" title="Drag to resize"></span>
      </div>
    `;
    document.body.appendChild(el);
    const width = Math.min(760, window.innerWidth - 24);
    const height = Math.min(580, window.innerHeight - 80);
    Object.assign(el.style, {
      width: `${width}px`,
      height: `${height}px`,
      left: `${(window.innerWidth - width) / 2}px`,
      top: `${(window.innerHeight - height) / 2}px`,
    });

    const view = el.querySelector('.pin-picker-view');
    const inner = el.querySelector('.pin-picker-inner');
    const status = el.querySelector('.pin-picker-status');
    const pinBtn = el.querySelector('[data-action="pin"]');
    let closed = false;
    let img = null;
    let zoom = null;
    let pdfPromise = null;
    let sharpTimer = null;
    let sharpTask = null;
    let sharpCanvas = null;

    function close() {
      if (closed) return;
      closed = true;
      clearTimeout(sharpTimer);
      if (sharpTask) sharpTask.cancel();
      if (pdfPromise) pdfPromise.then((p) => p && p.doc.destroy());
      if (img) URL.revokeObjectURL(img.src);
      if (sharpCanvas) sharpCanvas.width = sharpCanvas.height = 0;
      el.remove();
      picker = null;
    }
    picker = { close };
    el.querySelectorAll('[data-action="close"]').forEach((b) => b.addEventListener('click', close));

    // Header drag and corner resize; pointer events cover mouse and touch.
    function drag(handle, apply) {
      handle.addEventListener('pointerdown', (e) => {
        if (e.target.closest('button')) return;
        e.preventDefault();
        const start = { x: e.clientX, y: e.clientY, left: el.offsetLeft, top: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight };
        handle.setPointerCapture(e.pointerId);
        const move = (ev) => apply(start, ev.clientX - start.x, ev.clientY - start.y);
        const up = () => {
          handle.removeEventListener('pointermove', move);
          handle.removeEventListener('pointerup', up);
          handle.removeEventListener('pointercancel', up);
          scheduleSharp();
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', up);
        handle.addEventListener('pointercancel', up);
      });
    }
    drag(el.querySelector('.pin-picker-header'), (s, dx, dy) => {
      el.style.left = `${Math.max(60 - s.w, Math.min(window.innerWidth - 60, s.left + dx))}px`;
      el.style.top = `${Math.max(0, Math.min(window.innerHeight - 40, s.top + dy))}px`;
    });
    drag(el.querySelector('.pin-picker-resize'), (s, dx, dy) => {
      el.style.width = `${Math.max(320, s.w + dx)}px`;
      el.style.height = `${Math.max(260, s.h + dy)}px`;
    });

    // The part of the page currently inside the window, as 0-1 fractions.
    function visibleRegion() {
      const { scale, x, y } = zoom.state;
      const x0 = Math.max(0, -x / scale / img.naturalWidth);
      const y0 = Math.max(0, -y / scale / img.naturalHeight);
      const x1 = Math.min(1, (view.clientWidth - x) / scale / img.naturalWidth);
      const y1 = Math.min(1, (view.clientHeight - y) / scale / img.naturalHeight);
      return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    }

    // The preview image is soft once zoomed to a detail, so after the view
    // settles, redraw just the visible area from the PDF's vectors on top.
    function scheduleSharp() {
      clearTimeout(sharpTimer);
      // PlanSwift imports are one huge raster - not worth decoding for this.
      if (closed || !img || /_planswift/.test(link.target_pdf_path || '')) return;
      sharpTimer = setTimeout(renderSharp, 220);
    }

    function loadPdf() {
      if (!pdfPromise) {
        pdfPromise = (async () => {
          const cached = await getCachedAsset(versionId, 'pdf');
          const source = cached ? { data: await cached.arrayBuffer() } : { url: `/api/sheet-versions/${versionId}/pdf` };
          const doc = await pdfjsLib.getDocument(source).promise;
          return { doc, page: await doc.getPage(1) };
        })().catch((err) => {
          console.warn('Sharp pin preview unavailable', err);
          return null;
        });
      }
      return pdfPromise;
    }

    async function renderSharp() {
      const loaded = await loadPdf();
      if (closed || !loaded) return;
      const region = visibleRegion();
      if (region.w <= 0 || region.h <= 0) return;
      // Below this the preview already has as many pixels as the screen.
      if (zoom.state.scale * (window.devicePixelRatio || 1) <= 1) return;
      const unit = loaded.page.getViewport({ scale: 1 });
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(region.w * img.naturalWidth * zoom.state.scale * dpr);
      canvas.height = Math.round(region.h * img.naturalHeight * zoom.state.scale * dpr);
      const scale = canvas.width / (region.w * unit.width);
      const viewport = loaded.page.getViewport({ scale, offsetX: -region.x * unit.width * scale, offsetY: -region.y * unit.height * scale });
      if (sharpTask) sharpTask.cancel();
      const task = loaded.page.render({ canvasContext: canvas.getContext('2d'), viewport });
      sharpTask = task;
      try {
        await task.promise;
      } catch (err) {
        return; // superseded or closed
      }
      if (closed || sharpTask !== task) return;
      canvas.className = 'pin-picker-sharp';
      Object.assign(canvas.style, {
        left: `${region.x * img.naturalWidth}px`,
        top: `${region.y * img.naturalHeight}px`,
        width: `${region.w * img.naturalWidth}px`,
        height: `${region.h * img.naturalHeight}px`,
      });
      if (sharpCanvas) {
        sharpCanvas.remove();
        sharpCanvas.width = sharpCanvas.height = 0;
      }
      sharpCanvas = canvas;
      inner.appendChild(canvas);
    }

    pinBtn.addEventListener('click', async () => {
      const region = visibleRegion();
      if (region.w < 0.005 || region.h < 0.005) {
        showToast('Bring the detail into the window first.', 'error');
        return;
      }
      pinBtn.disabled = true;
      pinBtn.textContent = 'Pinning...';
      try {
        await api('PUT', `/api/projects/${projectId}/link-pins`, { link_id: link.id, region, target_version_id: versionId });
      } catch (err) {
        showToast(offlineMessage(err, 'Pinning'), 'error');
        pinBtn.disabled = false;
        pinBtn.textContent = 'Pin this view';
        return;
      }
      close();
      showToast('Detail pinned. Hover or tap the green link to see it.', 'success');
      onChanged();
    });

    try {
      const cached = await getCachedAsset(versionId, 'preview');
      const image = new Image();
      image.src = cached ? URL.createObjectURL(cached) : `/api/sheet-versions/${versionId}/preview`;
      await image.decode();
      if (closed) return;
      img = image;
    } catch (err) {
      if (!closed) status.textContent = 'Could not load that sheet. Pinning needs a connection.';
      return;
    }
    img.draggable = false;
    img.width = img.naturalWidth;
    img.height = img.naturalHeight;
    inner.appendChild(img);
    status.remove();
    zoom = setupZoomPan({ wrapEl: view, innerEl: inner, onChange: scheduleSharp });
    const region = link.pin && link.pin.region;
    if (region) {
      const scale = Math.min(view.clientWidth / (region.w * img.naturalWidth), view.clientHeight / (region.h * img.naturalHeight));
      zoom.state.scale = scale;
      zoom.state.x = view.clientWidth / 2 - (region.x + region.w / 2) * img.naturalWidth * scale;
      zoom.state.y = view.clientHeight / 2 - (region.y + region.h / 2) * img.naturalHeight * scale;
      zoom.apply();
    } else {
      zoom.fitToView(img.naturalWidth, img.naturalHeight);
    }
    pinBtn.disabled = false;
  }

  // ---------- Pins whose callout can no longer be found ----------

  function showLost(lost) {
    document.getElementById('pin-lost-chip')?.remove();
    if (!lost || lost.length === 0) return;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.id = 'pin-lost-chip';
    chip.className = 'pin-lost-chip';
    chip.textContent = `${lost.length} pinned detail${lost.length === 1 ? '' : 's'} lost ${lost.length === 1 ? 'its' : 'their'} callout`;
    chip.addEventListener('click', () => openLostList(lost));
    document.getElementById('zoom-wrap').appendChild(chip);
  }

  function openLostList(lost) {
    openModal(`
      <h2>Lost pinned details</h2>
      <p class="muted">The callouts these were pinned to moved or were removed. To keep one, right-click (or long-press) the right link and pin it again, then remove the old one here.</p>
      <div class="pin-lost-list">
        ${lost
          .map(
            (p) => `<div class="pin-lost-row" data-id="${p.id}">
              <div class="pin-lost-thumb"></div>
              <div><strong>${esc(p.target_sheet_number)}</strong><br><span class="muted">${esc(p.target_title)}</span></div>
              <button type="button" data-action="open">Open sheet</button>
              <button type="button" data-action="remove">Remove</button>
            </div>`
          )
          .join('')}
      </div>
      <div class="modal-actions"><button type="button" id="pin-lost-done">Close</button></div>
    `);
    document.getElementById('pin-lost-done').addEventListener('click', closeModal);
    for (const pin of lost) {
      const row = document.querySelector(`.pin-lost-row[data-id="${pin.id}"]`);
      loadPinImage(pin)
        .then((img) => row.querySelector('.pin-lost-thumb').appendChild(img))
        .catch(() => {});
      row.querySelector('[data-action="open"]').addEventListener('click', () => {
        window.location.href = focusUrl(pin.target_sheet_id, pin.region);
      });
      row.querySelector('[data-action="remove"]').addEventListener('click', async () => {
        if (!(await removePin(pin.id))) return;
        row.remove();
        if (!document.querySelector('.pin-lost-row')) closeModal();
      });
    }
  }

  return {
    openPeek, closePeek, hoverStart, hoverEnd: scheduleClose, openPicker, confirmPin, removePin, showLost, focusUrl,
    startPaste, endPaste, pasteClick, isPasting: () => !!paste, resetHotspots, addHotspot,
  };
}
