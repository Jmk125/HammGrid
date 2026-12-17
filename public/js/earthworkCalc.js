// Earthwork (cut/fill) math - EXPERIMENTAL. Pure functions, no DOM, so it can be
// tested in Node (see docs/earthwork.md). Used by earthwork.js.
//
// Units: shape points are PDF points (1/72 in); `ftPerPt` converts a point
// distance to feet; elevations and thicknesses are feet and inches as entered.
//
// Method (details in docs/earthwork.md):
//   existing surface  = triangulation (Delaunay) of the existing contours (densified)
//                       and spot elevations
//   proposed surface  = same for proposed; where the proposed data does not reach
//                       the limit of work it ties into the existing surface at the
//                       limit boundary; pads force a flat elevation inside them
//   stripped subgrade = existing - removal thickness       (last drawn area wins)
//   finished subgrade = proposed - new section thickness   (last drawn area wins)
//   depth             = finished subgrade - stripped subgrade  (+ fill, - cut)
// Volumes come from sampling a grid of cells (about 1 ft) inside the limit.

const MAX_CELLS = 1.5e6;
const MAX_SURFACE_POINTS = 60000;

// ---------- Geometry helpers ----------

function bbox(polys) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const poly of polys) {
    for (const p of poly) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
  }
  return { minX, minY, maxX, maxY };
}

// Sets arr[cell] = value for every cell whose center is inside the polygon
// (even-odd). `onCell(k)` is called instead when given.
function fillPolygon(poly, grid, fn) {
  const { W, H, x0, y0, cell } = grid;
  const rows = new Array(H);
  const n = poly.length;
  for (let e = 0; e < n; e++) {
    const a = poly[e];
    const b = poly[(e + 1) % n];
    if (a.y === b.y) continue;
    const lo = a.y < b.y ? a : b;
    const hi = a.y < b.y ? b : a;
    // rows j with center y in [lo.y, hi.y)
    const j0 = Math.max(0, Math.ceil((lo.y - y0) / cell - 0.5));
    const j1 = Math.min(H - 1, Math.ceil((hi.y - y0) / cell - 0.5) - 1);
    for (let j = j0; j <= j1; j++) {
      const y = y0 + (j + 0.5) * cell;
      const x = lo.x + ((y - lo.y) / (hi.y - lo.y)) * (hi.x - lo.x);
      (rows[j] || (rows[j] = [])).push(x);
    }
  }
  for (let j = 0; j < H; j++) {
    const xs = rows[j];
    if (!xs || xs.length < 2) continue;
    xs.sort((p, q) => p - q);
    for (let t = 0; t + 1 < xs.length; t += 2) {
      const i0 = Math.max(0, Math.ceil((xs[t] - x0) / cell - 0.5));
      const i1 = Math.min(W - 1, Math.ceil((xs[t + 1] - x0) / cell - 0.5) - 1);
      for (let i = i0; i <= i1; i++) fn(j * W + i);
    }
  }
}

function polyLength(points, closed) {
  let len = 0;
  const n = points.length;
  const segs = closed ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const a = points[i];
    const b = points[(i + 1) % n];
    len += Math.hypot(b.x - a.x, b.y - a.y);
  }
  return len;
}

// ---------- Surfaces ----------

// Collects {x,y,z} points: contour/spot vertices plus points added along every
// contour segment at `spacing` so triangles follow the contour lines.
function collectSurfacePoints(shapes, spacing) {
  const out = new Map();
  const add = (x, y, z) => {
    const key = `${Math.round(x * 20)},${Math.round(y * 20)}`;
    if (!out.has(key)) out.set(key, { x, y, z });
  };
  for (const s of shapes) {
    if (s.kind === 'spot') {
      add(s.points[0].x, s.points[0].y, s.elevation);
    } else if (s.kind === 'contour') {
      const pts = s.points;
      for (let i = 0; i < pts.length; i++) {
        add(pts[i].x, pts[i].y, s.elevation);
        if (i === pts.length - 1) continue;
        const a = pts[i];
        const b = pts[i + 1];
        const len = Math.hypot(b.x - a.x, b.y - a.y);
        const steps = Math.ceil(len / spacing);
        for (let k = 1; k < steps; k++) {
          const t = k / steps;
          add(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, s.elevation);
        }
      }
    }
  }
  return [...out.values()];
}

