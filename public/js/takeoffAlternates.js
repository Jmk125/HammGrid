// Take-off alternates, sheet-viewer side: named groups ("Alternate 1") whose
// shapes (boxes or free polygons) are drawn over the sheet. Anything taken off
// inside a shape counts toward that alternate on the Take-offs page - nothing
// is stored per take-off; the server works the split out from geometry (see
// src/lib/takeoffAlternates.js). Whole take-offs can also be assigned to an
// alternate by hand for work that counts toward it without sitting in a shape.

import { makeDraggable } from '/js/draggable.js';
import '/js/takeoffAlternatesCore.js'; // sets globalThis.TakeoffAlternatesCore (shared with the server)

const NS = 'http://www.w3.org/2000/svg';
const PALETTE = ['#f97316', '#8b5cf6', '#06b6d4', '#ec4899', '#84cc16', '#eab308', '#ef4444', '#14b8a6'];
const BOX_ICON = '<svg viewBox="0 0 20 20" width="14" height="14"><rect x="3" y="5" width="14" height="10" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="3 2"/></svg>';
const SHAPE_ICON = '<svg viewBox="0 0 20 20" width="14" height="14"><path d="M3 14 L5 5 L11 3 L17 8 L14 16 Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-dasharray="3 2" stroke-linejoin="round"/></svg>';

function svgEl(tag) {
  return document.createElementNS(NS, tag);
}

