// Take-off geometry and quantity math, kept compatible with HammGrid's own
// sheet viewer (public/js/sheet.js) so a take-off placed in VR lines up with, and
// totals the same as, one placed on the PC. Sheet coordinates are PDF points
// multiplied by the sheet's "render scale", exactly as HammGrid stores them.

export const RENDER_SCALE = 2.5; // sheet.js RENDER_SCALE
export const MAX_RENDER_PX = 6000; // sheet.js MAX_RENDER_PX
export const MAX_RENDER_PX_COMPOSITE = 9000; // sheet.js MAX_RENDER_PX_COMPOSITE

export const STANDARD_SCALES = [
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

export function scaleLabel(feetPerInch) {
  const m = STANDARD_SCALES.find((s) => Math.abs(s.feetPerInch - feetPerInch) < 0.0001);
  return m ? m.label : `1" = ${Math.round(feetPerInch * 100) / 100}'`;
}

export function renderScaleFor(widthPt, heightPt, composite) {
  const longest = Math.max(widthPt, heightPt);
  return Math.min(RENDER_SCALE, (composite ? MAX_RENDER_PX_COMPOSITE : MAX_RENDER_PX) / longest);
}

// ---- quantities. `ctx` = { renderScale, feetPerInch, zones } for one sheet. ----
function zoneAt(ctx, pt) {
  return (ctx.zones || []).find((z) => pt.x >= z.x && pt.x <= z.x + z.width && pt.y >= z.y && pt.y <= z.y + z.height);
}

function centroid(pts) {
  const s = pts.reduce((a, p) => ({ x: a.x + p.x, y: a.y + p.y }), { x: 0, y: 0 });
  return { x: s.x / pts.length, y: s.y / pts.length };
}

export function effectiveScale(ctx, pts) {
  if (!ctx.zones || !ctx.zones.length) return ctx.feetPerInch;
  const z = zoneAt(ctx, centroid(pts));
  return z ? z.scale_feet_per_inch : ctx.feetPerInch;
}

const pxToFeet = (ctx, px, fpi) => (px / ctx.renderScale / 72) * fpi;

export function polylineLengthFeet(ctx, pts) {
  let t = 0;
  for (let i = 1; i < pts.length; i++) t += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  return pxToFeet(ctx, t, effectiveScale(ctx, pts));
}

export function polygonAreaFeet(ctx, pts) {
  let a2 = 0;
  for (let i = 0; i < pts.length; i++) {
    const p1 = pts[i];
    const p2 = pts[(i + 1) % pts.length];
    a2 += p1.x * p2.y - p2.x * p1.y;
  }
  const fpp = (1 / ctx.renderScale / 72) * effectiveScale(ctx, pts);
  return (Math.abs(a2) / 2) * fpp * fpp;
}

export const polygonPerimeterFeet = (ctx, pts) => polylineLengthFeet(ctx, [...pts, pts[0]]);

export function netAreaFeet(ctx, pts, holes) {
  return Math.max(0, polygonAreaFeet(ctx, pts) - (holes || []).reduce((s, h) => s + polygonAreaFeet(ctx, h), 0));
}

// ---- drawing helpers (same behaviour as sheet.js) ----
export function snapToAngle(from, to) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  if (dist === 0) return { ...to };
  const step = Math.PI / 4;
  const a = Math.round(Math.atan2(dy, dx) / step) * step;
  return { x: from.x + Math.cos(a) * dist, y: from.y + Math.sin(a) * dist };
}

export function boxCorners(a, b) {
  return [{ x: a.x, y: a.y }, { x: b.x, y: a.y }, { x: b.x, y: b.y }, { x: a.x, y: b.y }];
}

// 3-point arc: `from` is the last placed point, `through` a point on the curve, `to` the
// end. Returns the points after `from`, ending exactly on `to`.
export function arcPointsThrough(from, through, to, segments = 24) {
  const ax = from.x, ay = from.y, bx = through.x, by = through.y, cx = to.x, cy = to.y;
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-6) return [to];
  const aSq = ax * ax + ay * ay, bSq = bx * bx + by * by, cSq = cx * cx + cy * cy;
  const centerX = (aSq * (by - cy) + bSq * (cy - ay) + cSq * (ay - by)) / d;
  const centerY = (aSq * (cx - bx) + bSq * (ax - cx) + cSq * (bx - ax)) / d;
  const r = Math.hypot(ax - centerX, ay - centerY);
  const aFrom = Math.atan2(ay - centerY, ax - centerX);
  const aThrough = Math.atan2(by - centerY, bx - centerX);
  const aTo = Math.atan2(cy - centerY, cx - centerX);
  const twoPi = Math.PI * 2;
  let sweepCCW = aTo - aFrom;
  while (sweepCCW < 0) sweepCCW += twoPi;
  let throughCCW = aThrough - aFrom;
  while (throughCCW < 0) throughCCW += twoPi;
  const sweep = throughCCW <= sweepCCW ? sweepCCW : sweepCCW - twoPi;
  const pts = [];
  for (let i = 1; i <= segments; i++) {
    const ang = aFrom + sweep * (i / segments);
    pts.push({ x: centerX + r * Math.cos(ang), y: centerY + r * Math.sin(ang) });
  }
  pts[pts.length - 1] = { x: to.x, y: to.y };
  return pts;
}

export function fmtQty(type, v) {
  const unit = type === 'count' ? 'EA' : type === 'area' ? 'SF' : 'LF';
  const n = type === 'count' ? Math.round(v) : Math.round(v * 10) / 10;
  return `${n.toLocaleString('en-US')} ${unit}`;
}

export const itemUnit = (type) => (type === 'count' ? 'EA' : type === 'area' ? 'SF' : 'LF');

// Colors for new items, spread around the wheel like HammGrid's nextTakeoffColor.
export function nextColor(n) {
  const h = (n * 137.508) % 360;
  const s = 0.65, l = 0.45;
  const a = s * Math.min(l, 1 - l);
  const f = (k) => { const kk = (k + h / 30) % 12; return l - a * Math.max(-1, Math.min(kk - 3, Math.min(9 - kk, 1))); };
  const hex = (x) => Math.round(255 * x).toString(16).padStart(2, '0');
  return `#${hex(f(0))}${hex(f(8))}${hex(f(4))}`;
}