function triangulate(points, Delaunator) {
  if (points.length < 3) return null;
  const coords = new Float64Array(points.length * 2);
  points.forEach((p, i) => {
    coords[2 * i] = p.x;
    coords[2 * i + 1] = p.y;
  });
  const d = new Delaunator(coords);
  if (!d.triangles || d.triangles.length === 0) return null;
  return {
    tri: d.triangles,
    xs: points.map((p) => p.x),
    ys: points.map((p) => p.y),
    zs: points.map((p) => p.z),
  };
}

// Interpolates the surface onto every grid cell center (NaN outside its hull).
function rasterize(surface, grid) {
  const { W, H, x0, y0, cell } = grid;
  const out = new Float32Array(W * H).fill(NaN);
  const { tri, xs, ys, zs } = surface;
  for (let t = 0; t < tri.length; t += 3) {
    const a = tri[t];
    const b = tri[t + 1];
    const c = tri[t + 2];
    const ax = xs[a];
    const ay = ys[a];
    const bx = xs[b];
    const by = ys[b];
    const cx = xs[c];
    const cy = ys[c];
    const det = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (Math.abs(det) < 1e-12) continue;
    const minX = Math.min(ax, bx, cx);
    const maxX = Math.max(ax, bx, cx);
    const minY = Math.min(ay, by, cy);
    const maxY = Math.max(ay, by, cy);
    const i0 = Math.max(0, Math.ceil((minX - x0) / cell - 0.5));
    const i1 = Math.min(W - 1, Math.floor((maxX - x0) / cell - 0.5));
    const j0 = Math.max(0, Math.ceil((minY - y0) / cell - 0.5));
    const j1 = Math.min(H - 1, Math.floor((maxY - y0) / cell - 0.5));
    const za = zs[a];
    const zb = zs[b];
    const zc = zs[c];
    for (let j = j0; j <= j1; j++) {
      const py = y0 + (j + 0.5) * cell;
      for (let i = i0; i <= i1; i++) {
        const px = x0 + (i + 0.5) * cell;
        const l1 = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / det;
        const l2 = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / det;
        const l3 = 1 - l1 - l2;
        if (l1 >= -1e-9 && l2 >= -1e-9 && l3 >= -1e-9) out[j * W + i] = l1 * za + l2 * zb + l3 * zc;
      }
    }
  }
  return out;
}

// ---------- Main ----------