export function createAlternates(ctx) {
  const { api, projectId } = ctx;
  let listEl = null; // inside the floating ALT window, built on first open
  let win = null;
  const hiddenKey = `hammgrid-alternates-hidden:${projectId}`;

  let alternates = [];
  let zones = []; // every sheet's, project-wide
  let forced = []; // [{alternate_id, instance_id}]
  let summaryRows = []; // project-wide [{sheet_id, item_id, alternate_id|null, quantity, perimeter}] - for the hover tooltip
  let hidden = localStorage.getItem(hiddenKey) === '1';
  // Individually hidden alternates (the eye button on each row).
  const hiddenIdsKey = `hammgrid-alternates-hidden-ids:${projectId}`;
  let hiddenIds = new Set();
  try {
    hiddenIds = new Set(JSON.parse(localStorage.getItem(hiddenIdsKey) || '[]'));
  } catch {
    hiddenIds = new Set();
  }
  let clickDown = null; // bare-sheet mousedown spot, to tell a click from a pan
  let draw = null; // {altId, mode: 'box'|'shape', pts: [], first, cursor, downAt, dragged, lastAt, lastPt}
  let selectedZoneId = null;
  let zoneDrag = null; // {zone, kind: 'vertex'|'mid'|'body', index, start, orig}

  const svg = () => document.getElementById('markup-svg');

  // bottom: sit beneath take-offs and markups so they stay clickable.
  function layer(id, bottom = false) {
    let g = svg().querySelector(`#${id}`);
    if (!g) {
      g = svgEl('g');
      g.id = id;
      if (bottom) svg().insertBefore(g, svg().firstChild);
      else svg().appendChild(g);
    }
    return g;
  }

  const altById = (id) => alternates.find((a) => a.id === id);
  const sheetZones = () => zones.filter((z) => String(z.sheet_id) === String(ctx.getSheetId()));

  // Same options as the normal take-offs: "Snap to points" pulls a click onto a
  // nearby existing take-off point (or this sheet's shape corners), and "Lock
  // axes" (or holding Shift) keeps each new edge at 0/45/90 degrees.
  function placePoint(raw, e, prev, skipZoneId) {
    let p = raw;
    let snapped = false;
    if (ctx.snapToPointsOn()) {
      let best = null;
      let bestDist = 12 / ctx.getScale();
      for (const z of sheetZones()) {
        if (z.id === skipZoneId || hiddenIds.has(z.alternate_id)) continue;
        for (const q of z.points) {
          const d = Math.hypot(q.x - raw.x, q.y - raw.y);
          if (d < bestDist) {
            bestDist = d;
            best = q;
          }
        }
      }
      const t = ctx.findSnapPoint(raw);
      if (t && Math.hypot(t.x - raw.x, t.y - raw.y) < bestDist) best = t;
      if (best) {
        p = { x: best.x, y: best.y };
        snapped = true;
      }
    }
    const wantsAngle = ctx.axisLockOn() ? !e.shiftKey : e.shiftKey;
    if (wantsAngle && prev && !snapped) p = ctx.snapAngle(prev, p);
    return p;
  }

  // Whole-project split per item, from the server. Refreshed whenever the
  // alternates or the take-off totals reload; the tooltip just reads the copy.
  async function refreshSummary() {
    if (!alternates.length) {
      summaryRows = [];
      return;
    }
    try {
      summaryRows = (await api('GET', `/api/projects/${projectId}/take-off-alternates/summary`)).rows;
    } catch {
      // keep the old copy
    }
  }

  // Hover tooltip: the piece / this sheet / whole project split into Base and
  // each alternate, or null when nothing in that scope touches an alternate.
  // Piece and sheet are worked out here from the live instances (always
  // fresh); the project figure comes from the server's summary.
  function tooltipBreakdown(inst, sheetInstances) {
    const core = globalThis.TakeoffAlternatesCore;
    if (!core || !alternates.length) return null;
    const byAlt = new Map();
    for (const z of sheetZones()) {
      if (!byAlt.has(z.alternate_id)) byAlt.set(z.alternate_id, []);
      byAlt.get(z.alternate_id).push(z.points);
    }
    const forcedFor = (id) => {
      const set = new Set(forced.filter((f) => f.instance_id === id).map((f) => f.alternate_id));
      return set.size ? set : null;
    };
    const split = (i) => core.splitInstance(i.item_type, i.geometry, i.quantity, i.perimeter, byAlt.size ? byAlt : null, forcedFor(i.id));
    const toLines = (totals) => {
      if (![...totals.keys()].some((k) => k !== 'base' && (totals.get(k).q > 1e-9 || totals.get(k).p > 1e-9))) return null;
      const lines = [];
      const base = totals.get('base');
      if (base && (base.q > 1e-9 || base.p > 1e-9)) lines.push({ label: 'Base', color: '#9fb3d1', q: base.q, p: base.p });
      for (const a of alternates) {
        const t = totals.get(a.id);
        if (t && (t.q > 1e-9 || t.p > 1e-9)) lines.push({ label: a.name, color: a.color, q: t.q, p: t.p });
      }
      return lines;
    };
    const add = (totals, parts) => {
      for (const [k, v] of parts) {
        const cur = totals.get(k) || { q: 0, p: 0 };
        cur.q += v.q;
        cur.p += v.p;
        totals.set(k, cur);
      }
    };
    const sheetTotals = new Map();
    for (const i of sheetInstances) if (i.item_id === inst.item_id) add(sheetTotals, split(i));
    const projectTotals = new Map();
    for (const r of summaryRows) {
      if (r.item_id !== inst.item_id) continue;
      add(projectTotals, new Map([[r.alternate_id === null ? 'base' : r.alternate_id, { q: r.quantity, p: r.perimeter }]]));
    }
    return { piece: toLines(split(inst)), sheet: toLines(sheetTotals), project: toLines(projectTotals) };
  }

  async function load() {
    try {
      const data = await api('GET', `/api/projects/${projectId}/take-off-alternates`);
      alternates = data.alternates;
      zones = data.zones;
      forced = data.instances;
      await refreshSummary();
    } catch {
      // Offline / no access: leave whatever we had.
    }
    if (selectedZoneId && !zones.some((z) => z.id === selectedZoneId)) selectedZoneId = null;
    renderList();
    renderOverlay();
  }

  // ---------- Overlay ----------
  function pointsAttr(pts) {
    return pts.map((p) => `${p.x},${p.y}`).join(' ');
  }

  // Shapes can only be picked/edited while the ALT window is open, so stray
  // clicks during take-offs never grab one.
  function windowOpen() {
    return !!win && win.style.display !== 'none';
  }

  function renderOverlay() {
    const g = layer('alt-zone-layer', true);
    const hg = layer('alt-zone-handle-layer');
    g.innerHTML = '';
    hg.innerHTML = '';
    if (hidden) return;
    const scale = ctx.getScale();
    for (const zone of sheetZones()) {
      const alt = altById(zone.alternate_id);
      if (!alt || hiddenIds.has(alt.id)) continue;
      const selected = zone.id === selectedZoneId;
      const poly = svgEl('polygon');
      poly.setAttribute('points', pointsAttr(zone.points));
      poly.setAttribute('fill', alt.color);
      poly.setAttribute('fill-opacity', selected ? '0.18' : '0.1');
      poly.setAttribute('stroke', alt.color);
      poly.setAttribute('stroke-width', (selected ? 3 : 2) / scale);
      poly.setAttribute('stroke-linejoin', 'round');
      if (!selected) poly.setAttribute('stroke-dasharray', `${8 / scale} ${5 / scale}`);
      poly.style.pointerEvents = 'none';
      g.appendChild(poly);

      if (selected) {
        // Wide invisible outline: grab an edge to move the whole shape. (The
        // inside stays click-through so panning and other tools still work.)
        const edge = svgEl('polygon');
        edge.setAttribute('points', pointsAttr(zone.points));
        edge.setAttribute('fill', 'none');
        edge.setAttribute('stroke', 'transparent');
        edge.setAttribute('stroke-width', 14 / scale);
        edge.style.pointerEvents = 'stroke';
        edge.style.cursor = 'move';
        edge.addEventListener('mousedown', (e) => startZoneDrag(e, zone, 'body'));
        g.appendChild(edge);
      }

      // Name tag at the top-left of the shape - click it to select the shape.
      const minX = Math.min(...zone.points.map((p) => p.x));
      const minY = Math.min(...zone.points.map((p) => p.y));
      const text = svgEl('text');
      text.setAttribute('x', minX + 6 / scale);
      text.setAttribute('y', minY + 16 / scale);
      text.setAttribute('font-size', 14 / scale);
      text.setAttribute('font-weight', '700');
      text.setAttribute('fill', alt.color);
      text.setAttribute('stroke', '#fff');
      text.setAttribute('stroke-width', 3 / scale);
      text.setAttribute('paint-order', 'stroke');
      text.style.pointerEvents = windowOpen() ? 'all' : 'none';
      text.style.cursor = 'pointer';
      text.textContent = alt.name;
      text.addEventListener('mousedown', (e) => {
        if (draw || ctx.toolArmed()) return;
        e.preventDefault();
        e.stopPropagation();
        selectZone(zone.id);
      });
      g.appendChild(text);

      if (selected) {
        const n = zone.points.length;
        for (let i = 0; i < n; i++) {
          const a = zone.points[i];
          const b = zone.points[(i + 1) % n];
          const mid = svgEl('circle');
          mid.setAttribute('cx', (a.x + b.x) / 2);
          mid.setAttribute('cy', (a.y + b.y) / 2);
          mid.setAttribute('r', 5 / scale);
          mid.setAttribute('fill', '#fff');
          mid.setAttribute('fill-opacity', '0.75');
          mid.setAttribute('stroke', alt.color);
          mid.setAttribute('stroke-width', 1.5 / scale);
          mid.style.cursor = 'copy';
          mid.addEventListener('mousedown', (e) => startZoneDrag(e, zone, 'mid', i));
          hg.appendChild(mid);
        }
        zone.points.forEach((p, i) => {
          // Same look as a take-off's selected points: colored core, white
          // ring, dark outer ring so it reads on any drawing.
          const ring = svgEl('circle');
          ring.setAttribute('cx', p.x);
          ring.setAttribute('cy', p.y);
          ring.setAttribute('r', 11.5 / scale);
          ring.setAttribute('fill', '#0f172a');
          ring.style.pointerEvents = 'none';
          hg.appendChild(ring);
          const c = svgEl('circle');
          c.setAttribute('cx', p.x);
          c.setAttribute('cy', p.y);
          c.setAttribute('r', 8.5 / scale);
          c.setAttribute('fill', alt.color);
          c.setAttribute('stroke', '#fff');
          c.setAttribute('stroke-width', 2.5 / scale);
          c.style.cursor = 'pointer';
          c.addEventListener('mousedown', (e) => startZoneDrag(e, zone, 'vertex', i));
          c.addEventListener('dblclick', (e) => {
            e.preventDefault();
            e.stopPropagation();
            removeVertex(zone, i);
          });
          hg.appendChild(c);
        });
      }
    }
    // Keep handles above everything drawn after the layer was created.
    if (hg.childNodes.length) svg().appendChild(hg);
  }

  function pointInPolygon(pt, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i];
      const b = ring[j];
      if (a.y > pt.y !== b.y > pt.y && pt.x < ((b.x - a.x) * (pt.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
    }
    return inside;
  }

  function polygonArea(ring) {
    let a = 0;
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i];
      const q = ring[(i + 1) % ring.length];
      a += p.x * q.y - q.x * p.y;
    }
    return Math.abs(a / 2);
  }

  // Click on the bare sheet inside a shape selects it (smallest wins when
  // shapes overlap); click outside every shape lets go of the selection.
  function setupClickToSelect() {
    const el = svg();
    el.addEventListener('mousedown', (e) => {
      clickDown = e.button === 0 && e.target === el ? { x: e.clientX, y: e.clientY } : null;
    });
    el.addEventListener('click', (e) => {
      const down = clickDown;
      clickDown = null;
      if (draw || zoneDrag || hidden || !windowOpen() || ctx.toolArmed() || e.target !== el || !down) return;
      if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) return; // that was a pan
      const pt = ctx.getPoint(e);
      let best = null;
      for (const zone of sheetZones()) {
        if (hiddenIds.has(zone.alternate_id) || !pointInPolygon(pt, zone.points)) continue;
        const area = polygonArea(zone.points);
        if (!best || area < best.area) best = { id: zone.id, area };
      }
      if (best) {
        if (best.id !== selectedZoneId) selectZone(best.id);
      } else if (selectedZoneId) {
        selectZone(null);
      }
    });
  }

  // ---------- Selecting / editing a shape ----------
  function selectZone(id) {
    if (id !== null) ctx.disarmTools();
    selectedZoneId = id;
    renderList();
    renderOverlay();
  }

  function startZoneDrag(e, zone, kind, index) {
    if (e.button !== 0 || draw || ctx.toolArmed()) return;
    e.preventDefault();
    e.stopPropagation();
    const orig = zone.points.map((p) => ({ ...p }));
    if (kind === 'mid') {
      // Grabbing an edge's midpoint adds a corner there and drags it.
      const a = zone.points[index];
      const b = zone.points[(index + 1) % zone.points.length];
      zone.points.splice(index + 1, 0, { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
      zoneDrag = { zone, kind: 'vertex', index: index + 1, start: ctx.getPoint(e), orig: zone.points.map((p) => ({ ...p })) };
    } else {
      zoneDrag = { zone, kind, index, start: ctx.getPoint(e), orig };
    }
    renderOverlay();
  }

  window.addEventListener('mousemove', (e) => {
    if (!zoneDrag) return;
    const pt = ctx.getPoint(e);
    const { zone, kind, index, start, orig } = zoneDrag;
    if (kind === 'vertex') {
      const snapped = placePoint(pt, e, null, zone.id);
      zone.points[index] = { x: snapped.x, y: snapped.y };
    } else {
      const dx = pt.x - start.x;
      const dy = pt.y - start.y;
      zone.points = orig.map((p) => ({ x: p.x + dx, y: p.y + dy }));
    }
    renderOverlay();
  });

  window.addEventListener('mouseup', async () => {
    if (!zoneDrag) return;
    const { zone } = zoneDrag;
    zoneDrag = null;
    await saveZonePoints(zone);
  });

  async function saveZonePoints(zone) {
    try {
      await api('PATCH', `/api/projects/${projectId}/take-off-alternates/zones/${zone.id}`, { points: zone.points });
    } catch (err) {
      ctx.showToast(`Couldn't save the shape: ${err.message}`, 'error');
      await load();
    }
  }

  async function removeVertex(zone, index) {
    if (zone.points.length <= 3) {
      ctx.showToast('A shape needs at least 3 corners. Use Delete to remove the whole shape.', 'info');
      return;
    }
    zone.points.splice(index, 1);
    renderOverlay();
    await saveZonePoints(zone);
  }

  async function deleteZone(zoneId) {
    try {
      await api('DELETE', `/api/projects/${projectId}/take-off-alternates/zones/${zoneId}`);
    } catch (err) {
      ctx.showToast(`Couldn't delete the shape: ${err.message}`, 'error');
      return;
    }
    selectedZoneId = null;
    await load();
  }

  // ---------- Drawing a new shape ----------
  function armDraw(altId, mode) {
    ctx.disarmTools();
    syncOptions();
    if (hiddenIds.has(altId)) {
      hiddenIds.delete(altId);
      saveHiddenIds();
    }
    selectedZoneId = null;
    draw = { altId, mode, pts: [], first: null, cursor: null, downAt: null, dragged: false, lastAt: 0, lastPt: null };
    renderList();
    renderOverlay();
    renderDraft();
    ctx.showToast(
      mode === 'box'
        ? 'Click two opposite corners (or drag a box). Esc cancels.'
        : 'Click each corner. Double-click, Enter or click the first point to finish; Backspace undoes a point; Esc cancels.',
      'info'
    );
  }

  function cancelDraw() {
    if (!draw) return;
    draw = null;
    layer('alt-zone-draft-layer').innerHTML = '';
    renderList();
  }

  function renderDraft() {
    const g = layer('alt-zone-draft-layer');
    g.innerHTML = '';
    if (!draw) return;
    const alt = altById(draw.altId);
    const color = alt ? alt.color : '#f97316';
    const scale = ctx.getScale();
    let pts = [];
    if (draw.mode === 'box') {
      if (draw.first && draw.cursor) pts = boxPoints(draw.first, draw.cursor);
    } else {
      pts = draw.cursor ? [...draw.pts, draw.cursor] : [...draw.pts];
    }
    if (pts.length >= 3) {
      const fill = svgEl('polygon');
      fill.setAttribute('points', pointsAttr(pts));
      fill.setAttribute('fill', color);
      fill.setAttribute('fill-opacity', '0.15');
      fill.setAttribute('stroke', color);
      fill.setAttribute('stroke-width', 2 / scale);
      fill.setAttribute('stroke-dasharray', `${6 / scale} ${4 / scale}`);
      g.appendChild(fill);
    } else if (pts.length === 2) {
      const line = svgEl('polyline');
      line.setAttribute('points', pointsAttr(pts));
      line.setAttribute('fill', 'none');
      line.setAttribute('stroke', color);
      line.setAttribute('stroke-width', 2 / scale);
      g.appendChild(line);
    }
    if (draw.mode === 'shape') {
      draw.pts.forEach((p, i) => {
        const dot = svgEl('circle');
        dot.setAttribute('cx', p.x);
        dot.setAttribute('cy', p.y);
        dot.setAttribute('r', (i === 0 ? 6 : 3.5) / scale);
        dot.setAttribute('fill', i === 0 ? '#fff' : color);
        dot.setAttribute('stroke', color);
        dot.setAttribute('stroke-width', 1.5 / scale);
        g.appendChild(dot);
      });
    }
  }

  function boxPoints(a, b) {
    const x0 = Math.min(a.x, b.x);
    const y0 = Math.min(a.y, b.y);
    const x1 = Math.max(a.x, b.x);
    const y1 = Math.max(a.y, b.y);
    return [
      { x: x0, y: y0 },
      { x: x1, y: y0 },
      { x: x1, y: y1 },
      { x: x0, y: y1 },
    ];
  }

  async function finishDraw(points) {
    const { altId } = draw;
    cancelDraw();
    if (!points || points.length < 3) return;
    try {
      const { zone } = await api('POST', `/api/projects/${projectId}/take-off-alternates/${altId}/zones`, {
        sheet_id: Number(ctx.getSheetId()),
        points,
      });
      zones.push(zone);
      selectedZoneId = zone.id;
      renderList();
      renderOverlay();
      ctx.showToast(`Added to "${altById(altId).name}". Drag the corners to reshape it.`, 'success');
    } catch (err) {
      ctx.showToast(`Couldn't save the shape: ${err.message}`, 'error');
    }
  }

  function saveHiddenIds() {
    localStorage.setItem(hiddenIdsKey, JSON.stringify([...hiddenIds]));
  }

  function toggleAltHidden(altId) {
    if (hiddenIds.has(altId)) hiddenIds.delete(altId);
    else {
      hiddenIds.add(altId);
      if (draw && draw.altId === altId) cancelDraw();
      const sel = zones.find((z) => z.id === selectedZoneId);
      if (sel && sel.alternate_id === altId) selectedZoneId = null;
    }
    saveHiddenIds();
    renderList();
    renderOverlay();
  }

  function setupDrawInteraction() {
    setupClickToSelect();
    const el = svg();
    el.addEventListener(
      'mousedown',
      (e) => {
        if (!draw || e.button !== 0) return;
        if (ctx.toolArmed()) {
          cancelDraw();
          return;
        }
        // Capture phase + stopImmediatePropagation, same as scale-zone drawing:
        // this click must not also pan the sheet or reach any other tool.
        e.stopImmediatePropagation();
        e.preventDefault();
        const prev = draw.mode === 'shape' && draw.pts.length ? draw.pts[draw.pts.length - 1] : null;
        const pt = placePoint(ctx.getPoint(e), e, prev);
        const near = 10 / ctx.getScale();
        if (draw.mode === 'box') {
          if (!draw.first) {
            draw.first = pt;
            draw.downAt = pt;
            draw.dragged = false;
            draw.cursor = pt;
            renderDraft();
          } else {
            finishDraw(boxPoints(draw.first, pt));
          }
          return;
        }
        const now = Date.now();
        if (draw.lastPt && now - draw.lastAt < 450 && Math.hypot(pt.x - draw.lastPt.x, pt.y - draw.lastPt.y) < near) {
          finishShape();
          return;
        }
        if (draw.pts.length >= 3 && Math.hypot(pt.x - draw.pts[0].x, pt.y - draw.pts[0].y) < near) {
          finishShape();
          return;
        }
        draw.pts.push(pt);
        draw.lastAt = now;
        draw.lastPt = pt;
        renderDraft();
      },
      true
    );

    el.addEventListener('mousemove', (e) => {
      if (!draw) return;
      const prev = draw.mode === 'shape' && draw.pts.length ? draw.pts[draw.pts.length - 1] : null;
      const pt = placePoint(ctx.getPoint(e), e, prev);
      draw.cursor = pt;
      if (draw.mode === 'box' && draw.first && !draw.dragged && Math.hypot(pt.x - draw.downAt.x, pt.y - draw.downAt.y) > 6 / ctx.getScale()) {
        draw.dragged = true;
      }
      renderDraft();
    });

    // Press-drag-release also draws a box (second click not needed).
    window.addEventListener('mouseup', (e) => {
      if (!draw || draw.mode !== 'box' || !draw.first || !draw.dragged) return;
      finishDraw(boxPoints(draw.first, placePoint(ctx.getPoint(e), e, null)));
    });

    document.addEventListener('keydown', (e) => {
      const tag = document.activeElement && document.activeElement.tagName;
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      if (e.key === 'Escape') {
        if (draw) cancelDraw();
        else if (selectedZoneId) selectZone(null);
        return;
      }
      if (typing) return;
      if (draw && draw.mode === 'shape') {
        if (e.key === 'Enter') {
          e.preventDefault();
          finishShape();
        } else if (e.key === 'Backspace') {
          e.preventDefault();
          draw.pts.pop();
          draw.lastPt = null;
          renderDraft();
        }
      } else if (!draw && selectedZoneId && (e.key === 'Delete' || e.key === 'Backspace')) {
        e.preventDefault();
        deleteZone(selectedZoneId);
      }
    });
  }

  function finishShape() {
    if (!draw) return;
    const pts = draw.pts;
    if (pts.length < 3) {
      cancelDraw();
      return;
    }
    finishDraw(pts);
  }

  // ---------- Pane list ----------
  function renderList() {
    if (!listEl) return;
    const canEdit = ctx.canEdit;
    const here = sheetZones();
    let html = '';
    for (const alt of alternates) {
      const mine = here.filter((z) => z.alternate_id === alt.id);
      const total = zones.filter((z) => z.alternate_id === alt.id).length;
      const drawing = draw && draw.altId === alt.id;
      const isHidden = hiddenIds.has(alt.id);
      html += `<div class="alt-row${drawing ? ' alt-row-drawing' : ''}${isHidden ? ' alt-row-hidden' : ''}" data-alt="${alt.id}">
        <span class="alt-dot" style="background:${alt.color};"></span>
        <span class="alt-name" title="${ctx.escapeHtml(alt.name)} - ${total} shape${total === 1 ? '' : 's'} in this project">${ctx.escapeHtml(alt.name)}</span>
        ${
          canEdit
            ? `<button type="button" class="icon-btn" data-act="box" title="Draw a box for this alternate">${BOX_ICON}</button>
               <button type="button" class="icon-btn" data-act="shape" title="Draw a free shape for this alternate">${SHAPE_ICON}</button>
               <button type="button" class="icon-btn" data-act="edit" title="Rename, recolor or delete">&#9998;</button>`
            : ''
        }
        <button type="button" class="icon-btn alt-hide-one" data-act="hide" title="${isHidden ? 'Show this alternate on the drawing' : 'Hide this alternate on the drawing'}">${isHidden ? 'Show' : 'Hide'}</button>
      </div>`;
      if (mine.length) {
        html += `<div class="alt-zones">${mine
          .map((z, i) => {
            const sel = z.id === selectedZoneId;
            return `<span class="alt-zone-chip${sel ? ' selected' : ''}" data-zone="${z.id}" style="border-color:${alt.color};">Shape ${i + 1}${
              sel && canEdit ? ' <button type="button" class="icon-btn" data-act="delete-zone" title="Delete this shape (Delete key)">&#128465;</button>' : ''
            }</span>`;
          })
          .join('')}</div>`;
      }
    }
    if (!alternates.length) html = '<p class="muted alt-empty">No alternates yet. Create one, then draw a box or shape around the area it covers.</p>';
    listEl.innerHTML = html;
    const hideBtn = document.getElementById('alt-hide-btn');
    if (hideBtn) hideBtn.textContent = hidden ? 'Show' : 'Hide';
  }

  function onListClick(e) {
    const chip = e.target.closest('.alt-zone-chip');
    const btn = e.target.closest('[data-act]');
    if (btn && btn.dataset.act === 'delete-zone' && chip) {
      deleteZone(Number(chip.dataset.zone));
      return;
    }
    if (chip) {
      if (hidden) toggleHidden();
      const chipAlt = zones.find((z) => z.id === Number(chip.dataset.zone));
      if (chipAlt && hiddenIds.has(chipAlt.alternate_id)) toggleAltHidden(chipAlt.alternate_id);
      selectZone(chip.dataset.zone && Number(chip.dataset.zone) === selectedZoneId ? null : Number(chip.dataset.zone));
      return;
    }
    const row = e.target.closest('.alt-row');
    if (!row || !btn) return;
    const altId = Number(row.dataset.alt);
    if (btn.dataset.act === 'hide') {
      toggleAltHidden(altId);
    } else if (btn.dataset.act === 'box' || btn.dataset.act === 'shape') {
      if (hidden) toggleHidden();
      if (draw && draw.altId === altId && draw.mode === btn.dataset.act) cancelDraw();
      else armDraw(altId, btn.dataset.act);
    } else if (btn.dataset.act === 'edit') {
      openEditModal(altById(altId));
    }
  }

  function toggleHidden() {
    hidden = !hidden;
    localStorage.setItem(hiddenKey, hidden ? '1' : '0');
    if (hidden) {
      cancelDraw();
      selectedZoneId = null;
    }
    renderList();
    renderOverlay();
  }

  async function createAlternate() {
    const name = await ctx.promptModal({
      title: 'New alternate',
      placeholder: `e.g. Alternate ${alternates.length + 1}`,
      confirmLabel: 'Create',
    });
    if (!name || !name.trim()) return null;
    try {
      const { alternate } = await api('POST', `/api/projects/${projectId}/take-off-alternates`, {
        name: name.trim(),
        color: PALETTE[alternates.length % PALETTE.length],
      });
      alternates.push(alternate);
      renderList();
      return alternate;
    } catch (err) {
      ctx.showToast(`Couldn't create the alternate: ${err.message}`, 'error');
      return null;
    }
  }

  function openEditModal(alt) {
    if (!alt) return;
    ctx.openModal(`
      <h2>Alternate</h2>
      <div class="field"><label>Name</label><input id="alt-edit-name" value="${ctx.escapeHtml(alt.name)}" autocomplete="off"></div>
      <div class="field"><label>Color</label><input type="color" id="alt-edit-color" value="${alt.color}"></div>
      <p class="muted">Take-offs inside this alternate's shapes are counted separately on the Take-offs page. Deleting it removes its shapes and manual assignments; the take-offs themselves stay.</p>
      <div class="modal-actions">
        <button type="button" id="alt-edit-delete" class="danger" style="margin-right:auto;">Delete</button>
        <button type="button" id="modal-cancel">Cancel</button>
        <button type="button" class="primary" id="alt-edit-save">Save</button>
      </div>
    `);
    document.getElementById('modal-cancel').addEventListener('click', ctx.closeModal);
    document.getElementById('alt-edit-save').addEventListener('click', async () => {
      const name = document.getElementById('alt-edit-name').value.trim();
      if (!name) return;
      try {
        await api('PATCH', `/api/projects/${projectId}/take-off-alternates/${alt.id}`, {
          name,
          color: document.getElementById('alt-edit-color').value,
        });
        ctx.closeModal();
        await load();
      } catch (err) {
        ctx.showToast(`Couldn't save: ${err.message}`, 'error');
      }
    });
    document.getElementById('alt-edit-delete').addEventListener('click', async () => {
      ctx.closeModal();
      const ok = await ctx.confirmModal({
        title: `Delete "${alt.name}"?`,
        message: 'Its shapes on every drawing and any manual assignments are removed. The take-offs themselves are not touched.',
        confirmLabel: 'Delete alternate',
        danger: true,
      });
      if (!ok) return;
      try {
        await api('DELETE', `/api/projects/${projectId}/take-off-alternates/${alt.id}`);
        if (draw && draw.altId === alt.id) cancelDraw();
        await load();
      } catch (err) {
        ctx.showToast(`Couldn't delete: ${err.message}`, 'error');
      }
    });
  }

  // Right-click a take-off > "Alternates...": count whole pieces toward an
  // alternate by hand (independent of where they sit).
  function openInstanceModal(instances) {
    if (!instances.length) return;
    if (!alternates.length) {
      ctx.showToast('Create an alternate first (Alternates section of the Take-offs pane).', 'info');
      return;
    }
    const ids = instances.map((i) => i.id);
    const state = (altId) => {
      const n = ids.filter((id) => forced.some((f) => f.alternate_id === altId && f.instance_id === id)).length;
      return n === 0 ? 'none' : n === ids.length ? 'all' : 'some';
    };
    ctx.openModal(`
      <h2>Count in alternates</h2>
      <p class="muted">${ids.length > 1 ? `These ${ids.length} pieces` : 'This piece'} will count entirely toward the alternates ticked below, wherever ${ids.length > 1 ? 'they sit' : 'it sits'}. Pieces drawn inside an alternate's shape are counted automatically - no need to tick those.</p>
      <div id="alt-inst-list" style="display:flex;flex-direction:column;gap:6px;margin:10px 0;">
        ${alternates
          .map(
            (a) => `<label style="display:flex;align-items:center;gap:8px;">
              <input type="checkbox" data-alt="${a.id}">
              <span class="alt-dot" style="background:${a.color};"></span>${ctx.escapeHtml(a.name)}
            </label>`
          )
          .join('')}
      </div>
      <div class="modal-actions">
        <button type="button" id="modal-cancel">Cancel</button>
        <button type="button" class="primary" id="alt-inst-save">Save</button>
      </div>
    `);
    const boxes = [...document.querySelectorAll('#alt-inst-list input')];
    const initial = new Map();
    for (const box of boxes) {
      const s = state(Number(box.dataset.alt));
      initial.set(box.dataset.alt, s);
      box.checked = s === 'all';
      box.indeterminate = s === 'some';
      box.addEventListener('change', () => {
        box.indeterminate = false;
      });
    }
    document.getElementById('modal-cancel').addEventListener('click', ctx.closeModal);
    document.getElementById('alt-inst-save').addEventListener('click', async () => {
      try {
        for (const box of boxes) {
          const was = initial.get(box.dataset.alt);
          if (box.indeterminate) continue;
          if (box.checked && was !== 'all') {
            await api('POST', `/api/projects/${projectId}/take-off-alternates/${box.dataset.alt}/instances`, { instance_ids: ids, include: true });
          } else if (!box.checked && was !== 'none') {
            await api('POST', `/api/projects/${projectId}/take-off-alternates/${box.dataset.alt}/instances`, { instance_ids: ids, include: false });
          }
        }
        ctx.closeModal();
        await load();
        ctx.showToast('Alternates updated.', 'success');
      } catch (err) {
        ctx.showToast(`Couldn't save: ${err.message}`, 'error');
      }
    });
  }

  // ---------- Wiring ----------
  // The floating ALT window: non-modal, so the sheet stays usable (and
  // drawable) while it's open. Built once, then just shown/hidden.
  function buildWindow() {
    win = document.createElement('div');
    win.className = 'alt-window';
    win.innerHTML = `
      <div class="alt-window-head">
        <h2>Alternates</h2>
        <span>
          <button type="button" id="alt-hide-btn" class="icon-btn" title="Show or hide the alternate shapes on this drawing">Hide</button>
          <button type="button" id="alt-new-btn" class="icon-btn" title="New alternate">+ New</button>
          <button type="button" id="alt-close-btn" class="icon-btn" title="Close">&times;</button>
        </span>
      </div>
      <p class="muted alt-window-hint">Draw a box or shape around an area. Take-offs inside it are totalled separately on the Take-offs page.</p>
      <div class="alt-options">
        <label class="chip-toggle" id="alt-axis-lock-chip" title="Keep each new edge at 0/45/90 degrees (hold Shift to release it while on)">
          <input type="checkbox" id="alt-axis-lock-checkbox"><span class="dot"></span>Lock axes
        </label>
        <label class="chip-toggle" id="alt-snap-points-chip" title="Snap clicks to nearby take-off points and shape corners">
          <input type="checkbox" id="alt-snap-points-checkbox"><span class="dot"></span>Snap to points
        </label>
      </div>
      <div id="alt-list"></div>`;
    // Open over the drawing (not the side pane): top-left of the sheet area.
    const wrap = document.getElementById('zoom-wrap');
    if (wrap) {
      const r = wrap.getBoundingClientRect();
      win.style.left = `${Math.round(r.left + 16)}px`;
      win.style.top = `${Math.round(r.top + 16)}px`;
      win.style.right = 'auto';
    }
    document.body.appendChild(win);
    makeDraggable(win);
    listEl = win.querySelector('#alt-list');
    listEl.addEventListener('click', onListClick);
    const newBtn = win.querySelector('#alt-new-btn');
    if (!ctx.canEdit) newBtn.style.display = 'none';
    newBtn.addEventListener('click', createAlternate);
    win.querySelector('#alt-hide-btn').addEventListener('click', toggleHidden);
    win.querySelector('#alt-close-btn').addEventListener('click', toggleWindow);
    win.querySelector('#alt-axis-lock-checkbox').addEventListener('change', (e) => ctx.setAxisLock(e.target.checked));
    win.querySelector('#alt-snap-points-checkbox').addEventListener('change', (e) => ctx.setSnapPoints(e.target.checked));
    syncOptions();
    renderList();
  }

  // The two options are shared with the normal take-off toolbar - reflect
  // whatever it currently has.
  function syncOptions() {
    if (!win) return;
    const axis = ctx.axisLockOn();
    const snap = ctx.snapToPointsOn();
    win.querySelector('#alt-axis-lock-checkbox').checked = axis;
    win.querySelector('#alt-axis-lock-chip').classList.toggle('checked', axis);
    win.querySelector('#alt-snap-points-checkbox').checked = snap;
    win.querySelector('#alt-snap-points-chip').classList.toggle('checked', snap);
  }

  function toggleWindow() {
    if (!win) buildWindow();
    else win.style.display = win.style.display === 'none' ? '' : 'none';
    const open = win.style.display !== 'none';
    if (!open) {
      cancelDraw();
      selectedZoneId = null;
      renderOverlay();
    }
    const btn = document.getElementById('takeoff-alt-btn');
    if (btn) btn.classList.toggle('active', open);
    if (open) {
      syncOptions();
      load();
    }
  }

  function setup() {
    setupDrawInteraction();
    return load();
  }

  return {
    setup,
    load,
    renderOverlay,
    refreshSummary,
    tooltipBreakdown,
    openInstanceModal,
    cancelDraw,
    toggleWindow,
    isDrawing: () => !!draw,
  };
}
