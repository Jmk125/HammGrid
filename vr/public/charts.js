// Sample content for the VR room prototype. Everything here is made up so the
// room can be tried without touching real HammGrid data.

const SAMPLE_SHEETS = [
  { number: 'A101', title: 'FIRST FLOOR PLAN' },
  { number: 'A102', title: 'SECOND FLOOR PLAN' },
  { number: 'A201', title: 'EXTERIOR ELEVATIONS' },
  { number: 'S101', title: 'FOUNDATION PLAN' },
  { number: 'M101', title: 'HVAC FIRST FLOOR' },
  { number: 'E101', title: 'POWER PLAN FIRST FLOOR' },
];

// Take-off items per sheet number.
const SAMPLE_TAKEOFFS = {
  A101: [
    { name: 'Type 1 partition, 3-5/8" stud', qty: '412 LF', color: '#e53935' },
    { name: 'Type 2 partition, rated', qty: '186 LF', color: '#fb8c00' },
    { name: 'Hollow metal doors', qty: '14 EA', color: '#43a047' },
    { name: 'ACT ceiling, 2x2', qty: '3,840 SF', color: '#1e88e5' },
    { name: 'Resilient base', qty: '598 LF', color: '#8e24aa' },
  ],
  A102: [
    { name: 'Type 1 partition, 3-5/8" stud', qty: '350 LF', color: '#e53935' },
    { name: 'Hollow metal doors', qty: '11 EA', color: '#43a047' },
    { name: 'ACT ceiling, 2x2', qty: '3,120 SF', color: '#1e88e5' },
  ],
  A201: [
    { name: 'Brick veneer', qty: '5,200 SF', color: '#d84315' },
    { name: 'Aluminum storefront', qty: '640 SF', color: '#00acc1' },
  ],
  S101: [
    { name: 'Strip footing', qty: '720 LF', color: '#6d4c41' },
    { name: 'Slab on grade, 5"', qty: '11,400 SF', color: '#757575' },
  ],
  M101: [
    { name: 'Rectangular duct', qty: '1,260 LF', color: '#3949ab' },
    { name: 'Diffusers', qty: '48 EA', color: '#00897b' },
  ],
  E101: [
    { name: 'Duplex receptacles', qty: '86 EA', color: '#f9a825' },
    { name: 'Conduit, 3/4" EMT', qty: '2,100 LF', color: '#5e35b1' },
  ],
};

export let SHEETS = SAMPLE_SHEETS;
export let TAKEOFFS = SAMPLE_TAKEOFFS;
export const dataState = { mode: 'sample', project: null };

// ---- real HammGrid sheets (loaded through the VR server's /hg/ proxy) ----
const imgCache = new Map();
let onImageLoaded = () => {};
export function setImageLoadedHandler(fn) { onImageLoaded = fn; }

// Returns the image once it has loaded, otherwise null (and starts loading it).
export function hgImage(url) {
  let e = imgCache.get(url);
  if (!e) {
    const img = new Image();
    e = { img, ok: false };
    img.onload = () => { e.ok = true; onImageLoaded(); };
    img.onerror = () => { e.failed = true; };
    img.src = url;
    imgCache.set(url, e);
  }
  return e.ok ? e.img : null;
}

// Let go of a big image once its texture has been evicted (the Quest has limited memory).
export function hgForget(url) {
  const e = imgCache.get(url);
  if (!e) return;
  imgCache.delete(url);
  e.img.onload = null;
  e.img.src = '';
}

export const thumbUrl = (s) => `/hg/sheet-versions/${s.versionId}/thumb`;
export const previewUrl = (s) => `/hg/sheet-versions/${s.versionId}/preview`;

export function useRealSheets(project, sheets) {
  SHEETS = sheets;
  TAKEOFFS = {}; // sample take-offs must not show up on real sheets that share a number
  dataState.mode = 'real';
  dataState.project = project;
  cache.clear();
}

export const DOCS = [
  { name: 'RFI 012 - Door hardware at 104', note: 'Open' },
  { name: 'RFI 013 - Slab depression at kitchen', note: 'Answered' },
  { name: 'Submittal 08 11 13 - Hollow metal', note: 'Approved as noted' },
  { name: 'Submittal 09 51 00 - Acoustical ceilings', note: 'Under review' },
  { name: 'ASI-014 - Corridor revisions', note: 'Issued' },
];

