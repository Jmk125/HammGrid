// Take-off alternates geometry: how much of a placed take-off instance lies
// inside an alternate's drawn shapes. ONE implementation shared by both sides,
// same as takeoffColorRuleCore.js: the server (lib/takeoffAlternates.js) uses
// it for the Take-offs page totals, the sheet viewer uses it for the hover
// tooltip - so the two can never disagree. Hence no import/export statements.
// Geometry is in drawing-pixel space (same as take_off_instances.geometry).
(function (root) {
const EPS = 1e-9;

// Even-odd point-in-ring.
function pointInRing(p, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i];
    const b = ring[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

function inAnyPoly(p, polys) {
  for (const ring of polys) if (pointInRing(p, ring)) return true;
  return false;
}

// Parameter t along a->b where it crosses c->d, or null.
function segmentCrossT(a, b, c, d) {
  const rx = b.x - a.x;
  const ry = b.y - a.y;
  const sx = d.x - c.x;
  const sy = d.y - c.y;
  const denom = rx * sy - ry * sx;
  if (Math.abs(denom) < EPS) return null;
  const t = ((c.x - a.x) * sy - (c.y - a.y) * sx) / denom;
  const u = ((c.x - a.x) * ry - (c.y - a.y) * rx) / denom;
  return t > 0 && t < 1 && u >= 0 && u <= 1 ? t : null;
}

// Length of segment a->b lying inside the union of the polygons.
function segmentInsideLength(a, b, polys) {
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  if (len < EPS) return 0;
  const ts = [0, 1];
  for (const ring of polys) {
    for (let i = 0; i < ring.length; i++) {
      const t = segmentCrossT(a, b, ring[i], ring[(i + 1) % ring.length]);
      if (t !== null) ts.push(t);
    }
  }
  ts.sort((x, y) => x - y);
  let inside = 0;
  for (let i = 1; i < ts.length; i++) {
    const t0 = ts[i - 1];
    const t1 = ts[i];
    if (t1 - t0 < EPS) continue;
    const tm = (t0 + t1) / 2;
    const mid = { x: a.x + (b.x - a.x) * tm, y: a.y + (b.y - a.y) * tm };
    if (inAnyPoly(mid, polys)) inside += (t1 - t0) * len;
  }
  return inside;
}

function polylineLength(pts, closed) {
  let total = 0;
  const n = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    total += Math.hypot(b.x - a.x, b.y - a.y);
  }
  return total;
}

function polylineInsideLength(pts, polys, closed) {
  let total = 0;
  const n = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < n; i++) total += segmentInsideLength(pts[i], pts[(i + 1) % pts.length], polys);
  return total;
}

// x-intervals of a set of rings along the horizontal line y (even-odd across
// all the rings given).
function intervalsAt(rings, y) {
  const xs = [];
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      if (a.y > y !== b.y > y) xs.push(a.x + ((y - a.y) / (b.y - a.y)) * (b.x - a.x));
    }
  }
  xs.sort((p, q) => p - q);
  const out = [];
  for (let i = 0; i + 1 < xs.length; i += 2) out.push([xs[i], xs[i + 1]]);
  return out;
}

function mergeIntervals(list) {
  list.sort((p, q) => p[0] - q[0]);
  const out = [];
  for (const iv of list) {
    const last = out[out.length - 1];
    if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1]);
    else out.push([iv[0], iv[1]]);
  }
  return out;
}

function overlapLength(a, b) {
  let total = 0;
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const lo = Math.max(a[i][0], b[j][0]);
    const hi = Math.min(a[i][1], b[j][1]);
    if (hi > lo) total += hi - lo;
    if (a[i][1] < b[j][1]) i++;
    else j++;
  }
  return total;
}

// Exact area of (subject rings, even-odd) intersected with the union of the
// polygons: between consecutive vertex heights both shapes' cross-sections are
// linear in y, so (cross-section at the band's middle) x (band height) is exact.
// Returns { total, inside } - subject's own area and the part inside the union.
function areaInside(subjectRings, polys) {
  const ys = new Set();
  for (const ring of subjectRings) for (const p of ring) ys.add(p.y);
  for (const ring of polys) for (const p of ring) ys.add(p.y);
  const sorted = [...ys].sort((p, q) => p - q);
  let total = 0;
  let inside = 0;
  for (let i = 1; i < sorted.length; i++) {
    const y0 = sorted[i - 1];
    const y1 = sorted[i];
    const dy = y1 - y0;
    if (dy < EPS) continue;
    const ym = (y0 + y1) / 2;
    const subject = intervalsAt(subjectRings, ym);
    if (!subject.length) continue;
    for (const iv of subject) total += (iv[1] - iv[0]) * dy;
    const zone = [];
    for (const ring of polys) zone.push(...intervalsAt([ring], ym));
    if (zone.length) inside += overlapLength(subject, mergeIntervals(zone)) * dy;
  }
  return { total, inside };
}

function clamp01(n) {
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

// Fractions (0..1) of an instance inside the union of `polys`:
// { q } for its quantity, { p } for its perimeter (area items).
function insideFractions(type, geometry, polys) {
  const pts = (geometry && geometry.points) || [];
  if (!pts.length || !polys.length) return { q: 0, p: 0 };
  if (type === 'count') {
    let n = 0;
    for (const pt of pts) if (inAnyPoly(pt, polys)) n++;
    return { q: n / pts.length, p: 0 };
  }
  if (type === 'area') {
    if (pts.length < 3) return { q: 0, p: 0 };
    const rings = [pts, ...((geometry.holes || []).filter((h) => h && h.length >= 3))];
    const { total, inside } = areaInside(rings, polys);
    const perim = polylineLength(pts, true);
    return {
      q: total > EPS ? clamp01(inside / total) : 0,
      p: perim > EPS ? clamp01(polylineInsideLength(pts, polys, true) / perim) : 0,
    };
  }
  const len = polylineLength(pts, false);
  if (len < EPS) return { q: inAnyPoly(pts[0], polys) ? 1 : 0, p: 0 };
  return { q: clamp01(polylineInsideLength(pts, polys, false) / len), p: 0 };
}


  // Split one instance across alternates. byAlt: Map(alternateId -> [ring]),
  // forcedAlts: Set(alternateId) manually assigned. Returns Map: 'base' or an
  // alternate id -> {q, p} quantity/perimeter. An instance inside two
  // alternates counts in both (and none of it in base).
  function splitInstance(type, geometry, quantity, perimeter, byAlt, forcedAlts) {
    const out = new Map();
    let anyQ = 0;
    let anyP = 0;
    const perAlt = new Map();
    if (byAlt && geometry) {
      const all = [];
      for (const [altId, rings] of byAlt) {
        perAlt.set(altId, insideFractions(type, geometry, rings));
        all.push(...rings);
      }
      const union = insideFractions(type, geometry, all);
      anyQ = union.q;
      anyP = union.p;
    }
    if (forcedAlts) {
      for (const altId of forcedAlts) perAlt.set(altId, { q: 1, p: 1 });
      if (forcedAlts.size) {
        anyQ = 1;
        anyP = 1;
      }
    }
    out.set('base', { q: (quantity || 0) * (1 - anyQ), p: (perimeter || 0) * (1 - anyP) });
    for (const [altId, f] of perAlt) out.set(altId, { q: (quantity || 0) * f.q, p: (perimeter || 0) * f.p });
    return out;
  }

  const api = { insideFractions, pointInRing, splitInstance };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TakeoffAlternatesCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
