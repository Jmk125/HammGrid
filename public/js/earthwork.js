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
const BAND_EDGES = [0.05, 0.5, 1, 2, 3, 5]; // ft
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
  } = ctx;

  const base = `/api/projects/${projectId}/earthwork`;
  const storageKey = `hammgrid-earthwork-job:${projectId}`;

  let jobs = [];
  let job = null;
  let shapes = []; // this job's shapes ON THIS SHEET
  let hiddenSurfaces = new Set();
  let surface = 'existing'; // which surface contours/spots go into
  let tool = null; // null | one of TOOLS[].id
  let elevation = null; // current elevation for contour/spot/pad
  const areaDefaults = { removal: { label: 'Topsoil', thickness: 6 }, section: { label: '', thickness: null } };
  let draft = []; // points (PDF points) of the shape being traced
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
    const { W, H, x0, y0, cell, depth, mask } = result.grid;
    const stepPt = gridSpacing() / result.ftPerPt;
    const rs = getRenderScale();
    const nx = Math.floor((W * cell) / stepPt) + 1;
    const ny = Math.floor((H * cell) / stepPt) + 1;
    if (nx * ny > 6000) {
      if (ui.gridNote) ui.gridNote.textContent = `Grid of ${nx * ny} points is too dense to draw - use a larger spacing.`;
      gridKey = '';
      return;
    }
    let drawn = 0;
    const frag = document.createDocumentFragment();
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const px = x0 + i * stepPt;
        const py = y0 + j * stepPt;
        const ci = Math.min(W - 1, Math.floor((px - x0) / cell));
        const cj = Math.min(H - 1, Math.floor((py - y0) / cell));
        const k = cj * W + ci;
        if (!mask[k]) continue;
        const d = depth[k];
        if (Number.isNaN(d)) continue;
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
        drawn++;
      }
    }
    g.appendChild(frag);
    if (ui.gridNote) ui.gridNote.textContent = `${drawn} points, depths in feet (+ fill, - cut).`;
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

    const visible = shapes.filter(
      (s) => !((s.kind === 'contour' || s.kind === 'spot') && hiddenSurfaces.has(s.surface))
    );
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
    selectedId = null;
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
    const id = undoStack[undoStack.length - 1];
    if (id != null) deleteShapes([id]);
  }

  function onKey(e) {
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
    window.addEventListener('keydown', onKey, true);
  }

  // ---------- Calculation ----------
  function clearResult() {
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
  function buildResultImage(res) {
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
        img.data[o + 3] = 200;
        continue;
      }
      const b = bandIndex(Math.abs(d));
      if (b < 0) continue;
      const rgb = d > 0 ? fillRgb[b] : cutRgb[b];
      img.data[o] = rgb[0];
      img.data[o + 1] = rgb[1];
      img.data[o + 2] = rgb[2];
      img.data[o + 3] = 255;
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
    html.push(`<div class="muted earthwork-small">Area counted ${fmtNum(t.areaSF)} SF. Deepest cut ${fmtNum(t.maxCutFt, 1)} ft, highest fill ${fmtNum(t.maxFillFt, 1)} ft. Cells ${fmtNum(result.grid.cellFt, 1)} ft square.</div>`);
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
    html.push('<button type="button" id="ew-clear-result" style="width:100%; margin-top:8px;">Clear results</button>');
    ui.result.innerHTML = html.join('');
    ui.result.querySelector('#ew-show').addEventListener('change', (e) => {
      showResult = e.target.checked;
      renderResultLayer();
    });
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
        <div class="earthwork-tools" id="ew-tool-grid">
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
      surface = btn.dataset.surface;
      body.querySelectorAll('#ew-surface button').forEach((b) => b.classList.toggle('active', b === btn));
      updateBadge();
      render();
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
      if (btn && s && btn.dataset.surface !== s.surface) patchShape(s, { surface: btn.dataset.surface });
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

  async function newJob() {
    const name = await ctx.promptModal({ title: 'New earthwork job', placeholder: 'e.g. Site grading - base bid', confirmLabel: 'Create' });
    if (!name) return;
    try {
      const { job: created } = await api('POST', `${base}/jobs`, { name });
      jobs.push(created);
      job = created;
      localStorage.setItem(storageKey, String(job.id));
      disarm();
      await loadShapes(true);
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  async function editJob() {
    if (!job) return;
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
      </div>`;
    ctx.openModal(html);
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

  // Groups for the summary list: one row per (surface, elevation) with a count.
  function summaryGroups() {
    const groups = new Map();
    for (const s of shapes) {
      if (s.kind !== 'contour' && s.kind !== 'spot') continue;
      const key = `${s.surface}|${s.kind}|${s.elevation}`;
      if (!groups.has(key)) groups.set(key, { surface: s.surface, kind: s.kind, elevation: s.elevation, ids: [] });
      groups.get(key).ids.push(s.id);
    }
    return [...groups.values()].sort((a, b) => a.surface.localeCompare(b.surface) || a.kind.localeCompare(b.kind) || a.elevation - b.elevation);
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

    const html = [];
    for (const surf of ['existing', 'proposed']) {
      const groups = summaryGroups().filter((g) => g.surface === surf);
      const hidden = hiddenSurfaces.has(surf);
      html.push(`<div class="earthwork-group-head">
        <span class="earthwork-dot" style="background:${COLORS[surf]}"></span>
        <strong>${surf === 'existing' ? 'Existing' : 'Proposed'}</strong>
        <button type="button" class="icon-btn" data-toggle="${surf}" title="${hidden ? 'Show' : 'Hide'} on drawing">${hidden ? 'Show' : 'Hide'}</button>
      </div>`);
      if (groups.length === 0) html.push('<div class="muted earthwork-empty">Nothing on this sheet yet.</div>');
      for (const g of groups) {
        html.push(`<div class="earthwork-row">
          <span>${g.kind === 'spot' ? 'Spot' : 'Contour'} ${fmtElev(g.elevation)}</span>
          <span class="muted">&times;${g.ids.length}</span>
          <button type="button" class="icon-btn" data-del="${g.ids.join(',')}" title="Delete these">&#128465;</button>
        </div>`);
      }
    }
    const areaGroups = [
      ['limit', 'Limit of work', 'Not drawn on this sheet.'],
      ['hole', 'Holes', null],
      ['pad', 'Pads', null],
      ['removal', 'Removals', null],
      ['section', 'New sections', null],
    ];
    for (const [kind, title, emptyText] of areaGroups) {
      const list = shapes.filter((s) => s.kind === kind);
      if (list.length === 0 && !emptyText) continue;
      html.push(`<div class="earthwork-group-head">
        <span class="earthwork-dot" style="background:${COLORS[kind]}"></span><strong>${title}</strong>
      </div>`);
      if (list.length === 0) html.push(`<div class="muted earthwork-empty">${emptyText}</div>`);
      list.forEach((s, i) => {
        const name = kind === 'limit' ? `Outline ${i + 1}` : kind === 'hole' ? `Hole ${i + 1}` : areaLabelText(s);
        html.push(`<div class="earthwork-row"><button type="button" class="earthwork-link" data-select="${s.id}" title="Select to edit">${esc(name)}</button><span></span>
          <button type="button" class="icon-btn" data-del="${s.id}" title="Delete">&#128465;</button></div>`);
      });
    }
    ui.summary.innerHTML = html.join('');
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
      select(Number(pick.dataset.select));
      return;
    }
    const toggle = e.target.closest('[data-toggle]');
    if (toggle) {
      const surf = toggle.dataset.toggle;
      if (hiddenSurfaces.has(surf)) hiddenSurfaces.delete(surf);
      else hiddenSurfaces.add(surf);
      render();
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