export const FLAGS = [
  { name: 'Verify wall type at gridline C/3', note: 'A101' },
  { name: 'Ceiling height conflicts with duct', note: 'A102' },
  { name: 'Door 104 swing unclear', note: 'A101' },
  { name: 'Footing step not shown on plan', note: 'S101' },
];

const cache = new Map();

// A fake drawing sheet, 3072x2048 (36x24 in proportions), with text at
// different sizes so readability can be judged on any window.
export function sheetCanvas(idx) {
  if (cache.has(idx)) return cache.get(idx);
  if (SHEETS[idx].versionId) return realSheetCanvas(idx);
  const { number, title } = SHEETS[idx];
  const W = 3072;
  const H = 2048;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d');
  const k = W / 4096; // draw in 4096-wide coordinates
  g.scale(k, k);
  g.fillStyle = '#fff';
  g.fillRect(0, 0, 4096, 2731);
  g.strokeStyle = '#000';
  g.lineWidth = 6;
  g.strokeRect(60, 60, 4096 - 120, 2731 - 120);

  g.strokeRect(4096 - 700, 2731 - 420, 580, 300);
  g.fillStyle = '#000';
  g.font = 'bold 44px Arial';
  g.fillText(`${number}  ${title}`, 4096 - 690, 2731 - 340);
  g.font = '28px Arial';
  g.fillText('Lincoln Elementary - sample sheet', 4096 - 690, 2731 - 290);

  g.font = 'bold 120px Arial';
  g.fillText(number, 200, 260);
  g.font = '60px Arial';
  g.fillText(title, 200, 340);

  const sizes = [44, 32, 24, 18, 14, 11];
  let y = 460;
  for (const px of sizes) {
    g.font = `${px}px Arial`;
    g.fillText(`${px} px: DOOR 104  3'-0" x 7'-0"  HM FRAME, 20 GA   CMU 8"  GWB 5/8" TYPE X  SEE A-501`, 200, y);
    y += px * 1.9 + 14;
  }

  // Plan, shifted a little per sheet so each looks different.
  const dx = (idx % 3) * 120;
  const dy = (idx % 2) * 100;
  g.lineWidth = 10;
  g.strokeRect(1500 + dx, 420 + dy, 1700 - dx, 1300 - dy);
  g.lineWidth = 6;
  g.beginPath();
  g.moveTo(2300, 420 + dy); g.lineTo(2300, 1300);
  g.moveTo(1500 + dx, 1100); g.lineTo(2300, 1100);
  g.moveTo(2300, 1300); g.lineTo(3200, 1300);
  g.stroke();
  g.font = '22px Arial';
  g.fillText("24'-6\"", 1900, 400 + dy);
  g.fillText("28'-0\"", 2750, 400 + dy);
  g.font = '16px Arial';
  g.fillText('CLASSROOM 104', 1620, 720);
  g.fillText('CORRIDOR', 2600, 900);
  g.font = '12px Arial';
  g.fillText('1/8" = 1\'-0"   NOTE: VERIFY ALL DIMENSIONS IN FIELD', 1500, 1850);
  cache.set(idx, c);
  return c;
}

// A real sheet: its preview image fitted into the same 3072x2048 area the sample
// sheets use, centred, with the page's own aspect ratio kept.
function realSheetCanvas(idx) {
  const W = 3072;
  const H = 2048;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, W, H);
  const img = hgImage(previewUrl(SHEETS[idx]));
  if (!img) {
    g.fillStyle = '#888';
    g.font = '60px Arial';
    g.textAlign = 'center';
    g.fillText('Loading sheet...', W / 2, H / 2);
    return c; // not cached: asked for again once the image arrives
  }
  const k = Math.min(W / img.naturalWidth, H / img.naturalHeight);
  const w = img.naturalWidth * k;
  const h = img.naturalHeight * k;
  g.imageSmoothingQuality = 'high';
  g.drawImage(img, (W - w) / 2, (H - h) / 2, w, h);
  cache.set(idx, c);
  return c;
}
