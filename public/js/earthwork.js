// Earthwork (cut/fill) - EXPERIMENTAL. Trace contours, spot elevations, the
// limit of work, holes, pads, removal areas and new-section areas on the sheet
// viewer, then calculate cut / fill (the math lives in earthworkCalc.js).
//
// Everything here is self-contained: sheet.js hands in a few small callbacks
// (see createEarthwork's `ctx`) and calls arm/disarm/resync. Geometry is stored
// in PDF points (1/72 in) of the sheet's page, NOT viewer pixels, so it doesn't
// depend on the render scale; this module converts at draw time.
//
// Elevation flow (by design, see docs/earthwork.md): finishing a line never
// changes the elevation - a site can have several 1230 lines. Press Next (or N)
// and type the new value, or press the up/down arrow at any time to step by the
// contour interval.

import { computeEarthwork, adjustedTotals } from '/js/earthworkCalc.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const COLORS = {
  existing: '#b45309',
  proposed: '#2563eb',
  limit: '#059669',
  hole: '#dc2626',
  pad: '#7c3aed',
  removal: '#a21caf',
  section: '#0d9488',
};
const CLOSED = new Set(['limit', 'hole', 'pad', 'removal', 'section']);
const TOOLS = [
  { id: 'contour', label: 'Contour', title: 'Trace a contour line (Enter or double-click to finish, C to close the loop)' },
  { id: 'spot', label: 'Spot', title: 'Click to place a spot elevation' },
  { id: 'limit', label: 'Limit', title: 'Trace the limit of work (a closed outline). Only ground inside it is counted.' },
  { id: 'hole', label: 'Hole', title: 'Trace an area inside the limit to leave out (existing building to remain, for example)' },
  { id: 'pad', label: 'Pad', title: 'Trace a flat finished area at one elevation (building pad, top of slab)' },
  { id: 'removal', label: 'Removal', title: 'Trace an area where material is stripped first (topsoil, pavement) - set its thickness' },
  { id: 'section', label: 'Section', title: 'Trace an area of new pavement / slab / topsoil - its thickness sits above finished subgrade' },
];
const TOOL_NAMES = Object.fromEntries(TOOLS.map((t) => [t.id, t.label]));
// Area tools that only make sense on one surface; arming one switches to it.
const TOOL_SURFACE = { pad: 'proposed', section: 'proposed', removal: 'existing' };
const SURFACE_NAMES = { existing: 'Existing', proposed: 'Proposed' };
const COLLAPSE_KEY = 'hammgrid-earthwork-collapsed';
const EYE_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';

// Which surface a drawn shape belongs to; null = both (limit of work, holes).
function shapeSurface(shape) {
  if (shape.kind === 'contour' || shape.kind === 'spot') return shape.surface;
  return TOOL_SURFACE[shape.kind] || null;
}

function loadCollapsed() {
  try {
    return new Set(JSON.parse(localStorage.getItem(COLLAPSE_KEY)) || []);
  } catch {
    return new Set();
  }
}
const BAND_EDGES = [0.05, 0.5, 1, 2, 3, 5]; // ft
const MAX_GRID_POINTS = 6000;
// Calculations box on an export: row heights in "em" (box width / 24). Keep in
// step with ROW_EM in pyproc/earthwork_export.py.
const ROW_EM = { title: 2.2, row: 1.5, sub: 1.8, note: 1.3, legend: 1.5 };
const BOX_PAD_EM = 0.7;
// Remembers the grid number size last exported, as a fraction of the sheet's long side.
const GRID_TEXT_KEY = 'hammgrid-earthwork-grid-text';
const FILL_COLORS = ['#bfdbfe', '#93c5fd', '#60a5fa', '#3b82f6', '#1d4ed8', '#1e3a8a'];
const CUT_COLORS = ['#fecaca', '#fca5a5', '#f87171', '#ef4444', '#b91c1c', '#7f1d1d'];

function esc(str) {
  return String(str == null ? '' : str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function el(tag, attrs) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) node.setAttribute(k, v);
  return node;
}

function fmtElev(n) {
  if (n == null || !Number.isFinite(n)) return '';
  return String(Math.round(n * 1000) / 1000);
}