export function computeEarthwork({ shapes, ftPerPt, Delaunator }) {
  const warnings = [];
  const fail = (error) => ({ ok: false, error });
  if (!(ftPerPt > 0)) return fail('Set the sheet scale first (Measure section).');
  if (!Delaunator) return fail('The triangulation library did not load - refresh the page.');

  const limits = shapes.filter((s) => s.kind === 'limit');
  if (limits.length === 0) return fail('Draw the limit of work first (Limit tool).');
  const holes = shapes.filter((s) => s.kind === 'hole');
  const byId = (a, b) => a.id - b.id;
  const removals = shapes.filter((s) => s.kind === 'removal').sort(byId);
  const sections = shapes.filter((s) => s.kind === 'section').sort(byId);
  const pads = shapes.filter((s) => s.kind === 'pad').sort(byId);
  const existingShapes = shapes.filter((s) => (s.kind === 'contour' || s.kind === 'spot') && s.surface === 'existing');
  const proposedShapes = shapes.filter((s) => (s.kind === 'contour' || s.kind === 'spot') && s.surface === 'proposed');
  if (existingShapes.length === 0) return fail('Trace the existing contours (or spot elevations) first.');
  if (proposedShapes.length === 0 && pads.length === 0) return fail('Trace the proposed contours (or spot elevations) first.');

  // Grid over the limit's bounding box.
  const box = bbox(limits.map((s) => s.points));
  const widthFt = (box.maxX - box.minX) * ftPerPt;
  const heightFt = (box.maxY - box.minY) * ftPerPt;
  if (!(widthFt > 0 && heightFt > 0)) return fail('The limit of work has no area.');
  const cellFt = Math.max(1, Math.sqrt((widthFt * heightFt) / MAX_CELLS));
  const cell = cellFt / ftPerPt;
  const W = Math.max(1, Math.ceil((box.maxX - box.minX) / cell));
  const H = Math.max(1, Math.ceil((box.maxY - box.minY) / cell));
  const grid = { W, H, x0: box.minX, y0: box.minY, cell };
  const N = W * H;
  const cellAreaSF = cellFt * cellFt;

  // Inside the limit (union of outlines) and not in a hole.
  const mask = new Uint8Array(N);
  for (const s of limits) fillPolygon(s.points, grid, (k) => (mask[k] = 1));
  for (const s of holes) fillPolygon(s.points, grid, (k) => (mask[k] = 0));

  // Surfaces.
  const totalLenFt = existingShapes
    .concat(proposedShapes)
    .filter((s) => s.kind === 'contour')
    .reduce((sum, s) => sum + polyLength(s.points, false) * ftPerPt, 0);
  const spacingFt = Math.max(4, totalLenFt / MAX_SURFACE_POINTS);
  const spacing = spacingFt / ftPerPt;

  const existingPts = collectSurfacePoints(existingShapes, spacing);
  const existingSurface = triangulate(existingPts, Delaunator);
  if (!existingSurface) return fail('Existing contours need at least three points that are not in a straight line.');
  const exist = rasterize(existingSurface, grid);

  let propPts = collectSurfacePoints(proposedShapes, spacing);
  let tieIns = 0;
  let prop;
  if (propPts.length >= 3) {
    const first = triangulate(propPts, Delaunator);
    prop = first ? rasterize(first, grid) : null;
  }
  // Where the proposed data does not reach the limit boundary, tie into
  // existing there so the proposed surface covers the whole limit.
  if (propPts.length > 0 || pads.length === 0) {
    const sampleAt = (arr, p) => {
      // Clamp so points exactly on the max edge of the limit still read the edge cell.
      const i = Math.min(W - 1, Math.max(0, Math.floor((p.x - grid.x0) / cell)));
      const j = Math.min(H - 1, Math.max(0, Math.floor((p.y - grid.y0) / cell)));
      return arr[j * W + i];
    };
    const tie = [];
    for (const s of limits) {
      const pts = s.points;
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / spacing));
        for (let k = 0; k < steps; k++) {
          const t = k / steps;
          const p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
          const covered = prop ? !Number.isNaN(sampleAt(prop, p)) : false;
          const z = sampleAt(exist, p);
          if (!covered && !Number.isNaN(z)) tie.push({ x: p.x, y: p.y, z });
        }
      }
    }
    if (tie.length > 0) {
      tieIns = tie.length;
      const seen = new Set(propPts.map((p) => `${Math.round(p.x * 20)},${Math.round(p.y * 20)}`));
      for (const p of tie) {
        const key = `${Math.round(p.x * 20)},${Math.round(p.y * 20)}`;
        if (!seen.has(key)) {
          seen.add(key);
          propPts.push(p);
        }
      }
      const second = triangulate(propPts, Delaunator);
      if (second) prop = rasterize(second, grid);
    }
  }
  if (!prop && pads.length === 0) return fail('Proposed contours need at least three points that are not in a straight line.');
  if (!prop) prop = new Float32Array(N).fill(NaN);

  // Pads force the proposed finish elevation (top of slab) inside them.
  for (const s of pads) fillPolygon(s.points, grid, (k) => (prop[k] = s.elevation));

  // Removal / new-section areas: the last one drawn owns a cell.
  const remOwner = new Int32Array(N).fill(-1);
  const secOwner = new Int32Array(N).fill(-1);
  removals.forEach((s, idx) => fillPolygon(s.points, grid, (k) => (remOwner[k] = idx)));
  sections.forEach((s, idx) => fillPolygon(s.points, grid, (k) => (secOwner[k] = idx)));

  const depth = new Float32Array(N).fill(NaN);
  // Kept so the viewer can explain any spot under the cursor.
  const stripped = new Float32Array(N).fill(NaN);
  const finished = new Float32Array(N).fill(NaN);
  let cutCF = 0;
  let fillCF = 0;
  let cells = 0;
  let uncovered = 0;
  let maxCut = 0;
  let maxFill = 0;
  const remTotals = removals.map(() => 0);
  const secTotals = sections.map(() => 0);
  for (let k = 0; k < N; k++) {
    if (!mask[k]) continue;
    cells++;
    const e = exist[k];
    const p = prop[k];
    if (Number.isNaN(e) || Number.isNaN(p)) {
      uncovered++;
      continue;
    }
    const ro = remOwner[k];
    const so = secOwner[k];
    const strippedZ = e - (ro >= 0 ? removals[ro].thickness / 12 : 0);
    const finishedZ = p - (so >= 0 ? sections[so].thickness / 12 : 0);
    const d = finishedZ - strippedZ;
    depth[k] = d;
    stripped[k] = strippedZ;
    finished[k] = finishedZ;
    if (d > 0) {
      fillCF += d * cellAreaSF;
      if (d > maxFill) maxFill = d;
    } else if (d < 0) {
      cutCF += -d * cellAreaSF;
      if (-d > maxCut) maxCut = -d;
    }
    if (ro >= 0) remTotals[ro]++;
    if (so >= 0) secTotals[so]++;
  }

  // Group removals / sections by label + thickness for the report.
  const group = (list, counts) => {
    const map = new Map();
    list.forEach((s, idx) => {
      if (counts[idx] === 0) return;
      const key = `${s.label || ''}|${s.thickness}`;
      if (!map.has(key)) map.set(key, { label: s.label || '', thicknessIn: s.thickness, areaSF: 0, cy: 0 });
      const g = map.get(key);
      g.areaSF += counts[idx] * cellAreaSF;
    });
    for (const g of map.values()) g.cy = (g.areaSF * g.thicknessIn) / 12 / 27;
    return [...map.values()];
  };

  const uncoveredSF = uncovered * cellAreaSF;
  if (uncovered > 0) {
    warnings.push(
      `${Math.round(uncoveredSF).toLocaleString()} SF of the limit has no existing elevations (shown gray) and is not counted. Trace contours or add spots out to the limit.`
    );
  }
  if (tieIns > 0) warnings.push('Proposed contours do not reach the whole limit - the proposed surface ties into existing at the limit boundary.');

  return {
    ok: true,
    warnings,
    totals: {
      cutCY: cutCF / 27,
      fillCY: fillCF / 27,
      areaSF: cells * cellAreaSF,
      uncoveredSF,
      maxCutFt: maxCut,
      maxFillFt: maxFill,
    },
    removals: group(removals, remTotals),
    sections: group(sections, secTotals),
    ftPerPt,
    grid: { ...grid, cellFt, depth, mask, exist, prop, stripped, finished, remOwner, secOwner },
    layers: {
      removals: removals.map((s) => ({ label: s.label || '', thicknessIn: s.thickness })),
      sections: sections.map((s) => ({ label: s.label || '', thicknessIn: s.thickness })),
    },
    stats: { existingPoints: existingPts.length, proposedPoints: propPts.length, tieIns, cells },
  };
}

// Net and shrink/swell figures from a result's totals (percentages as entered
// on the job). cut is bank yards; "loose" cut swells; fill needs extra bank
// yards to make up for compaction.
export function adjustedTotals(totals, shrinkPct, swellPct) {
  const fillNeeded = totals.fillCY * (1 + (shrinkPct || 0) / 100);
  return {
    netBankCY: totals.cutCY - totals.fillCY, // + = more cut than fill (export), - = import
    fillBankNeededCY: fillNeeded,
    netAdjustedCY: totals.cutCY - fillNeeded,
    cutLooseCY: totals.cutCY * (1 + (swellPct || 0) / 100),
  };
}
