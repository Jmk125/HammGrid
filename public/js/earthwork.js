// Earthwork (cut/fill) - EXPERIMENTAL. Phase 1: jobs, contours, spot elevations
// and the limit of work, traced on the sheet viewer.
//
// Everything here is self-contained: sheet.js hands in a few small callbacks
// (see createEarthwork's `ctx`) and calls arm/disarm/resync. Geometry is stored
// in PDF points (1/72 in) of the sheet's page, NOT viewer pixels, so it doesn't
// depend on the render scale; this module converts at draw time.
//
// Elevation flow (by design, see docs/earthwork.md): finishing a line never
// changes the elevation - a site can have several 1230 lines. Press Next (or N),
// then either type the new value or use the up/down arrow to step by the
// contour interval.

const SVG_NS = 'http://www.w3.org/2000/svg';
const COLORS = { existing: '#b45309', proposed: '#2563eb', limit: '#059669' };
const TOOL_LABELS = { contour: 'Contour', spot: 'Spot', limit: 'Limit' };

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
    showToast,
    onArm, // () => false to refuse; otherwise sheet.js has disarmed measure / take-off / markup tools
    otherToolActive, // () => true once the user starts a measure / take-off / markup tool
  } = ctx;

  const base = `/api/projects/${projectId}/earthwork`;
  const storageKey = `hammgrid-earthwork-job:${projectId}`;

  let jobs = [];
  let job = null;
  let shapes = []; // this job's shapes ON THIS SHEET
  let hiddenSurfaces = new Set();
  let surface = 'existing'; // which surface contours/spots go into
  let tool = null; // null | 'contour' | 'spot' | 'limit'
  let elevation = null; // current elevation for contour/spot
  let draft = []; // points (PDF points) of the line being traced
  let livePt = null;
  let undoStack = []; // ids of shapes created this session, newest last
  let paneBody = null;
  let badge = null;
  let listenersAttached = false;
  let selectedId = null; // a drawn shape picked for editing (only while no tool is armed)
  let drag = null; // { shape, idx, moved } while a vertex is being dragged
  let justDragged = false; // swallow the click that ends a drag

  const ui = {};

  // ---------- Coordinates ----------
  const toPdf = (p) => ({ x: p.x / getRenderScale(), y: p.y / getRenderScale() });
  const toPx = (p) => ({ x: p.x * getRenderScale(), y: p.y * getRenderScale() });

  // ---------- Drawing layer ----------
  function layer() {
    const svg = getSvg();
    let g = svg.querySelector('#earthwork-layer');
    if (!g) {
      g = el('g', { id: 'earthwork-layer' });
      svg.appendChild(g);
    }
    return g;
  }

  function colorFor(shape) {
    if (shape.kind === 'limit') return COLORS.limit;
    return COLORS[shape.surface] || COLORS.existing;
  }

  function render() {
    if (!paneBody) return;
    const g = layer();
    g.innerHTML = '';
    const z = getZoomScale() || 1;
    const stroke = 2 / z;
    if (tool || otherToolActive()) selectedId = null;
    for (const shape of shapes) {
      if (shape.kind !== 'limit' && hiddenSurfaces.has(shape.surface)) continue;
      const color = colorFor(shape);
      const pts = shape.points.map(toPx);
      const selected = shape.id === selectedId;
      if (selected) {
        // Yellow halo under the selected shape so it is obvious which one you are editing.
        const halo =
          shape.kind === 'spot'
            ? el('circle', { cx: pts[0].x, cy: pts[0].y, r: 10 / z, fill: '#facc15', 'fill-opacity': '0.6' })
            : el(shape.kind === 'limit' ? 'polygon' : 'polyline', {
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
        const c = el('circle', { cx: pts[0].x, cy: pts[0].y, r: 4 / z, fill: color, stroke: '#fff', 'stroke-width': 1 / z });
        g.appendChild(c);
        g.appendChild(label(pts[0], fmtElev(shape.elevation), color, z, 7));
      } else {
        const closed = shape.kind === 'limit';
        const poly = el(closed ? 'polygon' : 'polyline', {
          points: pts.map((p) => `${p.x},${p.y}`).join(' '),
          fill: closed ? color : 'none',
          'fill-opacity': closed ? '0.06' : '0',
          stroke: color,
          'stroke-width': closed ? stroke * 1.5 : stroke,
          'stroke-linejoin': 'round',
          'stroke-dasharray': closed ? `${8 / z} ${5 / z}` : '',
        });
        g.appendChild(poly);
        if (shape.kind === 'contour') {
          const mid = pts[Math.floor(pts.length / 2)];
          g.appendChild(label(mid, fmtElev(shape.elevation), color, z, 0));
        }
      }
      if (!tool) {
        // Wide invisible target so a thin line is easy to click.
        const hit =
          shape.kind === 'spot'
            ? el('circle', { cx: pts[0].x, cy: pts[0].y, r: 10 / z, fill: 'transparent', 'pointer-events': 'all' })
            : el(shape.kind === 'limit' ? 'polygon' : 'polyline', {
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
    return shape.kind === 'limit' ? 3 : 2;
  }

  function select(id) {
    if (selectedId === id) return;
    selectedId = id;
    render();
    renderPane();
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
    if (!s || (s.kind !== 'contour' && s.kind !== 'spot') || value == null) return;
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
    const closedPoly = shape.kind === 'limit';
    const segs = closedPoly ? pts.length : pts.length - 1;
    let best = null;
    for (let i = 0; i < segs; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      const r = distToSegment(pdfPt, a, b);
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
      showToast(`A ${shape.kind === 'limit' ? 'limit outline' : 'contour'} needs at least ${minVertices(shape)} points.`, 'error');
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
    } else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && (s.kind === 'contour' || s.kind === 'spot')) {
      e.preventDefault();
      setSelectedElevation(stepElevation(s.elevation, interval(), e.key === 'ArrowUp' ? 1 : -1));
    }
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

  function renderDraft(g, z) {
    if (!tool || draft.length === 0) return;
    const color = tool === 'limit' ? COLORS.limit : COLORS[surface];
    const pts = draft.map(toPx);
    const all = livePt ? [...pts, toPx(livePt)] : pts;
    const poly = el('polyline', {
      points: all.map((p) => `${p.x},${p.y}`).join(' '),
      fill: 'none',
      stroke: color,
      'stroke-width': 2.5 / z,
      'stroke-dasharray': `${6 / z} ${4 / z}`,
    });
    g.appendChild(poly);
    for (const p of pts) g.appendChild(el('circle', { cx: p.x, cy: p.y, r: 3.5 / z, fill: color }));
  }

  // ---------- Server ----------
  async function loadJobs() {
    ({ jobs } = await api('GET', `${base}/jobs`));
    const saved = Number(localStorage.getItem(storageKey));
    job = jobs.find((j) => j.id === saved) || jobs[0] || null;
    await loadShapes();
  }

  async function loadShapes() {
    shapes = [];
    if (job) {
      try {
        ({ shapes } = await api('GET', `${base}/jobs/${job.id}/shapes?sheetId=${sheetId}`));
      } catch (err) {
        showToast(err.message, 'error');
      }
    }
    render();
    renderPane();
  }

  async function saveShape(body) {
    try {
      const { shape } = await api('POST', `${base}/jobs/${job.id}/shapes`, { sheet_id: Number(sheetId), ...body });
      shapes.push(shape);
      undoStack.push(shape.id);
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
    updateToolButtons();
    renderPane();
    render();
    if (needsElevation() && elevation == null) {
      focusElevation();
      showToast('Type the starting elevation, then press Enter and start clicking.');
    }
  }

  function disarm() {
    if (!tool && draft.length === 0) return;
    tool = null;
    draft = [];
    livePt = null;
    hideBadge();
    updateToolButtons();
    renderPane();
    render();
  }

  function needsElevation() {
    return tool === 'contour' || tool === 'spot';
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
  // next keystroke is either a typed value or an up/down arrow.
  function next() {
    if (!needsElevation()) return;
    focusElevation();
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
      b.textContent = elevation == null ? 'type elevation' : fmtElev(elevation);
      b.style.background = COLORS[surface];
    } else {
      b.textContent = 'Limit of work';
      b.style.background = COLORS.limit;
    }
    b.style.display = '';
  }

  function hideBadge() {
    if (badge) badge.style.display = 'none';
  }

  // ---------- Placement ----------
  function minPoints() {
    return tool === 'limit' ? 3 : 2;
  }

  function finishDraft() {
    if (!tool || tool === 'spot') return;
    if (draft.length < minPoints()) {
      showToast(`A ${TOOL_LABELS[tool].toLowerCase()} needs at least ${minPoints()} points.`, 'error');
      return;
    }
    const points = draft.map((p) => ({ x: round(p.x), y: round(p.y) }));
    draft = [];
    livePt = null;
    if (tool === 'limit') saveShape({ kind: 'limit', label: null, points });
    else saveShape({ kind: 'contour', surface, elevation, points });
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
    svg.addEventListener('mouseleave', hideBadge);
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

  // ---------- Pane ----------
  function buildPane(body) {
    paneBody = body;
    body.innerHTML = `
      <p class="muted earthwork-exp">Experimental - cut/fill take-off. Phase 1: trace contours and spots.</p>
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
        <div class="icon-tool-grid" id="ew-tool-grid">
          <button type="button" class="tool-btn" data-tool="contour" title="Trace a contour line (Enter or double-click to finish, C to close the loop)">Contour</button>
          <button type="button" class="tool-btn" data-tool="spot" title="Click to place a spot elevation">Spot</button>
          <button type="button" class="tool-btn" data-tool="limit" title="Trace the limit of work (a closed outline)">Limit</button>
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
        <div class="row" style="gap:6px; margin-top:8px;">
          <button type="button" id="ew-undo" style="flex:1;">Undo last</button>
          <button type="button" id="ew-finish" style="flex:1; display:none;">Finish line (Enter)</button>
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
          <button type="button" id="ew-sel-delete" class="danger" style="width:100%; margin-top:8px;">Delete this</button>
          <p class="muted earthwork-hint">Drag a point to move it. Double-click the line to add a point, double-click a point to remove it. Up/down arrows change the elevation.</p>
        </div>
        <div id="ew-summary" class="earthwork-summary"></div>
      </div>`;
    ui.jobSelect = body.querySelector('#ew-job-select');
    ui.main = body.querySelector('#ew-main');
    ui.toolGrid = body.querySelector('#ew-tool-grid');
    ui.elevWrap = body.querySelector('#ew-elev-wrap');
    ui.elevInput = body.querySelector('#ew-elev');
    ui.finishBtn = body.querySelector('#ew-finish');
    ui.summary = body.querySelector('#ew-summary');
    ui.editBtn = body.querySelector('#ew-job-edit');

    ui.jobSelect.addEventListener('change', async () => {
      job = jobs.find((j) => j.id === Number(ui.jobSelect.value)) || null;
      if (job) localStorage.setItem(storageKey, String(job.id));
      disarm();
      await loadShapes();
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

    ui.sel = body.querySelector('#ew-sel');
    ui.selTitle = body.querySelector('#ew-sel-title');
    ui.selElevWrap = body.querySelector('#ew-sel-elev-wrap');
    ui.selElev = body.querySelector('#ew-sel-elev');
    ui.selSurface = body.querySelector('#ew-sel-surface');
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
      await loadShapes();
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
      if (!name || !(contour_interval > 0) || !(grid_spacing > 0)) {
        err.textContent = 'Name is required; interval and grid spacing must be more than zero.';
        err.style.display = 'block';
        return;
      }
      try {
        const { job: updated } = await api('PATCH', `${base}/jobs/${job.id}`, { name, contour_interval, grid_spacing });
        jobs = jobs.map((j) => (j.id === updated.id ? updated : j));
        job = updated;
        ctx.closeModal();
        renderPane();
      } catch (e) {
        err.textContent = e.message;
        err.style.display = 'block';
      }
    });
    document.getElementById('ew-f-delete').addEventListener('click', async () => {
      const ok = await ctx.confirmModal({
        title: `Delete "${job.name}"?`,
        message: 'This deletes every contour, spot and outline in the job, on every sheet. It cannot be undone.',
        confirmLabel: 'Delete',
        danger: true,
      });
      if (!ok) return;
      try {
        await api('DELETE', `${base}/jobs/${job.id}`);
        jobs = jobs.filter((j) => j.id !== job.id);
        job = jobs[0] || null;
        disarm();
        await loadShapes();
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
    ui.finishBtn.style.display = tool && tool !== 'spot' ? '' : 'none';
    if (document.activeElement !== ui.elevInput) ui.elevInput.value = fmtElev(elevation);

    const sel = selectedShape();
    ui.sel.style.display = sel && !tool ? '' : 'none';
    if (sel) {
      const names = { contour: 'Contour', spot: 'Spot', limit: 'Limit of work', breakline: 'Breakline' };
      const hasElev = sel.kind === 'contour' || sel.kind === 'spot';
      ui.selTitle.textContent = `${names[sel.kind] || sel.kind}${hasElev ? ` ${fmtElev(sel.elevation)}` : ''}`;
      ui.selElevWrap.style.display = hasElev ? '' : 'none';
      if (document.activeElement !== ui.selElev) ui.selElev.value = fmtElev(sel.elevation);
      ui.selSurface.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.surface === sel.surface));
    }

    const html = [];
    const limits = shapes.filter((s) => s.kind === 'limit');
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
    html.push(`<div class="earthwork-group-head">
      <span class="earthwork-dot" style="background:${COLORS.limit}"></span><strong>Limit of work</strong>
    </div>`);
    if (limits.length === 0) html.push('<div class="muted earthwork-empty">Not drawn on this sheet.</div>');
    limits.forEach((s, i) => {
      html.push(`<div class="earthwork-row"><span>Outline ${i + 1}</span><span></span>
        <button type="button" class="icon-btn" data-del="${s.id}" title="Delete">&#128465;</button></div>`);
    });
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