function fmtNum(n, digits = 0) {
  return Number(n).toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// Parses what a person types into the elevation box: plain number, optional
// thousands comma. Returns null when it isn't a usable number.
export function parseElevation(text) {
  const cleaned = String(text == null ? '' : text).trim().replace(/,/g, '');
  if (!/^[-+]?(\d+\.?\d*|\.\d+)$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

// Floating-point-safe step (1230.1 + 0.1 must be 1230.2, not 1230.2000000001).
export function stepElevation(value, interval, direction) {
  return Math.round((value + direction * interval) * 1000) / 1000;
}

export function createEarthwork(ctx) {
  const {
    projectId,
    sheetId,
    getSvg, // () => #markup-svg
    getSvgPoint, // (mouseEvent) => {x, y} in the svg's viewBox (render pixels)
    getRenderScale, // () => render pixels per PDF point
    getZoomScale, // () => current CSS zoom of the drawing (for constant-size strokes)
    getFeetPerInch, // () => the sheet's scale (feet per inch) or null
    hasScaleZones, // () => true when the sheet has more than one scale
    showToast,
    onArm, // () => false to refuse; otherwise sheet.js has disarmed measure / take-off / markup tools
    otherToolActive, // () => true once the user starts a measure / take-off / markup tool
    onDisarm, // () => void: sheet.js hides the dashed crosshair guides it shares with take-offs
    dragMoved, // () => boolean: the last mouse press was a pan, not a click
  } = ctx;

  const base = `/api/projects/${projectId}/earthwork`;
  const storageKey = `hammgrid-earthwork-job:${projectId}`;

  let jobs = [];
  let job = null;
  let shapes = []; // this job's shapes ON THIS SHEET
  let surface = 'existing'; // which surface is being worked on: what is listed, drawn and added to
  let showOther = false; // also draw the other surface on the sheet
  const hiddenGroups = new Set(); // groups hidden from the drawing (until reload), see hideKey()
  const collapsed = loadCollapsed(); // list groups folded shut, e.g. 'existing:contour'
  let tool = null; // null | one of TOOLS[].id
  let elevation = null; // current elevation for contour/spot/pad
  const areaDefaults = { removal: { label: 'Topsoil', thickness: 6 }, section: { label: '', thickness: null } };
  let draft = []; // points (PDF points) of the shape being traced
  let toolMenu = null; // closes the open right-click menu
  let livePt = null;
  let undoStack = []; // ids of shapes created this session, newest last
  let paneBody = null;
  let badge = null;
  let listenersAttached = false;
  let selectedId = null; // a drawn shape picked for editing (only while no tool is armed)
  let drag = null; // { shape, idx, moved } while a vertex is being dragged
  let justDragged = false; // swallow the click that ends a drag
  let result = null; // last calculation (see earthworkCalc.js) or null
  let resultStale = false; // shapes changed since `result` was calculated
  let showResult = true;
  let resultImageUrl = null;
  let showGrid = false;
  let gridKey = '';
  let tip = null;

  const ui = {};

  // ---------- Coordinates ----------
  const toPdf = (p) => ({ x: p.x / getRenderScale(), y: p.y / getRenderScale() });
  const toPx = (p) => ({ x: p.x * getRenderScale(), y: p.y * getRenderScale() });

  // ---------- Drawing layers ----------
  function layer() {
    const svg = getSvg();
    let g = svg.querySelector('#earthwork-layer');
    if (!g) {
      g = el('g', { id: 'earthwork-layer' });
      svg.appendChild(g);
    }
    return g;
  }

  // The colored cut/fill picture sits in its own group underneath the lines so
  // re-rendering lines (every mouse move while tracing) never rebuilds the image.
  function resultLayer() {
    const svg = getSvg();
    let g = svg.querySelector('#earthwork-result-layer');
    if (!g) {
      g = el('g', { id: 'earthwork-result-layer' });
      svg.insertBefore(g, layer());
    }
    return g;
  }

  function renderResultLayer() {
    const g = resultLayer();
    if (!result || !result.ok || !showResult || !resultImageUrl) {
      g.innerHTML = '';
      return;
    }
    let img = g.querySelector('image');
    if (!img) {
      img = el('image', { preserveAspectRatio: 'none', 'pointer-events': 'none', opacity: '0.6' });
      img.style.imageRendering = 'pixelated';
      img.setAttribute('href', resultImageUrl);
      g.appendChild(img);
    }
    const { x0, y0, W, H, cell } = result.grid;
    const rs = getRenderScale();
    img.setAttribute('x', x0 * rs);
    img.setAttribute('y', y0 * rs);
    img.setAttribute('width', W * cell * rs);
    img.setAttribute('height', H * cell * rs);
  }

  // The +/- grid: the finished-minus-stripped depth (feet) at every intersection
  // of a user-chosen grid. + = fill, - = cut. Rebuilt only when something it
  // depends on changes (zoom, spacing, a new calculation), not on every mouse move.
  function gridLayer() {
    const svg = getSvg();
    let g = svg.querySelector('#earthwork-grid-layer');
    if (!g) {
      g = el('g', { id: 'earthwork-grid-layer', 'pointer-events': 'none' });
      svg.insertBefore(g, layer());
    }
    return g;
  }

  function gridSpacing() {
    return job && job.grid_spacing > 0 ? job.grid_spacing : 25;
  }

  function renderGridLayer() {
    const g = gridLayer();
    const z = getZoomScale() || 1;
    const on = !!(result && result.ok && showGrid);
    const key = on ? `${resultImageUrl ? resultImageUrl.length : 0}|${gridSpacing()}|${getRenderScale()}|${z.toFixed(3)}` : '';
    if (key === gridKey) return;
    gridKey = key;
    g.innerHTML = '';
    if (!on) {
      if (ui.gridNote) ui.gridNote.textContent = '';
      return;
    }
    const { total, points } = gridPoints(gridSpacing());
    const rs = getRenderScale();
    if (!points) {
      if (ui.gridNote) ui.gridNote.textContent = `Grid of ${total} points is too dense to draw - use a larger spacing.`;
      gridKey = '';
      return;
    }
    const frag = document.createDocumentFragment();
    for (const { x: px, y: py, d } of points) {
      const x = px * rs;
      const y = py * rs;
      const txt = Math.abs(d) < 0.05 ? '0.0' : `${d > 0 ? '+' : '-'}${Math.abs(d).toFixed(1)}`;
      frag.appendChild(el('circle', { cx: x, cy: y, r: 1.5 / z, fill: '#111' }));
      const t = el('text', {
        x: x + 3 / z,
        y: y - 2 / z,
        fill: d > 0.049 ? '#1d4ed8' : d < -0.049 ? '#b91c1c' : '#111',
        stroke: '#fff',
        'stroke-width': 2.5 / z,
        'paint-order': 'stroke',
        'font-size': 10 / z,
        'font-weight': '700',
        'font-family': 'system-ui, sans-serif',
      });
      t.textContent = txt;
      frag.appendChild(t);
    }
    g.appendChild(frag);
    if (ui.gridNote) ui.gridNote.textContent = `${points.length} points, depths in feet (+ fill, - cut).`;
  }

  // Depth at every grid intersection inside the limit, in PDF points. `points`
  // is null when the spacing would make too many to draw.
  function gridPoints(spacingFt) {
    const { W, H, x0, y0, cell, depth, mask } = result.grid;
    const stepPt = spacingFt / result.ftPerPt;
    const nx = Math.floor((W * cell) / stepPt) + 1;
    const ny = Math.floor((H * cell) / stepPt) + 1;
    if (nx * ny > MAX_GRID_POINTS) return { total: nx * ny, points: null };
    const points = [];
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const x = x0 + i * stepPt;
        const y = y0 + j * stepPt;
        const ci = Math.min(W - 1, Math.floor((x - x0) / cell));
        const cj = Math.min(H - 1, Math.floor((y - y0) / cell));
        const k = cj * W + ci;
        if (mask[k] && !Number.isNaN(depth[k])) points.push({ x, y, d: depth[k] });
      }
    }
    return { total: nx * ny, points };
  }

  // ---------- Live cut/fill readout under the cursor ----------
  function ensureTip() {
    if (tip) return tip;
    tip = document.createElement('div');
    tip.className = 'earthwork-tip';
    tip.style.display = 'none';
    document.body.appendChild(tip);
    return tip;
  }

  function hideTip() {
    if (tip) tip.style.display = 'none';
  }

  function onTipMove(e) {
    if (!result || !result.ok || !showResult || drag) {
      hideTip();
      return;
    }
    const pt = toPdf(getSvgPoint(e));
    const { W, H, x0, y0, cell, depth, mask, exist, prop, stripped, finished, remOwner, secOwner } = result.grid;
    const ci = Math.floor((pt.x - x0) / cell);
    const cj = Math.floor((pt.y - y0) / cell);
    if (ci < 0 || cj < 0 || ci >= W || cj >= H || !mask[cj * W + ci]) {
      hideTip();
      return;
    }
    const k = cj * W + ci;
    const d = depth[k];
    const f = (n) => (Number.isFinite(n) ? n.toFixed(2) : '?');
    const lines = [];
    if (Number.isNaN(d)) {
      lines.push('<b>No existing elevations here</b>');
    } else {
      const cls = Math.abs(d) < 0.005 ? '' : d > 0 ? 'fill' : 'cut';
      lines.push(`<b class="${cls}">${cls === 'fill' ? 'FILL' : cls === 'cut' ? 'CUT' : 'Balanced'} ${Math.abs(d).toFixed(2)} ft</b> <span>(${(Math.abs(d) * 12).toFixed(1)} in)</span>`);
    }
    lines.push(`Existing ${f(exist[k])} &rarr; subgrade ${f(stripped[k])}`);
    lines.push(`Proposed ${f(prop[k])} &rarr; subgrade ${f(finished[k])}`);
    const ro = remOwner[k];
    const so = secOwner[k];
    if (ro >= 0) lines.push(`${esc(result.layers.removals[ro].label || 'Removal')} ${fmtElev(result.layers.removals[ro].thicknessIn)}" stripped`);
    if (so >= 0) lines.push(`${esc(result.layers.sections[so].label || 'Section')} ${fmtElev(result.layers.sections[so].thicknessIn)}" new`);
    const t = ensureTip();
    t.innerHTML = lines.join('<br>');
    t.style.display = '';
    const w = t.offsetWidth;
    const h = t.offsetHeight;
    let left = e.clientX + 18;
    let top = e.clientY + 18;
    if (left + w > window.innerWidth - 4) left = e.clientX - w - 12;
    if (top + h > window.innerHeight - 4) top = e.clientY - h - 12;
    t.style.left = `${left}px`;
    t.style.top = `${top}px`;
  }

  function inView(shape) {
    const s = shapeSurface(shape);
    return s === null || s === surface;
  }

  // The list group a shape is in. Limit of work and holes are shared by both surfaces.
  function hideKey(shape) {
    const s = shapeSurface(shape);
    return s ? `${s}:${shape.kind}` : shape.kind;
  }

  function isDrawn(shape) {
    return (showOther || inView(shape)) && !hiddenGroups.has(hideKey(shape));
  }

  // Show/hide one group on the drawing. Only affects what is drawn, not the calculation.
  function toggleGroupHidden(key) {
    if (!hiddenGroups.delete(key)) hiddenGroups.add(key);
    const sel = selectedShape();
    if (sel && !isDrawn(sel)) selectedId = null;
    render();
    renderPane();
  }

  function setSurface(next) {
    if (surface === next) return;
    surface = next;
    if (tool && TOOL_SURFACE[tool] && TOOL_SURFACE[tool] !== surface) disarm();
    const sel = selectedShape();
    if (sel && !isDrawn(sel)) selectedId = null;
    if (paneBody) {
      paneBody.querySelectorAll('#ew-surface button').forEach((b) => b.classList.toggle('active', b.dataset.surface === surface));
      ui.toolGrid.dataset.surface = surface;
    }
    updateBadge();
    render();
    renderPane();
  }

  function colorFor(shape) {
    if (shape.kind === 'contour' || shape.kind === 'spot') return COLORS[shape.surface] || COLORS.existing;
    return COLORS[shape.kind] || COLORS.existing;
  }

  function centroid(pts) {
    let x = 0;
    let y = 0;
    for (const p of pts) {
      x += p.x;
      y += p.y;
    }
    return { x: x / pts.length, y: y / pts.length };
  }

  function areaLabelText(shape) {
    if (shape.kind === 'pad') return `Pad ${fmtElev(shape.elevation)}`;
    if (shape.kind === 'removal' || shape.kind === 'section') {
      return `${shape.label || TOOL_NAMES[shape.kind]} ${fmtElev(shape.thickness)}"`;
    }
    return '';
  }

  function render() {
    if (!paneBody) return;
    const g = layer();
    renderResultLayer();
    renderGridLayer();
    g.innerHTML = '';
    const z = getZoomScale() || 1;
    const stroke = 2 / z;
    if (tool || otherToolActive()) selectedId = null;

    const visible = shapes.filter(isDrawn);
    // Areas underneath, lines and spots on top.
    const ordered = [...visible.filter((s) => CLOSED.has(s.kind)), ...visible.filter((s) => !CLOSED.has(s.kind))];
    for (const shape of ordered) {
      const color = colorFor(shape);
      const pts = shape.points.map(toPx);
      const closed = CLOSED.has(shape.kind);
      if (shape.id === selectedId) {
        // Yellow halo under the selected shape so it is obvious which one you are editing.
        const halo =
          shape.kind === 'spot'
            ? el('circle', { cx: pts[0].x, cy: pts[0].y, r: 10 / z, fill: '#facc15', 'fill-opacity': '0.6' })
            : el(closed ? 'polygon' : 'polyline', {
                points: pts.map((p) => `${p.x},${p.y}`).join(' '),
                fill: 'none',
                stroke: '#facc15',
                'stroke-opacity': '0.6',
                'stroke-width': stroke * 4,
                'stroke-linejoin': 'round',
              });
        g.appendChild(halo);
      }
      if (shape.kind === 'spot') {
        g.appendChild(el('circle', { cx: pts[0].x, cy: pts[0].y, r: 4 / z, fill: color, stroke: '#fff', 'stroke-width': 1 / z }));
        g.appendChild(label(pts[0], fmtElev(shape.elevation), color, z, 7));
      } else {
        g.appendChild(
          el(closed ? 'polygon' : 'polyline', {
            points: pts.map((p) => `${p.x},${p.y}`).join(' '),
            fill: closed ? color : 'none',
            'fill-opacity': closed ? (shape.kind === 'limit' ? '0.04' : '0.12') : '0',
            stroke: color,
            'stroke-width': closed ? stroke * 1.5 : stroke,
            'stroke-linejoin': 'round',
            'stroke-dasharray': closed ? `${8 / z} ${5 / z}` : '',
          })
        );
        if (shape.kind === 'contour') {
          g.appendChild(label(pts[Math.floor(pts.length / 2)], fmtElev(shape.elevation), color, z, 0));
        } else if (shape.kind === 'pad' || shape.kind === 'removal' || shape.kind === 'section') {
          g.appendChild(label(centroid(pts), areaLabelText(shape), color, z, 0));
        } else if (shape.kind === 'hole') {
          g.appendChild(label(centroid(pts), 'Hole', color, z, 0));
        }
      }
      if (!tool) {
        // Wide invisible target so a thin line is easy to click.
        const hit =
          shape.kind === 'spot'
            ? el('circle', { cx: pts[0].x, cy: pts[0].y, r: 10 / z, fill: 'transparent', 'pointer-events': 'all' })
            : el(closed ? 'polygon' : 'polyline', {
                points: pts.map((p) => `${p.x},${p.y}`).join(' '),
                fill: 'none',
                stroke: 'transparent',
                'stroke-width': 14 / z,
                'stroke-linejoin': 'round',
                'pointer-events': 'stroke',
              });
        hit.setAttribute('class', 'earthwork-hit');
        hit.setAttribute('data-shape-id', shape.id);
        g.appendChild(hit);
      }
    }
    const sel = selectedShape();
    if (sel && !tool) {
      const color = colorFor(sel);
      const n = vertexCount(sel);
      for (let i = 0; i < n; i++) {
        const p = toPx(sel.points[i]);
        const h = el('circle', {
          cx: p.x,
          cy: p.y,
          r: 6 / z,
          fill: '#fff',
          stroke: color,
          'stroke-width': 2 / z,
          'pointer-events': 'all',
        });
        h.setAttribute('class', 'earthwork-handle');
        h.setAttribute('data-idx', i);
        g.appendChild(h);
      }
    }
    renderDraft(g, z);
    renderPlacement();
  }

  function label(p, text, color, z, dx) {
    const t = el('text', {
      x: p.x + dx / z,
      y: p.y - 3 / z,
      fill: color,
      stroke: '#fff',
      'stroke-width': 3 / z,
      'paint-order': 'stroke',
      'font-size': 12 / z,
      'font-weight': '700',
      'font-family': 'system-ui, sans-serif',
    });
    t.textContent = text;
    return t;
  }

  function draftColor() {
    return tool === 'contour' || tool === 'spot' ? COLORS[surface] : COLORS[tool];
  }

  function renderDraft(g, z) {
    if (!tool || draft.length === 0) return;
    const color = draftColor();
    const pts = draft.map(toPx);
    const all = livePt ? [...pts, toPx(livePt)] : pts;
    g.appendChild(
      el('polyline', {
        points: all.map((p) => `${p.x},${p.y}`).join(' '),
        fill: 'none',
        stroke: color,
        'stroke-width': 2.5 / z,
        'stroke-dasharray': `${6 / z} ${4 / z}`,
      })
    );
    for (const p of pts) g.appendChild(el('circle', { cx: p.x, cy: p.y, r: 3.5 / z, fill: color }));
  }

  // ---------- Selecting and editing a drawn shape ----------
  function selectedShape() {
    return selectedId == null ? null : shapes.find((s) => s.id === selectedId) || null;
  }

  // A contour traced as a closed loop repeats its first point at the end;
  // that repeat is not a separate vertex to drag or delete.
  function loopClosed(shape) {
    const pts = shape.points;
    return shape.kind === 'contour' && pts.length > 2 && pts[0].x === pts[pts.length - 1].x && pts[0].y === pts[pts.length - 1].y;
  }

  function vertexCount(shape) {
    return loopClosed(shape) ? shape.points.length - 1 : shape.points.length;
  }

  function minVertices(shape) {
    if (shape.kind === 'spot') return 1;
    return CLOSED.has(shape.kind) ? 3 : 2;
  }

  function hasElevation(shape) {
    return shape.kind === 'contour' || shape.kind === 'spot' || shape.kind === 'pad';
  }

  function hasThickness(shape) {
    return shape.kind === 'removal' || shape.kind === 'section';
  }

  function select(id) {
    if (selectedId === id) return;
    selectedId = id;
    render();
    renderPane();
  }

  // Anything that changes the drawn shapes makes an earlier calculation out of date.
  function touched() {
    cancelPlacement();
    if (result) {
      resultStale = true;
      renderResultPane();
    }
  }

  async function patchShape(shape, fields) {
    try {
      const { shape: updated } = await api('PATCH', `${base}/shapes/${shape.id}`, fields);
      Object.assign(shape, updated);
    } catch (err) {
      showToast(`Could not save: ${err.message}`, 'error');
      await loadShapes(); // put back what the server has
      return;
    }
    touched();
    render();
    renderPane();
  }

  async function deleteSelected() {
    const s = selectedShape();
    if (!s) return;
    selectedId = null;
    await deleteShapes([s.id]);
  }

  function setSelectedElevation(value) {
    const s = selectedShape();
    if (!s || !hasElevation(s) || value == null) return;
    patchShape(s, { elevation: value });
  }

  function distToSegment(p, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
    const proj = { x: a.x + t * dx, y: a.y + t * dy };
    return { dist: Math.hypot(p.x - proj.x, p.y - proj.y), proj };
  }

  // Double-click on a line: add a vertex there (on the line, so the shape
  // does not change until you drag it).
  function addVertexAt(shape, pdfPt) {
    if (shape.kind === 'spot') return;
    const pts = shape.points;
    const segs = CLOSED.has(shape.kind) ? pts.length : pts.length - 1;
    let best = null;
    for (let i = 0; i < segs; i++) {
      const r = distToSegment(pdfPt, pts[i], pts[(i + 1) % pts.length]);
      if (!best || r.dist < best.dist) best = { ...r, i };
    }
    if (!best) return;
    const next = pts.map((p) => ({ ...p }));
    next.splice(best.i + 1, 0, { x: round(best.proj.x), y: round(best.proj.y) });
    shape.points = next;
    render();
    patchShape(shape, { points: next });
  }

  function removeVertex(shape, idx) {
    if (vertexCount(shape) <= minVertices(shape)) {
      showToast(`That shape needs at least ${minVertices(shape)} points.`, 'error');
      return;
    }
    const closed = loopClosed(shape);
    const next = shape.points.map((p) => ({ ...p }));
    next.splice(idx, 1);
    if (closed) {
      if (idx === 0) next[next.length - 1] = { ...next[0] }; // keep the loop closed on the new first point
      if (next.length <= 2) return;
    }
    shape.points = next;
    render();
    patchShape(shape, { points: next });
  }

  function startVertexDrag(e) {
    const handle = e.target.closest && e.target.closest('.earthwork-handle');
    const shape = selectedShape();
    if (tool || !handle || !shape || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    drag = { shape, idx: Number(handle.dataset.idx), moved: false, wasClosed: loopClosed(shape) };
    const move = (ev) => {
      if (!drag) return;
      const pt = toPdf(getSvgPoint(ev));
      const np = { x: round(pt.x), y: round(pt.y) };
      const pts = drag.shape.points;
      pts[drag.idx] = np;
      // A closed loop's last point repeats the first; keep them together.
      if (drag.wasClosed && drag.idx === 0) pts[pts.length - 1] = { ...np };
      drag.moved = true;
      render();
    };
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      const d = drag;
      drag = null;
      if (d && d.moved) {
        justDragged = true;
        setTimeout(() => {
          justDragged = false;
        }, 0);
        patchShape(d.shape, { points: d.shape.points });
      }
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  }

  function onSelectClick(e) {
    if (tool) return;
    if (justDragged) {
      justDragged = false;
      e.stopPropagation();
      return;
    }
    const t = e.target;
    if (t.closest && t.closest('.earthwork-handle')) {
      e.stopPropagation();
      return;
    }
    const hit = t.closest && t.closest('[data-shape-id]');
    if (hit) {
      e.stopPropagation();
      select(Number(hit.dataset.shapeId));
    } else if (selectedId != null && t === getSvg()) {
      select(null);
    }
  }

  function onSelectDblClick(e) {
    if (tool) return;
    const t = e.target;
    const handle = t.closest && t.closest('.earthwork-handle');
    const shape = selectedShape();
    if (handle && shape) {
      e.preventDefault();
      e.stopPropagation();
      removeVertex(shape, Number(handle.dataset.idx));
      return;
    }
    const hit = t.closest && t.closest('[data-shape-id]');
    if (hit) {
      e.preventDefault();
      e.stopPropagation();
      const target = shapes.find((s) => s.id === Number(hit.dataset.shapeId));
      if (!target) return;
      select(target.id);
      addVertexAt(target, toPdf(getSvgPoint(e)));
    }
  }

  // Keys while a shape is selected and no tool is armed.
  function onSelectedKey(e) {
    const s = selectedShape();
    if (!s || typing() || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      deleteSelected();
    } else if (e.key === 'Escape') {
      select(null);
    } else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && hasElevation(s)) {
      e.preventDefault();
      setSelectedElevation(stepElevation(s.elevation, interval(), e.key === 'ArrowUp' ? 1 : -1));
    }
  }

  // ---------- Server ----------
  async function loadJobs() {
    ({ jobs } = await api('GET', `${base}/jobs`));
    const saved = Number(localStorage.getItem(storageKey));
    job = jobs.find((j) => j.id === saved) || jobs[0] || null;
    await loadShapes(true);
  }

  async function loadShapes(resetResult) {
    shapes = [];
    selectedId = null;
    if (resetResult) clearResult();
    if (job) {
      try {
        ({ shapes } = await api('GET', `${base}/jobs/${job.id}/shapes?sheetId=${sheetId}`));
      } catch (err) {
        showToast(err.message, 'error');
      }
    }
    touched();
    render();
    renderPane();
  }

  async function saveShape(body) {
    try {
      const { shape } = await api('POST', `${base}/jobs/${job.id}/shapes`, { sheet_id: Number(sheetId), ...body });
      shapes.push(shape);
      hiddenGroups.delete(hideKey(shape)); // don't let a new one vanish into a hidden group
      undoStack.push(shape.id);
      touched();
      render();
      renderPane();
    } catch (err) {
      showToast(`Could not save: ${err.message}`, 'error');
    }
  }

  async function deleteShapes(ids) {
    if (ids.length === 0) return;
    try {
      await api('DELETE', `${base}/jobs/${job.id}/shapes`, { ids });
      shapes = shapes.filter((s) => !ids.includes(s.id));
      undoStack = undoStack.filter((id) => !ids.includes(id));
      touched();
      render();
      renderPane();
    } catch (err) {
      showToast(`Could not delete: ${err.message}`, 'error');
    }
  }

  // ---------- Arming / tools ----------
  function arm(nextTool) {
    if (!job) {
      showToast('Create an earthwork job first.', 'error');
      return;
    }
    if (tool === nextTool) {
      disarm();
      return;
    }
    if (onArm() === false) return;
    cancelPlacement();
    selectedId = null;
    if (TOOL_SURFACE[nextTool]) {
      tool = null;
      draft = [];
      setSurface(TOOL_SURFACE[nextTool]);
    }
    tool = nextTool;
    draft = [];
    livePt = null;
    attachListeners();
    getSvg().style.cursor = 'crosshair'; // markups.js owns this inline style otherwise
    if (needsArea()) {
      ui.areaLabel.value = areaDefaults[tool].label;
      ui.areaThick.value = fmtElev(areaDefaults[tool].thickness);
    }
    updateToolButtons();
    renderPane();
    render();
    if (needsElevation() && elevation == null) {
      focusElevation();
      showToast('Type the starting elevation, then press Enter and start clicking.');
    } else if (needsArea() && areaDefaults[tool].thickness == null) {
      ui.areaThick.focus();
      showToast('Type the thickness (inches), then press Enter and start clicking.');
    }
  }

  function disarm() {
    closeToolMenu();
    if (!tool && draft.length === 0) return;
    tool = null;
    draft = [];
    livePt = null;
    hideBadge();
    getSvg().style.cursor = '';
    if (onDisarm) onDisarm();
    updateToolButtons();
    renderPane();
    render();
  }

  function needsElevation() {
    return tool === 'contour' || tool === 'spot' || tool === 'pad';
  }

  function needsArea() {
    return tool === 'removal' || tool === 'section';
  }

  function updateToolButtons() {
    if (!ui.toolGrid) return;
    ui.toolGrid.querySelectorAll('.tool-btn').forEach((b) => b.classList.toggle('active', b.dataset.tool === tool));
  }

  // ---------- Elevation entry ----------
  function focusElevation() {
    const input = ui.elevInput;
    if (!input) return;
    input.focus();
    input.select();
  }

  function setElevation(value) {
    elevation = value;
    if (ui.elevInput) ui.elevInput.value = fmtElev(value);
    updateBadge();
  }

  function commitElevationInput() {
    const n = parseElevation(ui.elevInput.value);
    if (n == null) {
      if (ui.elevInput.value.trim() !== '') showToast('That is not a number - elevation unchanged.', 'error');
      ui.elevInput.value = fmtElev(elevation);
      return;
    }
    setElevation(n);
  }

  function interval() {
    return job && job.contour_interval > 0 ? job.contour_interval : 1;
  }

  function stepFromKeyboard(direction) {
    if (elevation == null) return;
    setElevation(stepElevation(elevation, interval(), direction));
  }

  // "Next": done with this elevation, ready for another. Focuses the box so the
  // next keystroke is a typed value (or an up/down arrow).
  function next() {
    if (needsElevation()) focusElevation();
    else if (needsArea()) {
      ui.areaThick.focus();
      ui.areaThick.select();
    }
  }

  // ---------- Cursor badge ----------
  function ensureBadge() {
    if (badge) return badge;
    badge = document.createElement('div');
    badge.className = 'earthwork-badge';
    badge.style.display = 'none';
    document.body.appendChild(badge);
    return badge;
  }

  function updateBadge(evt) {
    if (!tool) return;
    const b = ensureBadge();
    if (evt) {
      b.style.left = `${evt.clientX + 16}px`;
      b.style.top = `${evt.clientY + 16}px`;
    }
    if (needsElevation()) {
      b.textContent = elevation == null ? 'type elevation' : `${tool === 'pad' ? 'Pad ' : ''}${fmtElev(elevation)}`;
    } else if (needsArea()) {
      const d = areaDefaults[tool];
      b.textContent = `${d.label || TOOL_NAMES[tool]} ${d.thickness == null ? '?' : fmtElev(d.thickness)}"`;
    } else {
      b.textContent = TOOL_NAMES[tool];
    }
    b.style.background = draftColor();
    b.style.display = '';
  }

  function hideBadge() {
    if (badge) badge.style.display = 'none';
  }

  // ---------- Placement ----------
  function minPoints() {
    return CLOSED.has(tool) ? 3 : 2;
  }

  function finishDraft() {
    if (!tool || tool === 'spot') return;
    if (draft.length < minPoints()) {
      showToast(`A ${TOOL_NAMES[tool].toLowerCase()} needs at least ${minPoints()} points.`, 'error');
      return;
    }
    const points = draft.map((p) => ({ x: round(p.x), y: round(p.y) }));
    if (tool === 'contour') {
      saveShape({ kind: 'contour', surface, elevation, points });
    } else if (tool === 'pad') {
      saveShape({ kind: 'pad', surface: 'proposed', elevation, points });
    } else if (needsArea()) {
      const d = areaDefaults[tool];
      if (!(d.thickness > 0)) {
        showToast('Enter a thickness (inches) first.', 'error');
        ui.areaThick.focus();
        return;
      }
      saveShape({ kind: tool, label: d.label.trim() || null, thickness: d.thickness, points });
    } else {
      saveShape({ kind: tool, points });
    }
    draft = [];
    livePt = null;
    render();
  }

  function round(n) {
    return Math.round(n * 100) / 100;
  }

  // The other tools arm themselves in many places; rather than hook each one,
  // earthwork steps aside the moment it sees one of them is active.
  function yieldToOtherTool() {
    if (!tool || !otherToolActive()) return false;
    disarm();
    return true;
  }

  function onClick(e) {
    if (!tool || yieldToOtherTool()) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    if (needsElevation() && elevation == null) {
      focusElevation();
      showToast('Type the elevation first.', 'error');
      return;
    }
    if (needsArea() && !(areaDefaults[tool].thickness > 0)) {
      ui.areaThick.focus();
      showToast('Enter a thickness (inches) first.', 'error');
      return;
    }
    const pt = toPdf(getSvgPoint(e));

    if (tool === 'spot') {
      saveShape({ kind: 'spot', surface, elevation, points: [{ x: round(pt.x), y: round(pt.y) }] });
      return;
    }

    const z = getZoomScale() || 1;
    const nearPdf = (a) => Math.hypot(a.x - pt.x, a.y - pt.y) * getRenderScale() * z < 8;
    // Clicking the first point closes a loop; clicking the last point again
    // (a double-click) just finishes. Both avoid stacking duplicate points.
    if (draft.length >= 3 && nearPdf(draft[0])) {
      if (tool === 'contour') draft.push({ ...draft[0] });
      finishDraft();
      return;
    }
    if (draft.length >= 1 && nearPdf(draft[draft.length - 1])) {
      if (draft.length >= minPoints()) finishDraft();
      return;
    }
    draft.push(pt);
    render();
  }

  function onMove(e) {
    if (!tool || yieldToOtherTool()) return;
    updateBadge(e);
    if (draft.length > 0) {
      livePt = toPdf(getSvgPoint(e));
      render();
    }
  }

  function typing() {
    const a = document.activeElement;
    return !!a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT' || a.isContentEditable);
  }

  function undoLast() {
    if (draft.length > 0) {
      draft.pop();
      render();
      return;
    }
    // Only undo something you can see on the drawing.
    const id = [...undoStack].reverse().find((i) => shapes.some((s) => s.id === i && isDrawn(s)));
    if (id != null) deleteShapes([id]);
  }

  // ---------- Right-click menu while a tool is armed ----------
  // Same choices and behaviour as the take-off one: Stop saves a trace that
  // already makes a valid shape; "Cancel trace" (or Escape) throws it away.
  function showToolMenu(x, y) {
    closeToolMenu();
    document.getElementById('takeoff-context-menu')?.remove();
    const menu = document.createElement('div');
    menu.id = 'takeoff-context-menu'; // shares the take-off menu's styling
    menu.innerHTML = `
      <button type="button" data-action="stop">Stop</button>
      ${draft.length ? '<button type="button" data-action="undo">Undo last point</button><button type="button" data-action="cancel">Cancel trace</button>' : ''}`;
    document.body.appendChild(menu);
    menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - menu.offsetWidth - 4))}px`;
    menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - menu.offsetHeight - 4))}px`;

    const listeners = new AbortController();
    toolMenu = () => {
      toolMenu = null;
      listeners.abort();
      menu.remove();
    };
    const opts = { capture: true, signal: listeners.signal };
    // The click that dismisses the menu must not also place a point.
    window.addEventListener(
      'click',
      (e) => {
        if (menu.contains(e.target)) return;
        e.stopPropagation();
        e.preventDefault();
        closeToolMenu();
      },
      opts
    );
    window.addEventListener(
      'mousedown',
      (e) => {
        if (e.button !== 0 && !menu.contains(e.target)) closeToolMenu(); // pan, or reopen elsewhere
      },
      opts
    );

    const on = (action, run) =>
      menu.querySelector(`[data-action="${action}"]`)?.addEventListener('click', () => {
        closeToolMenu();
        run();
      });
    on('stop', stopTool);
    on('undo', () => {
      draft.pop();
      if (!draft.length) livePt = null;
      render();
    });
    on('cancel', () => {
      draft = [];
      livePt = null;
      render();
    });
  }

  function closeToolMenu() {
    if (toolMenu) toolMenu();
  }

  function stopTool() {
    if (tool && tool !== 'spot' && draft.length >= minPoints()) {
      finishDraft();
      if (draft.length) return; // could not save (e.g. no thickness) - keep the trace
    }
    disarm();
  }

  function onKey(e) {
    if (toolMenu) {
      closeToolMenu();
      if (e.key === 'Escape') {
        // Escape closes the menu, not the trace.
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
    }
    if (!tool) {
      onSelectedKey(e);
      return;
    }
    if (yieldToOtherTool()) return;
    const inElevation = document.activeElement === ui.elevInput;

    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'z' && !typing()) {
      // Capture phase: keeps Ctrl+Z from also undoing a take-off.
      e.preventDefault();
      e.stopImmediatePropagation();
      undoLast();
      return;
    }

    if (inElevation) {
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        commitElevationInput();
        stepFromKeyboard(e.key === 'ArrowUp' ? 1 : -1);
        ui.elevInput.select();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        commitElevationInput();
        ui.elevInput.blur();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        commitElevationInput();
        ui.elevInput.blur();
      }
      return;
    }
    if (typing() || e.ctrlKey || e.metaKey || e.altKey) return;

    // Same as the up/down buttons: step the elevation for the next line.
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && needsElevation()) {
      e.preventDefault();
      stepFromKeyboard(e.key === 'ArrowUp' ? 1 : -1);
      return;
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      finishDraft();
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      if (draft.length > 0) {
        draft = [];
        livePt = null;
        render();
      } else {
        disarm();
      }
    } else if (e.key === 'Backspace') {
      e.preventDefault();
      undoLast();
    } else if (e.key === 'n' || e.key === 'N') {
      e.preventDefault();
      next();
    } else if ((e.key === 'c' || e.key === 'C') && tool === 'contour' && draft.length >= 3) {
      e.preventDefault();
      draft.push({ ...draft[0] });
      finishDraft();
    }
  }

  function attachListeners() {
    if (listenersAttached) return;
    listenersAttached = true;
    const svg = getSvg();
    // Capture so a markup under the cursor never swallows the click, same
    // approach as the measure tool.
    svg.addEventListener('click', onClick, true);
    svg.addEventListener('mousemove', onMove);
    svg.addEventListener('mouseleave', () => {
      hideBadge();
      hideTip();
    });
    svg.addEventListener('mousemove', onTipMove);
    // Selecting / editing drawn shapes (only active while no tool is armed).
    svg.addEventListener('click', onSelectClick);
    svg.addEventListener('dblclick', onSelectDblClick);
    svg.addEventListener('mousedown', startVertexDrag);
    // Right-drag pans while a tool is armed (left places points), so the
    // browser's context menu would otherwise pop up when the drag ends.
    svg.addEventListener('contextmenu', (e) => {
      if (tool) e.preventDefault();
    });
    document.getElementById('zoom-wrap').addEventListener(
      'contextmenu',
      (e) => {
        if (!tool || yieldToOtherTool()) return;
        e.preventDefault();
        e.stopPropagation();
        if (!dragMoved()) showToolMenu(e.clientX, e.clientY); // not after a right-drag pan
      },
      true
    );
    window.addEventListener('keydown', onKey, true);
  }

  // ---------- Calculation ----------
  function clearResult() {
    cancelPlacement();
    result = null;
    resultStale = false;
    resultImageUrl = null;
    hideTip();
    if (getSvg()) {
      renderResultLayer();
      renderGridLayer();
    }
    renderResultPane();
  }

  function bandIndex(a) {
    let b = -1;
    for (let i = 0; i < BAND_EDGES.length; i++) if (a >= BAND_EDGES[i]) b = i;
    return b;
  }

  // Paints the depth grid into a canvas (red = cut, blue = fill, gray = no
  // existing data) and returns a data URL to use as the overlay image.
  function buildResultImage(res, alpha = 255) {
    const { W, H, depth, mask } = res.grid;
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx2 = canvas.getContext('2d');
    const img = ctx2.createImageData(W, H);
    const fillRgb = FILL_COLORS.map(hexToRgb);
    const cutRgb = CUT_COLORS.map(hexToRgb);
    for (let k = 0; k < W * H; k++) {
      if (!mask[k]) continue;
      const d = depth[k];
      const o = k * 4;
      if (Number.isNaN(d)) {
        img.data[o] = 107;
        img.data[o + 1] = 114;
        img.data[o + 2] = 128;
        img.data[o + 3] = Math.min(alpha, 200);
        continue;
      }
      const b = bandIndex(Math.abs(d));
      if (b < 0) continue;
      const rgb = d > 0 ? fillRgb[b] : cutRgb[b];
      img.data[o] = rgb[0];
      img.data[o + 1] = rgb[1];
      img.data[o + 2] = rgb[2];
      img.data[o + 3] = alpha;
    }
    ctx2.putImageData(img, 0, 0);
    const url = canvas.toDataURL('image/png');
    canvas.width = 0;
    canvas.height = 0;
    return url;
  }

  async function calculate() {
    const feetPerInch = getFeetPerInch();
    if (!feetPerInch) {
      showToast('Set the sheet scale first (Measure section).', 'error');
      return;
    }
    ui.calcBtn.disabled = true;
    ui.calcBtn.textContent = 'Calculating...';
    await new Promise((r) => setTimeout(r, 30)); // let the button repaint before the heavy loop
    try {
      const res = computeEarthwork({ shapes, ftPerPt: feetPerInch / 72, Delaunator: window.Delaunator });
      if (!res.ok) {
        showToast(res.error, 'error');
        clearResult();
      } else {
        if (hasScaleZones()) {
          res.warnings.push("This sheet has more than one scale - Earthwork uses the sheet's main scale everywhere.");
        }
        result = res;
        resultStale = false;
        resultImageUrl = buildResultImage(res);
        showResult = true;
        gridKey = '';
        renderResultLayer();
        renderGridLayer();
        renderResultPane();
      }
    } catch (err) {
      showToast(`Calculation failed: ${err.message}`, 'error');
    } finally {
      ui.calcBtn.disabled = false;
      ui.calcBtn.textContent = 'Calculate cut / fill';
    }
  }

  function renderResultPane() {
    if (!ui.result) return;
    if (!result || !result.ok) {
      ui.result.innerHTML = '';
      return;
    }
    const t = result.totals;
    const adj = adjustedTotals(t, job ? job.shrink_pct : 0, job ? job.swell_pct : 0);
    const html = [];
    if (resultStale) html.push('<div class="earthwork-warn">Drawing changed since this was calculated - press Calculate again.</div>');
    for (const w of result.warnings) html.push(`<div class="earthwork-warn">${esc(w)}</div>`);
    html.push(`<table class="earthwork-table">
      <tr><td>Cut</td><td>${fmtNum(t.cutCY)} CY</td></tr>
      <tr><td>Fill</td><td>${fmtNum(t.fillCY)} CY</td></tr>
      <tr class="earthwork-net"><td>Net</td><td>${fmtNum(Math.abs(adj.netBankCY))} CY ${adj.netBankCY >= 0 ? 'cut (export)' : 'fill (import)'}</td></tr>
    </table>`);
    if (job && (job.shrink_pct || job.swell_pct)) {
      html.push(`<table class="earthwork-table earthwork-adj">
        <tr><td>Fill needed (bank, +${fmtNum(job.shrink_pct, 1)}% shrink)</td><td>${fmtNum(adj.fillBankNeededCY)} CY</td></tr>
        <tr><td>Net after shrink</td><td>${fmtNum(Math.abs(adj.netAdjustedCY))} CY ${adj.netAdjustedCY >= 0 ? 'export' : 'import'}</td></tr>
        <tr><td>Cut hauled loose (+${fmtNum(job.swell_pct, 1)}% swell)</td><td>${fmtNum(adj.cutLooseCY)} CY</td></tr>
      </table>`);
    }
    html.push(`<div class="muted earthwork-small">Area inside limit ${fmtNum(t.areaSF)} SF. Deepest cut ${fmtNum(t.maxCutFt, 1)} ft, highest fill ${fmtNum(t.maxFillFt, 1)} ft. Cells ${fmtNum(result.grid.cellFt, 1)} ft square.</div>`);
    if (result.removals.length) {
      html.push('<div class="earthwork-sub">Removals</div><table class="earthwork-table">');
      for (const r of result.removals) {
        html.push(`<tr><td>${esc(r.label || 'Removal')} ${fmtElev(r.thicknessIn)}"</td><td>${fmtNum(r.areaSF)} SF &middot; ${fmtNum(r.cy)} CY</td></tr>`);
      }
      html.push('</table>');
    }
    if (result.sections.length) {
      html.push('<div class="earthwork-sub">New sections</div><table class="earthwork-table">');
      for (const r of result.sections) {
        html.push(`<tr><td>${esc(r.label || 'Section')} ${fmtElev(r.thicknessIn)}"</td><td>${fmtNum(r.areaSF)} SF &middot; ${fmtNum(r.cy)} CY</td></tr>`);
      }
      html.push('</table>');
    }
    html.push(`<label class="row earthwork-show"><input type="checkbox" id="ew-show" ${showResult ? 'checked' : ''}> Show on drawing</label>`);
    html.push(`<div class="earthwork-gridrow row">
      <label class="row" style="gap:6px;"><input type="checkbox" id="ew-grid-show" ${showGrid ? 'checked' : ''}> +/- grid</label>
      <span class="muted earthwork-small">every</span>
      <input type="text" id="ew-grid-size" inputmode="decimal" value="${esc(gridSpacing())}" style="width:56px;">
      <span class="muted earthwork-small">ft</span>
    </div><div class="muted earthwork-small" id="ew-grid-note"></div>`);
    html.push(legendHtml());
    html.push('<button type="button" id="ew-export" class="primary" style="width:100%; margin-top:8px;">Export drawing...</button>');
    html.push('<button type="button" id="ew-clear-result" style="width:100%; margin-top:8px;">Clear results</button>');
    ui.result.innerHTML = html.join('');
    ui.result.querySelector('#ew-show').addEventListener('change', (e) => {
      showResult = e.target.checked;
      renderResultLayer();
    });
    ui.result.querySelector('#ew-export').addEventListener('click', openExport);
    ui.result.querySelector('#ew-clear-result').addEventListener('click', clearResult);
    ui.gridNote = ui.result.querySelector('#ew-grid-note');
    ui.result.querySelector('#ew-grid-show').addEventListener('change', (e) => {
      showGrid = e.target.checked;
      renderGridLayer();
    });
    const sizeInput = ui.result.querySelector('#ew-grid-size');
    const applySize = async () => {
      const n = parseElevation(sizeInput.value);
      if (!(n > 0)) {
        sizeInput.value = gridSpacing();
        showToast('Grid size must be more than zero.', 'error');
        return;
      }
      if (n === gridSpacing()) return;
      try {
        const { job: updated } = await api('PATCH', `${base}/jobs/${job.id}`, { grid_spacing: n });
        jobs = jobs.map((j) => (j.id === updated.id ? updated : j));
        job = updated;
      } catch (err) {
        showToast(err.message, 'error');
        return;
      }
      showGrid = true;
      ui.result.querySelector('#ew-grid-show').checked = true;
      renderGridLayer();
    };
    sizeInput.addEventListener('change', applySize);
    sizeInput.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        sizeInput.blur();
      }
    });
    gridKey = '';
    renderGridLayer();
  }

  // ---------- Export ----------
  let placing = null; // { options, rows, x, y, w, grid, gridSize, bar } while the export is being laid out

  function openExport() {
    if (!result || !result.ok) return;
    if (resultStale) {
      showToast('The drawing changed since this was calculated - press Calculate again first.', 'error');
      return;
    }
    disarm();
    select(null);
    cancelPlacement();
    const check = (id, text) => `<label class="row earthwork-check"><input type="checkbox" id="ew-x-${id}" checked> ${text}</label>`;
    ctx.openModal(`
      <h2>Export earthwork drawing</h2>
      ${check('existing', 'Existing contours and spots')}
      ${check('proposed', 'Proposed contours, spots and pads')}
      ${check('limit', 'Limit of work and holes')}
      ${check('areas', 'Removal and new-section areas')}
      ${check('colors', 'Cut / fill colors')}
      ${check('grid', '+/- grid')}
      <div class="field" style="margin:6px 0 0 24px;"><label>Grid spacing (ft)</label><input id="ew-x-spacing" inputmode="decimal" value="${esc(gridSpacing())}"></div>
      ${check('calcs', 'Calculations (you place them on the drawing next)')}
      <p class="muted earthwork-small">With the grid or calculations on, you set their size and position on the drawing before the PDF is made.</p>
      <p class="error" id="ew-x-error" style="display:none;"></p>
      <div class="modal-actions">
        <button type="button" id="ew-x-cancel">Cancel</button>
        <button type="button" class="primary" id="ew-x-go">Next: lay out on drawing</button>
      </div>`);
    const $ = (id) => document.getElementById(`ew-x-${id}`);
    const go = $('go');
    const relabel = () => (go.textContent = $('calcs').checked || $('grid').checked ? 'Next: lay out on drawing' : 'Export PDF');
    $('calcs').addEventListener('change', relabel);
    $('grid').addEventListener('change', relabel);
    $('cancel').addEventListener('click', ctx.closeModal);
    go.addEventListener('click', () => {
      const options = {};
      for (const key of ['existing', 'proposed', 'limit', 'areas', 'colors', 'grid', 'calcs']) options[key] = $(key).checked;
      const fail = (message) => {
        $('error').textContent = message;
        $('error').style.display = 'block';
      };
      if (options.grid) {
        options.spacing = parseElevation($('spacing').value);
        if (!(options.spacing > 0)) return fail('Grid spacing must be more than zero.');
        if (!gridPoints(options.spacing).points) return fail('That grid is too dense - use a larger spacing.');
      }
      ctx.closeModal();
      if (options.calcs || options.grid) startPlacement(options);
      else downloadExport(options, null);
    });
  }

  // The lines of the calculations box.
  function calcRows(options) {
    const t = result.totals;
    const adj = adjustedTotals(t, job.shrink_pct, job.swell_pct);
    const rows = [{ kind: 'title', l: `EARTHWORK - ${job.name}` }];
    const row = (l, r, bold) => rows.push({ kind: 'row', l, r, bold });
    row('Cut', `${fmtNum(t.cutCY)} CY`);
    row('Fill', `${fmtNum(t.fillCY)} CY`);
    row('Net', `${fmtNum(Math.abs(adj.netBankCY))} CY ${adj.netBankCY >= 0 ? 'cut (export)' : 'fill (import)'}`, true);
    if (job.shrink_pct || job.swell_pct) {
      row(`Fill needed (+${fmtNum(job.shrink_pct, 1)}% shrink)`, `${fmtNum(adj.fillBankNeededCY)} CY`);
      row('Net after shrink', `${fmtNum(Math.abs(adj.netAdjustedCY))} CY ${adj.netAdjustedCY >= 0 ? 'export' : 'import'}`);
      row(`Cut hauled loose (+${fmtNum(job.swell_pct, 1)}% swell)`, `${fmtNum(adj.cutLooseCY)} CY`);
    }
    row('Area inside limit', `${fmtNum(t.areaSF)} SF`);
    if (t.uncoveredSF > 0) row('NOT counted (no elevations)', `${fmtNum(t.uncoveredSF)} SF`, true);
    for (const [title, list, fallback] of [['Removals', result.removals, 'Removal'], ['New sections', result.sections, 'Section']]) {
      if (!list.length) continue;
      rows.push({ kind: 'sub', l: title });
      for (const r of list) row(`${r.label || fallback} ${fmtElev(r.thicknessIn)}"`, `${fmtNum(r.areaSF)} SF, ${fmtNum(r.cy)} CY`);
    }
    if (options.colors) {
      const range = `0 to ${BAND_EDGES[BAND_EDGES.length - 1]}+ ft`;
      rows.push({ kind: 'sub', l: 'Depth colors' });
      rows.push({ kind: 'legend', l: 'Cut', r: range, colors: CUT_COLORS });
      rows.push({ kind: 'legend', l: 'Fill', r: range, colors: FILL_COLORS });
    }
    if (options.grid) rows.push({ kind: 'note', l: `Grid ${fmtElev(options.spacing)} ft: depth in feet, + fill, - cut` });
    return rows;
  }

  function boxHeight() {
    return ((placing.rows.reduce((sum, r) => sum + ROW_EM[r.kind], 0) + BOX_PAD_EM) * placing.w) / 24;
  }

  function pageSize() {
    const vb = getSvg().viewBox.baseVal;
    return { w: vb.width / getRenderScale(), h: vb.height / getRenderScale() };
  }

  // Keeps the whole box on the sheet, so none of it is cut off in the PDF.
  function keepOnPage() {
    if (!placing.rows) return;
    const page = pageSize();
    const aspect = boxHeight() / placing.w;
    placing.w = Math.min(placing.w, page.w, page.h / aspect);
    placing.x = Math.max(0, Math.min(placing.x, page.w - placing.w));
    placing.y = Math.max(0, Math.min(placing.y, page.h - boxHeight()));
  }

  function startPlacement(options) {
    const page = pageSize();
    const long = Math.max(page.w, page.h);
    placing = { options, rows: options.calcs ? calcRows(options) : null, w: page.w * 0.2, x: page.w * 0.02, y: page.h * 0.02 };
    keepOnPage();

    let sizeControl = '';
    if (options.grid) {
      placing.grid = gridPoints(options.spacing).points;
      // Start at the last size used, else a readable size that still fits between grid points.
      const min = Math.max(3, long / 700);
      const max = long / 50;
      const saved = Number(localStorage.getItem(GRID_TEXT_KEY)) * long;
      const fits = Math.min(long / 170, (options.spacing / result.ftPerPt) * 0.28);
      placing.gridSize = Math.min(max, Math.max(min, saved || fits));
      sizeControl = `<label class="earthwork-size">Grid number size
        <input type="range" data-size min="${min}" max="${max}" step="0.5" value="${placing.gridSize}"></label>`;
    }
    const what = [options.calcs ? 'Drag the calculations box where you want it (corner resizes).' : '', options.grid ? 'Grid numbers show at the size they will print.' : ''];
    const bar = document.createElement('div');
    bar.className = 'earthwork-place-bar';
    bar.innerHTML = `<span>${what.join(' ').trim()}</span>${sizeControl}
      <button type="button" class="primary" data-act="export">Export PDF</button>
      <button type="button" data-act="cancel">Cancel</button>`;
    bar.addEventListener('input', (e) => {
      if (!placing || !e.target.matches('[data-size]')) return;
      placing.gridSize = Number(e.target.value);
      renderPlacement();
    });
    bar.addEventListener('click', (e) => {
      const act = e.target.dataset.act;
      if (act === 'cancel') cancelPlacement();
      if (act === 'export') {
        const { options: chosen, rows, x, y, w, gridSize } = placing;
        if (gridSize) localStorage.setItem(GRID_TEXT_KEY, String(gridSize / long));
        cancelPlacement();
        downloadExport({ ...chosen, gridSize }, rows ? { x, y, w, rows } : null);
      }
    });
    document.body.appendChild(bar);
    placing.bar = bar;
    renderPlacement();
  }

  // The grid as it will print (same proportions as draw_grid in
  // pyproc/earthwork_export.py). Stands in for the on-screen grid while laying out.
  function renderPlacementGrid() {
    const svg = getSvg();
    const screenGrid = svg.querySelector('#earthwork-grid-layer');
    if (screenGrid) screenGrid.style.display = placing && placing.grid ? 'none' : '';
    let g = svg.querySelector('#earthwork-place-grid');
    if (!placing || !placing.grid) {
      if (g) g.remove();
      return;
    }
    if (!g) g = el('g', { id: 'earthwork-place-grid', 'pointer-events': 'none' });
    svg.appendChild(g);
    const rs = getRenderScale();
    const key = `${placing.gridSize}|${rs}`;
    if (g.dataset.key === key) return;
    g.dataset.key = key;
    g.innerHTML = '';
    const size = placing.gridSize * rs;
    for (const p of placing.grid) {
      const x = p.x * rs;
      const y = p.y * rs;
      g.appendChild(el('circle', { cx: x, cy: y, r: size * 0.14, fill: '#111' }));
      const text = el('text', {
        x: x + size * 0.3,
        y: y - size * 0.2,
        fill: Math.abs(p.d) < 0.05 ? '#111' : p.d > 0 ? '#1d4ed8' : '#b91c1c',
        stroke: '#fff',
        'stroke-width': size * 0.22,
        'paint-order': 'stroke',
        'font-size': size,
        'font-weight': '700',
        'font-family': 'Helvetica, Arial, sans-serif',
      });
      text.textContent = Math.abs(p.d) < 0.05 ? '0.0' : `${p.d > 0 ? '+' : '-'}${Math.abs(p.d).toFixed(1)}`;
      g.appendChild(text);
    }
  }

  function cancelPlacement() {
    if (!placing) return;
    placing.bar.remove();
    placing = null;
    renderPlacement();
  }

  // A preview of the box, drawn over everything while it is being placed.
  function renderPlacement() {
    const svg = getSvg();
    if (!svg) return;
    renderPlacementGrid();
    let g = svg.querySelector('#earthwork-place-layer');
    if (!placing || !placing.rows) {
      if (g) g.remove();
      return;
    }
    if (!g) {
      g = el('g', { id: 'earthwork-place-layer' });
      g.addEventListener('pointerdown', startBoxDrag);
      for (const type of ['click', 'dblclick', 'mousedown']) g.addEventListener(type, (e) => e.stopPropagation());
    }
    svg.appendChild(g);
    g.innerHTML = '';
    const rs = getRenderScale();
    const em = (placing.w / 24) * rs;
    const x = placing.x * rs;
    const y = placing.y * rs;
    const w = placing.w * rs;
    const h = boxHeight() * rs;
    const text = (tx, ty, value, size, attrs) => {
      const t = el('text', { x: tx, y: ty, fill: '#111', 'font-size': size, 'font-family': 'Helvetica, Arial, sans-serif', ...attrs });
      t.textContent = value;
      g.appendChild(t);
    };
    g.appendChild(el('rect', { x, y, width: w, height: h, fill: '#fff', 'fill-opacity': '0.95', stroke: '#111', 'stroke-width': em * 0.08, class: 'earthwork-place-box' }));
    let top = y;
    for (const row of placing.rows) {
      const rh = ROW_EM[row.kind] * em;
      const base = top + rh * 0.72;
      if (row.kind === 'title') {
        g.appendChild(el('rect', { x, y: top, width: w, height: rh, fill: '#111' }));
        text(x + em * 0.7, top + rh * 0.68, row.l, em * 1.15, { fill: '#fff', 'font-weight': '700' });
      } else if (row.kind === 'legend') {
        text(x + em * 0.7, base, row.l, em * 0.95, { 'font-weight': '700' });
        row.colors.forEach((c, i) => g.appendChild(el('rect', { x: x + em * (4 + i * 2.1), y: top + rh * 0.15, width: em * 2, height: rh * 0.7, fill: c })));
        text(x + em * (4.4 + row.colors.length * 2.1), base, row.r, em * 0.8);
      } else {
        const size = em * (row.kind === 'note' ? 0.82 : 1);
        const weight = row.kind === 'sub' || row.bold ? '700' : '400';
        text(x + em * 0.7, base, row.l, size, { 'font-weight': weight });
        if (row.r) text(x + w - em * 0.7, base, row.r, size, { 'font-weight': weight, 'text-anchor': 'end' });
      }
      top += rh;
    }
    const grip = 9 / (getZoomScale() || 1);
    g.appendChild(el('circle', { cx: x + w, cy: y + h, r: grip, fill: '#facc15', stroke: '#111', 'stroke-width': grip / 5, class: 'earthwork-place-grip' }));
  }

  function startBoxDrag(e) {
    if (e.button !== 0 || !placing) return;
    e.preventDefault();
    e.stopPropagation();
    const resizing = e.target.classList.contains('earthwork-place-grip');
    const start = toPdf(getSvgPoint(e));
    const from = { x: placing.x, y: placing.y, w: placing.w };
    const move = (ev) => {
      if (!placing) return;
      const p = toPdf(getSvgPoint(ev));
      if (resizing) {
        placing.w = Math.max(60, from.w + (p.x - start.x));
      } else {
        placing.x = from.x + (p.x - start.x);
        placing.y = from.y + (p.y - start.y);
      }
      keepOnPage();
      renderPlacement();
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  // Everything the server needs to draw, in PDF points.
  function buildExport(options, box) {
    const wanted = (s) => {
      if (s.kind === 'contour' || s.kind === 'spot') return options[s.surface];
      if (s.kind === 'pad') return options.proposed;
      if (s.kind === 'limit' || s.kind === 'hole') return options.limit;
      return options.areas;
    };
    const chosen = shapes.filter(wanted);
    // Areas underneath, lines and spots on top.
    const items = [...chosen.filter((s) => CLOSED.has(s.kind)), ...chosen.filter((s) => !CLOSED.has(s.kind))].map((s) => {
      const item = { type: CLOSED.has(s.kind) ? 'area' : s.kind === 'spot' ? 'dot' : 'line', points: s.points, color: colorFor(s) };
      if (item.type === 'area') {
        item.fill_opacity = s.kind === 'limit' ? 0.03 : options.colors ? 0.04 : 0.12;
        item.label = s.kind === 'hole' ? 'Hole' : areaLabelText(s);
        item.label_at = centroid(s.points);
      } else {
        item.label = fmtElev(s.elevation);
        item.label_at = s.points[Math.floor(s.points.length / 2)];
      }
      return item;
    });
    const data = { version_id: ctx.getVersionId(), items, box };
    if (options.grid) {
      data.grid = gridPoints(options.spacing).points;
      data.grid_size = options.gridSize;
    }
    if (options.colors) {
      const { x0, y0, W, H, cell } = result.grid;
      data.image = { data: buildResultImage(result, 150), x: x0, y: y0, w: W * cell, h: H * cell };
    }
    return data;
  }

  async function downloadExport(options, box) {
    showToast('Building the PDF...');
    try {
      const res = await fetch(`${base}/jobs/${job.id}/export`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildExport(options, box)),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error === 'Not found' ? 'restart the server (start.bat) first' : body.error || `error ${res.status}`);
      }
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = `${ctx.getSheetNumber() || 'sheet'} - ${job.name} - earthwork.pdf`.replace(/[\\/:*?"<>|]+/g, '_');
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (err) {
      showToast(`Export failed: ${err.message}`, 'error');
    }
  }

  function legendHtml() {
    const label = (i) => (i === BAND_EDGES.length - 1 ? `${BAND_EDGES[i]}+ ft` : `${BAND_EDGES[i] === 0.05 ? '0' : BAND_EDGES[i]}-${BAND_EDGES[i + 1]} ft`);
    const row = (colors, title) =>
      `<div class="earthwork-legend-row"><strong>${title}</strong>${colors
        .map((c, i) => `<span class="earthwork-swatch" style="background:${c}" title="${label(i)}"></span>`)
        .join('')}<span class="muted earthwork-small">0 &rarr; ${BAND_EDGES[BAND_EDGES.length - 1]}+ ft</span></div>`;
    return `<div class="earthwork-legend">${row(CUT_COLORS, 'Cut')}${row(FILL_COLORS, 'Fill')}
      <div class="earthwork-legend-row"><span class="earthwork-swatch" style="background:#6b7280"></span><span class="muted earthwork-small">No existing elevations</span></div></div>`;
  }

  // ---------- Pane ----------
  function buildPane(body) {
    paneBody = body;
    body.innerHTML = `
      <p class="muted earthwork-exp">Experimental - cut/fill take-off.</p>
      <div class="field">
        <label>Job</label>
        <div class="row" style="gap:6px;">
          <select id="ew-job-select" style="flex:1;"></select>
          <button type="button" id="ew-job-new" class="icon-btn" title="New earthwork job">+</button>
          <button type="button" id="ew-job-edit" class="icon-btn" title="Job settings" style="display:none;">&#9881;</button>
        </div>
      </div>
      <div id="ew-main" style="display:none;">
        <div class="segmented" id="ew-surface" style="width:100%; margin-bottom:8px;">
          <button type="button" data-surface="existing" class="active" style="flex:1;">Existing</button>
          <button type="button" data-surface="proposed" style="flex:1;">Proposed</button>
        </div>
        <label class="row earthwork-other"><input type="checkbox" id="ew-show-other"> <span id="ew-show-other-text"></span></label>
        <div class="earthwork-tools" id="ew-tool-grid" data-surface="existing">
          ${TOOLS.map((t) => `<button type="button" class="tool-btn" data-tool="${t.id}" title="${esc(t.title)}">${t.label}</button>`).join('')}
        </div>
        <div class="earthwork-elev" id="ew-elev-wrap" style="display:none;">
          <label for="ew-elev">Elevation</label>
          <div class="row" style="gap:6px;">
            <button type="button" id="ew-down" class="icon-btn" title="Down one interval">&#9660;</button>
            <input type="text" id="ew-elev" inputmode="decimal" autocomplete="off" placeholder="e.g. 1230">
            <button type="button" id="ew-up" class="icon-btn" title="Up one interval">&#9650;</button>
          </div>
          <button type="button" id="ew-next" style="width:100%; margin-top:6px;" title="Done with this elevation (N). Then type a value or press the up/down arrow.">Next elevation (N)</button>
        </div>
        <div class="earthwork-elev" id="ew-area-wrap" style="display:none;">
          <label for="ew-area-label">Name</label>
          <input type="text" id="ew-area-label" list="ew-area-names" autocomplete="off" placeholder="e.g. Topsoil" style="font-size:14px; font-weight:400; text-align:left; width:100%;">
          <datalist id="ew-area-names"></datalist>
          <label for="ew-area-thick">Thickness (inches)</label>
          <input type="text" id="ew-area-thick" inputmode="decimal" autocomplete="off" placeholder="e.g. 6" style="width:100%;">
        </div>
        <div class="row" style="gap:6px; margin-top:8px;">
          <button type="button" id="ew-undo" style="flex:1;">Undo last</button>
          <button type="button" id="ew-finish" style="flex:1; display:none;">Finish (Enter)</button>
        </div>
        <div class="earthwork-sel" id="ew-sel" style="display:none;">
          <div class="row" style="justify-content:space-between; align-items:center;">
            <strong id="ew-sel-title"></strong>
            <button type="button" id="ew-sel-done" class="icon-btn">Done</button>
          </div>
          <div id="ew-sel-elev-wrap">
            <label for="ew-sel-elev">Elevation</label>
            <div class="row" style="gap:6px;">
              <button type="button" id="ew-sel-down" class="icon-btn" title="Down one interval">&#9660;</button>
              <input type="text" id="ew-sel-elev" inputmode="decimal" autocomplete="off">
              <button type="button" id="ew-sel-up" class="icon-btn" title="Up one interval">&#9650;</button>
            </div>
            <div class="segmented" id="ew-sel-surface" style="width:100%; margin-top:6px;">
              <button type="button" data-surface="existing" style="flex:1;">Existing</button>
              <button type="button" data-surface="proposed" style="flex:1;">Proposed</button>
            </div>
          </div>
          <div id="ew-sel-area-wrap" style="display:none;">
            <label for="ew-sel-label">Name</label>
            <input type="text" id="ew-sel-label" autocomplete="off" style="font-size:14px; font-weight:400; text-align:left; width:100%;">
            <label for="ew-sel-thick">Thickness (inches)</label>
            <input type="text" id="ew-sel-thick" inputmode="decimal" autocomplete="off" style="width:100%;">
          </div>
          <button type="button" id="ew-sel-delete" class="danger" style="width:100%; margin-top:8px;">Delete this</button>
          <p class="muted earthwork-hint">Drag a point to move it. Double-click the line to add a point, double-click a point to remove it. Up/down arrows change the elevation.</p>
        </div>
        <div class="earthwork-results">
          <button type="button" id="ew-calc" class="primary" style="width:100%;">Calculate cut / fill</button>
          <div id="ew-result"></div>
        </div>
        <div id="ew-summary" class="earthwork-summary"></div>
      </div>`;
    ui.jobSelect = body.querySelector('#ew-job-select');
    ui.main = body.querySelector('#ew-main');
    ui.toolGrid = body.querySelector('#ew-tool-grid');
    ui.elevWrap = body.querySelector('#ew-elev-wrap');
    ui.elevInput = body.querySelector('#ew-elev');
    ui.areaWrap = body.querySelector('#ew-area-wrap');
    ui.areaLabel = body.querySelector('#ew-area-label');
    ui.areaThick = body.querySelector('#ew-area-thick');
    ui.areaNames = body.querySelector('#ew-area-names');
    ui.finishBtn = body.querySelector('#ew-finish');
    ui.summary = body.querySelector('#ew-summary');
    ui.editBtn = body.querySelector('#ew-job-edit');
    ui.calcBtn = body.querySelector('#ew-calc');
    ui.result = body.querySelector('#ew-result');

    ui.jobSelect.addEventListener('change', async () => {
      job = jobs.find((j) => j.id === Number(ui.jobSelect.value)) || null;
      if (job) localStorage.setItem(storageKey, String(job.id));
      disarm();
      await loadShapes(true);
    });
    body.querySelector('#ew-job-new').addEventListener('click', newJob);
    ui.editBtn.addEventListener('click', editJob);
    body.querySelector('#ew-surface').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-surface]');
      if (!btn) return;
      setSurface(btn.dataset.surface);
    });
    body.querySelector('#ew-show-other').addEventListener('change', (e) => {
      showOther = e.target.checked;
      const sel = selectedShape();
      if (sel && !isDrawn(sel)) selectedId = null;
      render();
      renderPane();
    });
    ui.toolGrid.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-tool]');
      if (btn) arm(btn.dataset.tool);
    });
    ui.calcBtn.addEventListener('click', calculate);
    ui.elevInput.addEventListener('change', commitElevationInput);
    ui.elevInput.addEventListener('keydown', (e) => {
      // Arrow/Enter/Escape are handled by the window capture listener (onKey).
      e.stopPropagation();
    });
    body.querySelector('#ew-up').addEventListener('click', () => {
      commitElevationInput();
      stepFromKeyboard(1);
    });
    body.querySelector('#ew-down').addEventListener('click', () => {
      commitElevationInput();
      stepFromKeyboard(-1);
    });
    body.querySelector('#ew-next').addEventListener('click', next);
    body.querySelector('#ew-undo').addEventListener('click', undoLast);
    ui.finishBtn.addEventListener('click', finishDraft);
    ui.summary.addEventListener('click', onSummaryClick);

    // Area (removal / section) fields for the next shape drawn.
    const syncArea = () => {
      if (!needsArea()) return;
      areaDefaults[tool].label = ui.areaLabel.value;
      const n = parseElevation(ui.areaThick.value);
      areaDefaults[tool].thickness = n != null && n > 0 ? n : null;
      updateBadge();
    };
    for (const input of [ui.areaLabel, ui.areaThick]) {
      input.addEventListener('input', syncArea);
      input.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter' || e.key === 'Escape') {
          e.preventDefault();
          input.blur();
        }
      });
    }

    ui.sel = body.querySelector('#ew-sel');
    ui.selTitle = body.querySelector('#ew-sel-title');
    ui.selElevWrap = body.querySelector('#ew-sel-elev-wrap');
    ui.selElev = body.querySelector('#ew-sel-elev');
    ui.selSurface = body.querySelector('#ew-sel-surface');
    ui.selAreaWrap = body.querySelector('#ew-sel-area-wrap');
    ui.selLabel = body.querySelector('#ew-sel-label');
    ui.selThick = body.querySelector('#ew-sel-thick');
    body.querySelector('#ew-sel-done').addEventListener('click', () => select(null));
    body.querySelector('#ew-sel-delete').addEventListener('click', deleteSelected);
    const stepSelected = (dir) => {
      const s = selectedShape();
      if (s && s.elevation != null) setSelectedElevation(stepElevation(s.elevation, interval(), dir));
    };
    body.querySelector('#ew-sel-up').addEventListener('click', () => stepSelected(1));
    body.querySelector('#ew-sel-down').addEventListener('click', () => stepSelected(-1));
    const commitSelElev = () => {
      const n = parseElevation(ui.selElev.value);
      const s = selectedShape();
      if (n == null) {
        if (s) ui.selElev.value = fmtElev(s.elevation);
        showToast('That is not a number - elevation unchanged.', 'error');
        return;
      }
      if (s && n !== s.elevation) setSelectedElevation(n);
    };
    ui.selElev.addEventListener('change', commitSelElev);
    ui.selElev.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        commitSelElev();
        ui.selElev.blur();
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        stepSelected(e.key === 'ArrowUp' ? 1 : -1);
      }
    });
    ui.selSurface.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-surface]');
      const s = selectedShape();
      if (btn && s && btn.dataset.surface !== s.surface) {
        // Follow the line to the surface it was moved to, so it stays selected.
        patchShape(s, { surface: btn.dataset.surface }).then(() => {
          const id = s.id;
          setSurface(s.surface);
          select(id);
        });
      }
    });
    const commitSelArea = () => {
      const s = selectedShape();
      if (!s || !hasThickness(s)) return;
      const n = parseElevation(ui.selThick.value);
      if (!(n > 0)) {
        ui.selThick.value = fmtElev(s.thickness);
        showToast('Thickness must be more than zero.', 'error');
        return;
      }
      const lab = ui.selLabel.value.trim();
      if (n !== s.thickness || lab !== (s.label || '')) patchShape(s, { thickness: n, label: lab || null });
    };
    for (const input of [ui.selLabel, ui.selThick]) {
      input.addEventListener('change', commitSelArea);
      input.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          input.blur();
        }
      });
    }
  }

  // ---------- Reusing another job's take-off (phasing) ----------
  // Two pickers (where this job's existing and proposed come from) plus the
  // limit of work. `others` are the jobs that can be copied from.
  function importFieldsHtml(others) {
    const options = [
      '<option value="">Nothing</option>',
      ...others.flatMap((j) =>
        ['existing', 'proposed'].map((s) => `<option value="${j.id}:${s}">${esc(j.name)} - ${SURFACE_NAMES[s]}</option>`)
      ),
    ].join('');
    return `
      <div class="field"><label>Fill this job's EXISTING from</label><select id="ew-i-existing">${options}</select></div>
      <div class="field"><label>Fill this job's PROPOSED from</label><select id="ew-i-proposed">${options}</select></div>
      <div class="field"><label>Copy the limit of work and holes from</label><select id="ew-i-outline">
        <option value="">Nothing</option>${others.map((j) => `<option value="${j.id}">${esc(j.name)}</option>`).join('')}
      </select></div>
      <p class="muted earthwork-small">Items from every sheet are copied. They are new items: changing them leaves the other job alone.</p>`;
  }

  // The request body for what was picked, or null if nothing was.
  function readImportFields() {
    const sources = [];
    for (const to of ['existing', 'proposed']) {
      const value = document.getElementById(`ew-i-${to}`).value;
      if (!value) continue;
      const [jobId, from] = value.split(':');
      sources.push({ job_id: Number(jobId), from, to });
    }
    const outline = document.getElementById('ew-i-outline').value;
    if (!sources.length && !outline) return null;
    return { sources, outline_job_id: outline ? Number(outline) : null };
  }

  function newJob() {
    disarm();
    ctx.openModal(`
      <h2>New earthwork job</h2>
      <form id="ew-new-form">
        <div class="field"><label>Name</label><input id="ew-n-name" placeholder="e.g. Phase 2" autocomplete="off"></div>
        ${jobs.length ? `<p><strong>Reuse take-off from another job</strong> (optional)</p>${importFieldsHtml(jobs)}` : ''}
        <p class="error" id="ew-n-error" style="display:none;"></p>
        <div class="modal-actions">
          <button type="button" id="ew-n-cancel">Cancel</button>
          <button type="submit" class="primary" id="ew-n-create">Create</button>
        </div>
      </form>`);
    const nameInput = document.getElementById('ew-n-name');
    const error = document.getElementById('ew-n-error');
    const createBtn = document.getElementById('ew-n-create');
    nameInput.focus();
    document.getElementById('ew-n-cancel').addEventListener('click', ctx.closeModal);
    document.getElementById('ew-new-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = nameInput.value.trim();
      if (!name) {
        error.textContent = 'Name is required.';
        error.style.display = 'block';
        return;
      }
      const picked = jobs.length ? readImportFields() : null;
      createBtn.disabled = true;
      try {
        const { job: created, imported } = await api('POST', `${base}/jobs`, { name, import: picked });
        jobs.push(created);
        job = created;
        localStorage.setItem(storageKey, String(job.id));
        ctx.closeModal();
        await loadShapes(true);
        if (picked) showToast(`Job created with ${fmtNum(imported || 0)} copied items.`);
      } catch (err) {
        error.textContent = err.message;
        error.style.display = 'block';
        createBtn.disabled = false;
      }
    });
  }

  // "Import" in job settings: the same pickers, adding to the current job.
  async function importIntoJob(button) {
    const picked = readImportFields();
    if (!picked) {
      showToast('Pick what to import first.', 'error');
      return;
    }
    button.disabled = true;
    try {
      const { shapes: current } = await api('GET', `${base}/jobs/${job.id}/shapes`);
      const has = (surf) => current.some((s) => shapeSurface(s) === surf);
      const doubled = picked.sources.filter((s) => has(s.to)).map((s) => SURFACE_NAMES[s.to].toLowerCase());
      if (picked.outline_job_id && current.some((s) => s.kind === 'limit' || s.kind === 'hole')) doubled.push('limit / hole');
      if (doubled.length) {
        ctx.closeModal();
        const ok = await ctx.confirmModal({
          title: 'Add to what is already there?',
          message: `This job already has ${doubled.join(' and ')} items. Importing adds to them, so importing the same thing twice makes duplicates.`,
          confirmLabel: 'Import anyway',
        });
        if (!ok) return;
      }
      const { imported } = await api('POST', `${base}/jobs/${job.id}/import`, picked);
      if (!doubled.length) ctx.closeModal();
      undoStack = [];
      await loadShapes(true);
      showToast(imported ? `Copied ${fmtNum(imported)} items.` : 'There was nothing to copy from that choice.');
    } catch (err) {
      button.disabled = false;
      showToast(err.message, 'error');
    }
  }

  async function editJob() {
    if (!job) return;
    disarm();
    const others = jobs.filter((j) => j.id !== job.id);
    const html = `
      <h2>Earthwork job</h2>
      <div class="field"><label>Name</label><input id="ew-f-name" value="${esc(job.name)}"></div>
      <div class="field"><label>Contour interval (ft)</label><input id="ew-f-interval" value="${esc(job.contour_interval)}"></div>
      <div class="field"><label>Shrink (%) - extra bank yards needed per yard of compacted fill</label><input id="ew-f-shrink" value="${esc(job.shrink_pct)}"></div>
      <div class="field"><label>Swell (%) - extra volume once cut is loosened for hauling</label><input id="ew-f-swell" value="${esc(job.swell_pct)}"></div>
      <div class="field"><label>Grid spacing (ft) - for the cut/fill grid later</label><input id="ew-f-grid" value="${esc(job.grid_spacing)}"></div>
      <p class="error" id="ew-f-error" style="display:none;"></p>
      <div class="modal-actions">
        <button type="button" class="danger" id="ew-f-delete" style="margin-right:auto;">Delete job</button>
        <button type="button" id="ew-f-cancel">Cancel</button>
        <button type="button" class="primary" id="ew-f-save">Save</button>
      </div>
      ${
        others.length
          ? `<hr><p><strong>Reuse take-off from another job</strong></p>${importFieldsHtml(others)}
             <button type="button" id="ew-f-import" style="width:100%;">Import into this job</button>`
          : ''
      }`;
    ctx.openModal(html);
    const importBtn = document.getElementById('ew-f-import');
    if (importBtn) importBtn.addEventListener('click', () => importIntoJob(importBtn));
    const err = document.getElementById('ew-f-error');
    document.getElementById('ew-f-cancel').addEventListener('click', ctx.closeModal);
    document.getElementById('ew-f-save').addEventListener('click', async () => {
      const name = document.getElementById('ew-f-name').value.trim();
      const contour_interval = parseElevation(document.getElementById('ew-f-interval').value);
      const grid_spacing = parseElevation(document.getElementById('ew-f-grid').value);
      const shrink_pct = parseElevation(document.getElementById('ew-f-shrink').value);
      const swell_pct = parseElevation(document.getElementById('ew-f-swell').value);
      if (!name || !(contour_interval > 0) || !(grid_spacing > 0)) {
        err.textContent = 'Name is required; interval and grid spacing must be more than zero.';
        err.style.display = 'block';
        return;
      }
      if (shrink_pct == null || swell_pct == null) {
        err.textContent = 'Shrink and swell must be numbers (use 0 for none).';
        err.style.display = 'block';
        return;
      }
      try {
        const { job: updated } = await api('PATCH', `${base}/jobs/${job.id}`, { name, contour_interval, grid_spacing, shrink_pct, swell_pct });
        jobs = jobs.map((j) => (j.id === updated.id ? updated : j));
        job = updated;
        ctx.closeModal();
        renderPane();
        renderResultPane();
      } catch (e) {
        err.textContent = e.message;
        err.style.display = 'block';
      }
    });
    document.getElementById('ew-f-delete').addEventListener('click', async () => {
      const ok = await ctx.confirmModal({
        title: `Delete "${job.name}"?`,
        message: 'This deletes everything drawn in the job, on every sheet. It cannot be undone.',
        confirmLabel: 'Delete',
        danger: true,
      });
      if (!ok) return;
      try {
        await api('DELETE', `${base}/jobs/${job.id}`);
        jobs = jobs.filter((j) => j.id !== job.id);
        job = jobs[0] || null;
        disarm();
        await loadShapes(true);
      } catch (e) {
        showToast(e.message, 'error');
      }
    });
  }

  function renderPane() {
    if (!paneBody) return;
    ui.jobSelect.innerHTML = jobs.length
      ? jobs.map((j) => `<option value="${j.id}" ${job && j.id === job.id ? 'selected' : ''}>${esc(j.name)}</option>`).join('')
      : '<option value="">No jobs yet</option>';
    ui.editBtn.style.display = job ? '' : 'none';
    ui.main.style.display = job ? '' : 'none';
    ui.elevWrap.style.display = needsElevation() ? '' : 'none';
    ui.areaWrap.style.display = needsArea() ? '' : 'none';
    ui.finishBtn.style.display = tool && tool !== 'spot' ? '' : 'none';
    if (document.activeElement !== ui.elevInput) ui.elevInput.value = fmtElev(elevation);
    // Name suggestions: labels already used in this job plus common ones.
    const names = new Set(['Topsoil', 'Asphalt', 'Concrete', 'Stone base', 'Heavy duty pavement', 'Light duty pavement', 'Sidewalk', 'Building slab']);
    for (const s of shapes) if (s.label) names.add(s.label);
    ui.areaNames.innerHTML = [...names].map((n) => `<option value="${esc(n)}"></option>`).join('');

    const sel = selectedShape();
    ui.sel.style.display = sel && !tool ? '' : 'none';
    if (sel) {
      const names2 = { contour: 'Contour', spot: 'Spot', limit: 'Limit of work', hole: 'Hole', pad: 'Pad', removal: 'Removal', section: 'New section' };
      ui.selTitle.textContent = `${names2[sel.kind] || sel.kind}${hasElevation(sel) ? ` ${fmtElev(sel.elevation)}` : ''}${hasThickness(sel) ? ` ${fmtElev(sel.thickness)}"` : ''}`;
      ui.selElevWrap.style.display = hasElevation(sel) ? '' : 'none';
      ui.selSurface.style.display = sel.kind === 'contour' || sel.kind === 'spot' ? '' : 'none';
      ui.selAreaWrap.style.display = hasThickness(sel) ? '' : 'none';
      if (document.activeElement !== ui.selElev) ui.selElev.value = fmtElev(sel.elevation);
      if (document.activeElement !== ui.selLabel) ui.selLabel.value = sel.label || '';
      if (document.activeElement !== ui.selThick) ui.selThick.value = fmtElev(sel.thickness);
      ui.selSurface.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.surface === sel.surface));
    }

    const other = surface === 'existing' ? 'proposed' : 'existing';
    paneBody.querySelector('#ew-show-other-text').textContent = `Also show ${other} on the drawing`;
    ui.summary.innerHTML = summaryHtml();
  }

  // One foldable group in the list. `rows` are ready-made row strings.
  function groupHtml(key, title, color, count, rows, emptyText, hide) {
    const shut = collapsed.has(key);
    const hidden = hiddenGroups.has(hide);
    const eye = count
      ? `<button type="button" class="icon-btn earthwork-eye" data-hide="${hide}" aria-pressed="${hidden}" title="${hidden ? 'Show' : 'Hide'} on the drawing">${hidden ? EYE_OFF_ICON : EYE_ICON}</button>`
      : '';
    const head = `<div class="earthwork-group"><button type="button" class="earthwork-group-head" data-fold="${key}" aria-expanded="${!shut}">
      <span class="earthwork-caret">${shut ? '&#9656;' : '&#9662;'}</span>
      <span class="earthwork-dot" style="background:${color}"></span><strong>${title}</strong>
      <span class="earthwork-count">${count}</span>
    </button>${eye}</div>`;
    if (shut) return head;
    return head + (rows.length ? rows.join('') : `<div class="muted earthwork-empty">${emptyText || ''}</div>`);
  }

  // Everything taken off on this sheet for the surface being worked on.
  function summaryHtml() {
    const html = [`<div class="earthwork-list-title">${SURFACE_NAMES[surface]} items on this sheet</div>`];

    // Contours and spots: one row per elevation.
    for (const [kind, title] of [['contour', 'Contours'], ['spot', 'Spot elevations']]) {
      const list = shapes.filter((s) => s.kind === kind && s.surface === surface);
      if (!list.length) continue;
      const byElev = new Map();
      for (const s of list) {
        if (!byElev.has(s.elevation)) byElev.set(s.elevation, []);
        byElev.get(s.elevation).push(s.id);
      }
      const rows = [...byElev.keys()]
        .sort((a, b) => a - b)
        .map(
          (elev) => `<div class="earthwork-row">
            <span>${TOOL_NAMES[kind]} ${fmtElev(elev)}</span>
            <span class="muted">&times;${byElev.get(elev).length}</span>
            <button type="button" class="icon-btn" data-del="${byElev.get(elev).join(',')}" title="Delete these">&#128465;</button>
          </div>`
        );
      html.push(groupHtml(`${surface}:${kind}`, title, COLORS[surface], list.length, rows, '', `${surface}:${kind}`));
    }

    // Areas: one row each. Limit and holes belong to both surfaces.
    for (const [kind, title, emptyText] of [
      ['pad', 'Pads'],
      ['removal', 'Removals'],
      ['section', 'New sections'],
      ['limit', 'Limit of work', 'Not drawn on this sheet.'],
      ['hole', 'Holes'],
    ]) {
      const list = shapes.filter((s) => s.kind === kind && inView(s));
      if (!list.length && !emptyText) continue;
      const rows = list.map((s, i) => {
        const name = kind === 'limit' ? `Outline ${i + 1}` : kind === 'hole' ? `Hole ${i + 1}` : areaLabelText(s);
        return `<div class="earthwork-row"><button type="button" class="earthwork-link" data-select="${s.id}" title="Select to edit">${esc(name)}</button><span></span>
          <button type="button" class="icon-btn" data-del="${s.id}" title="Delete">&#128465;</button></div>`;
      });
      const hide = list.length ? hideKey(list[0]) : '';
      html.push(groupHtml(`${surface}:${kind}`, title, COLORS[kind], list.length, rows, emptyText, hide));
    }
    return html.join('');
  }

  async function onSummaryClick(e) {
    const del = e.target.closest('[data-del]');
    if (del) {
      const ids = del.dataset.del.split(',').map(Number);
      if (ids.length > 1) {
        const ok = await ctx.confirmModal({ title: `Delete ${ids.length} lines?`, message: 'They will be removed from this job.', confirmLabel: 'Delete', danger: true });
        if (!ok) return;
      }
      deleteShapes(ids);
      return;
    }
    const pick = e.target.closest('[data-select]');
    if (pick) {
      disarm();
      const shape = shapes.find((s) => s.id === Number(pick.dataset.select));
      if (shape && hiddenGroups.delete(hideKey(shape))) renderPane();
      select(Number(pick.dataset.select));
      return;
    }
    const eye = e.target.closest('[data-hide]');
    if (eye) {
      toggleGroupHidden(eye.dataset.hide);
      return;
    }
    const fold = e.target.closest('[data-fold]');
    if (fold) {
      const key = fold.dataset.fold;
      if (collapsed.has(key)) collapsed.delete(key);
      else collapsed.add(key);
      localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...collapsed]));
      renderPane();
    }
  }

  // ---------- Public ----------
  return {
    async init(body) {
      buildPane(body);
      attachListeners();
      try {
        await loadJobs();
      } catch (err) {
        showToast(`Earthwork: ${err.message}`, 'error');
      }
      renderPane();
      render();
    },
    resync: render,
    disarm,
    isArmed: () => !!tool,
  };
}
