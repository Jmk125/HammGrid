// VR take-off room prototype: windows you can place anywhere, a nav bar that
// follows you and drives the selected window, take-off panes that show the
// drawing you are looking at, and saved layouts. All content is sample data.
import * as THREE from 'three';
import { VRButton } from 'three/addons/webxr/VRButton.js';
import { SHEETS, TAKEOFFS, DOCS, FLAGS, sheetCanvas } from './charts.js';

const TB = 110; // title bar height in canvas px
const STRIP = 100; // sheet control strip height
const SENS = 2.5; // gaze-warp mouse: canvas px per mouse px
const LAYOUT_KEY = 'hammgridvr.layout.v1';
const UP = new THREE.Vector3(0, 1, 0);

const DIMS = {
  drawings: { cw: 3072, ch: TB + STRIP + 2048, w: 1.8 },
  takeoffs: { cw: 1536, ch: 2048, w: 0.9 },
  documents: { cw: 1536, ch: 2048, w: 0.9 },
  flags: { cw: 1536, ch: 2048, w: 0.9 },
  nav: { cw: 2816, ch: 220, w: 1.5 },
  puck: { cw: 256, ch: 256, w: 0.09 },
};
const KIND_LABEL = { drawings: 'Drawings', takeoffs: 'Take-offs', documents: 'Documents', flags: 'Flags' };

// ---------- three.js basics ----------
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.xr.enabled = true;
renderer.xr.setReferenceSpaceType('local-floor');
document.body.appendChild(renderer.domElement);
document.getElementById('vrbtn').appendChild(VRButton.createButton(renderer));

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x15171c);
const camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.05, 60);
camera.position.set(0, 1.3, 0);
scene.add(new THREE.GridHelper(14, 28, 0x3a4050, 0x262a33));

// ---------- state ----------
const app = {
  wins: [],
  nav: null,
  puck: null,
  selected: null, // the window the nav bar drives
  activeSheetWinId: null, // the drawing window you are looking at
  navHidden: false,
  gazeMode: new URLSearchParams(location.search).has('gaze'),
  cursor: { win: null, u: 0.5, v: 0.5, src: 'mouse' },
  grab: null,
  lastCtrl: null,
  mouse: { x: 0, y: 0, have: false },
  gaze: { win: null, dwell: 0, hit: null },
  loadedFromSave: false,
  status: 'Ready.',
};
window.__room = app; // handy for debugging in the console

const isGaze = () => renderer.xr.isPresenting || app.gazeMode;
const raycaster = new THREE.Raycaster();
const tmpV = new THREE.Vector3();
const tmpV2 = new THREE.Vector3();
const tmpQ = new THREE.Quaternion();

function setStatus(msg) {
  app.status = msg;
  const el = document.getElementById('status');
  if (el) el.textContent = msg;
  if (app.nav) app.nav.dirty = true;
}

// ---------- windows ----------
let nextId = 1;
const maxAniso = renderer.capabilities.getMaxAnisotropy();

class Win {
  constructor(kind) {
    this.id = nextId++;
    this.kind = kind;
    this.mode = 'list';
    this.sheetIdx = 0;
    this.follow = false;
    this.followOffset = new THREE.Vector3();
    this.followQuat = new THREE.Quaternion();
    this.selectedRow = -1;
    this.hoverKey = null;
    this.regions = [];
    this.dirty = true;

    this.group = new THREE.Group();
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: 0xffffff }));
    this.mesh.userData.win = this;
    this.frame = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ color: 0x2b303b, side: THREE.DoubleSide }),
    );
    this.frame.position.z = -0.004;
    this.group.add(this.frame, this.mesh);
    scene.add(this.group);
    this.setKind(kind);
  }

  get height() { return (this.width * this.ch) / this.cw; }

  setKind(kind) {
    this.kind = kind;
    this.mode = 'list';
    this.selectedRow = -1;
    const d = DIMS[kind];
    this.cw = d.cw;
    this.ch = d.ch;
    this.width = d.w;
    this.canvas = document.createElement('canvas');
    this.canvas.width = this.cw;
    this.canvas.height = this.ch;
    if (this.tex) this.tex.dispose();
    this.tex = new THREE.CanvasTexture(this.canvas);
    this.tex.colorSpace = THREE.SRGBColorSpace;
    this.tex.anisotropy = maxAniso;
    this.mesh.material.map = this.tex;
    this.mesh.material.needsUpdate = true;
    this.applySize();
    this.dirty = true;
  }

  applySize() {
    const pad = this.kind === 'nav' || this.kind === 'puck' ? 0.02 : 0.05;
    this.mesh.scale.set(this.width, this.height, 1);
    this.frame.scale.set(this.width + pad, this.height + pad, 1);
  }

  dispose() {
    scene.remove(this.group);
    this.tex.dispose();
    this.mesh.geometry.dispose();
    this.frame.geometry.dispose();
  }
}

function addWin(kind, o = {}) {
  const w = new Win(kind);
  if (o.sheet !== undefined) { w.mode = 'sheet'; w.sheetIdx = o.sheet; }
  if (o.width) { w.width = o.width; w.applySize(); }
  if (o.follow) w.follow = true;
  app.wins.push(w);
  return w;
}

// Place a window on a circle around a head frame. yaw in degrees, left positive.
function placeAround(w, frame, yawDeg, dist, height) {
  const a = THREE.MathUtils.degToRad(yawDeg);
  const local = tmpV.set(-Math.sin(a) * dist, 0, -Math.cos(a) * dist).applyAxisAngle(UP, frame.yaw);
  w.group.position.set(frame.pos.x + local.x, height, frame.pos.z + local.z);
  w.group.quaternion.setFromAxisAngle(UP, frame.yaw + a);
  if (w.follow) enableFollow(w);
}

function headFrame() {
  camera.updateMatrixWorld(true);
  const pos = camera.getWorldPosition(new THREE.Vector3());
  const dir = camera.getWorldDirection(new THREE.Vector3());
  dir.y = 0;
  if (dir.lengthSq() < 1e-6) dir.set(0, 0, -1);
  dir.normalize();
  return { pos, dir, yaw: Math.atan2(-dir.x, -dir.z) };
}

function enableFollow(w) {
  const f = headFrame();
  w.follow = true;
  w.followOffset.copy(w.group.position).sub(f.pos).applyAxisAngle(UP, -f.yaw);
  const qYaw = new THREE.Quaternion().setFromAxisAngle(UP, f.yaw);
  w.followQuat.copy(qYaw).invert().multiply(w.group.quaternion);
  w.dirty = true;
}

// ---------- drawing window contents ----------
function txt(g, s, x, y, size, color = '#e8ebf0', bold = false, align = 'left') {
  g.font = `${bold ? 'bold ' : ''}${size}px Arial`;
  g.fillStyle = color;
  g.textAlign = align;
  g.fillText(s, x, y);
  g.textAlign = 'left';
}

function rrect(g, x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

function btn(win, g, x, y, w, h, label, fn, o = {}) {
  const key = `${label}@${Math.round(x)},${Math.round(y)}`;
  win.regions.push({ x, y, w, h, fn, key });
  const hot = win.hoverKey === key;
  rrect(g, x, y, w, h, Math.min(18, h / 3));
  g.fillStyle = o.active ? '#2f8fff' : hot ? '#46506a' : '#323847';
  g.fill();
  if (hot) { g.strokeStyle = '#9fd0ff'; g.lineWidth = 4; g.stroke(); }
  txt(g, label, x + w / 2, y + h / 2 + (o.size || 38) * 0.35, o.size || 38, o.color || '#f1f3f7', false, 'center');
}

function activeWin() {
  const w = app.wins.find((x) => x.id === app.activeSheetWinId);
  return w && w.kind === 'drawings' && w.mode === 'sheet' ? w : null;
}

function describe(w) {
  if (!w) return 'nothing selected';
  if (w.kind === 'drawings') return w.mode === 'sheet' ? `Drawings ${SHEETS[w.sheetIdx].number}` : 'Drawings (list)';
  return KIND_LABEL[w.kind];
}

function drawTitle(w, g, title) {
  const sel = w === app.selected;
  g.fillStyle = sel ? '#1d4f86' : '#262b36';
  g.fillRect(0, 0, w.cw, TB);
  txt(g, title, 30, 72, 52, '#fff', true);
  w.regions.push({ x: 0, y: 0, w: w.cw, h: TB, grab: true, key: 'title' });
  let x = w.cw - 20;
  const items = [
    ['x', 90, () => closeWin(w), false],
    ['Follow', 190, () => toggleFollow(w), w.follow],
    ['+', 90, () => resizeWin(w, 1.12), false],
    ['-', 90, () => resizeWin(w, 1 / 1.12), false],
    ['Face', 140, () => faceMe(w), false],
  ];
  for (const [label, bw, fn, act] of items) {
    x -= bw;
    btn(w, g, x, 12, bw, TB - 24, label, fn, { active: act, size: 40 });
    x -= 12;
  }
}

function drawWin(w) {
  const g = w.canvas.getContext('2d');
  w.regions = [];
  g.clearRect(0, 0, w.cw, w.ch);
  if (w.kind === 'nav') return drawNav(w, g);
  if (w.kind === 'puck') return drawPuck(w, g);

  g.fillStyle = '#1a1d24';
  g.fillRect(0, 0, w.cw, w.ch);
  if (w.kind === 'drawings') return w.mode === 'sheet' ? drawSheet(w, g) : drawSheetList(w, g);
  if (w.kind === 'takeoffs') return drawTakeoffs(w, g);
  return drawSimpleList(w, g, w.kind === 'documents' ? DOCS : FLAGS);
}

function drawSheetList(w, g) {
  drawTitle(w, g, 'Drawings');
  g.fillStyle = '#10131a';
  rrect(g, 30, TB + 24, w.cw - 60, 90, 16);
  g.fill();
  txt(g, 'Search sheets...   (search and filters are not built yet)', 56, TB + 84, 40, '#7d8596');
  const colW = (w.cw - 90) / 2;
  SHEETS.forEach((s, i) => {
    const x = 30 + (i % 2) * (colW + 30);
    const y = TB + 150 + Math.floor(i / 2) * 170;
    btn(w, g, x, y, colW, 150, '', () => {
      w.mode = 'sheet';
      w.sheetIdx = i;
      markAll();
    });
    txt(g, s.number, x + 40, y + 95, 66, '#fff', true);
    txt(g, s.title, x + 300, y + 92, 44, '#c9ced8');
  });
}

function drawSheet(w, g) {
  const s = SHEETS[w.sheetIdx];
  drawTitle(w, g, `${s.number}  ${s.title}`);
  g.fillStyle = '#20242d';
  g.fillRect(0, TB, w.cw, STRIP);
  btn(w, g, 24, TB + 12, 380, STRIP - 24, 'Back to list', () => { w.mode = 'list'; markAll(); });
  btn(w, g, 424, TB + 12, 220, STRIP - 24, 'Prev', () => stepSheet(w, -1));
  btn(w, g, 664, TB + 12, 220, STRIP - 24, 'Next', () => stepSheet(w, 1));
  btn(w, g, 904, TB + 12, 260, STRIP - 24, 'History', () => setStatus('Revision history is not built yet.'));
  txt(g, `${w.sheetIdx + 1} of ${SHEETS.length}`, 1200, TB + 66, 40, '#c9ced8');
  if (w.id === app.activeSheetWinId) txt(g, 'ACTIVE: take-offs follow this sheet', 1440, TB + 66, 40, '#f0a030', true);
  g.drawImage(sheetCanvas(w.sheetIdx), 0, TB + STRIP, w.cw, 2048);
}

function drawTakeoffs(w, g) {
  drawTitle(w, g, 'Take-offs');
  const a = activeWin();
  if (!a) {
    txt(g, 'Look at a drawing and its', 40, TB + 140, 52, '#9aa3b5');
    txt(g, 'take-offs show up here.', 40, TB + 210, 52, '#9aa3b5');
    return;
  }
  const idx = a.sheetIdx;
  const s = SHEETS[idx];
  g.fillStyle = '#3a2e12';
  g.fillRect(0, TB, w.cw, 110);
  txt(g, `Showing ${s.number}`, 30, TB + 52, 46, '#f0a030', true);
  txt(g, s.title, 30, TB + 96, 34, '#d9c9a0');
  (TAKEOFFS[s.number] || []).forEach((it, i) => {
    const y = TB + 140 + i * 150;
    const sel = w.selectedRow === i;
    btn(w, g, 24, y, w.cw - 48, 130, '', () => { w.selectedRow = sel ? -1 : i; w.dirty = true; });
    if (sel) { g.strokeStyle = '#2f8fff'; g.lineWidth = 6; rrect(g, 24, y, w.cw - 48, 130, 18); g.stroke(); }
    g.fillStyle = it.color;
    g.fillRect(50, y + 30, 28, 70);
    txt(g, it.name, 100, y + 58, 40, '#fff');
    txt(g, it.qty, 100, y + 108, 44, '#9fd0ff', true);
  });
}

function drawSimpleList(w, g, items) {
  drawTitle(w, g, KIND_LABEL[w.kind]);
  items.forEach((it, i) => {
    const y = TB + 30 + i * 150;
    const sel = w.selectedRow === i;
    btn(w, g, 24, y, w.cw - 48, 130, '', () => { w.selectedRow = sel ? -1 : i; w.dirty = true; });
    if (sel) { g.strokeStyle = '#2f8fff'; g.lineWidth = 6; rrect(g, 24, y, w.cw - 48, 130, 18); g.stroke(); }
    txt(g, it.name, 50, y + 58, 38, '#fff');
    txt(g, it.note, 50, y + 108, 34, '#9fd0ff');
  });
}

function drawNav(w, g) {
  g.fillStyle = '#12151b';
  g.fillRect(0, 0, w.cw, w.ch);
  const sel = app.selected;
  const spec = [
    ['New', () => newWin('drawings')],
    ['Drawings', () => setSelKind('drawings'), sel && sel.kind === 'drawings'],
    ['Take-offs', () => setSelKind('takeoffs'), sel && sel.kind === 'takeoffs'],
    ['Documents', () => setSelKind('documents'), sel && sel.kind === 'documents'],
    ['Flags', () => setSelKind('flags'), sel && sel.kind === 'flags'],
    ['Follow me', () => sel && toggleFollow(sel), sel && sel.follow],
    ['Close', () => sel && closeWin(sel)],
    ['Desk', () => preset('desk')],
    ['Wall', () => preset('wall')],
    ['Save', saveLayout],
    ['Hide', () => setNavHidden(true)],
  ];
  const bw = (w.cw - 24) / spec.length;
  spec.forEach(([label, fn, act], i) => {
    btn(w, g, 12 + i * bw + 6, 14, bw - 12, 120, label, fn, { active: !!act, size: 40 });
  });
  txt(g, `Driving: ${describe(sel)}   |   ${app.status}`, 24, 190, 40, '#9fd0ff');
}

function drawPuck(w, g) {
  const hot = w.hoverKey === 'puck';
  w.regions.push({ x: 0, y: 0, w: w.cw, h: w.ch, key: 'puck', fn: () => setNavHidden(false) });
  g.fillStyle = hot ? '#46506a' : '#2a303d';
  g.beginPath();
  g.arc(128, 128, 120, 0, Math.PI * 2);
  g.fill();
  txt(g, '=', 128, 170, 130, '#fff', true, 'center');
}

function markAll() { app.wins.forEach((x) => { x.dirty = true; }); }

// ---------- actions ----------
function select(w) {
  if (!w || w.kind === 'nav' || w.kind === 'puck') return;
  if (app.selected === w) return;
  const old = app.selected;
  app.selected = w;
  if (old) old.dirty = true;
  w.dirty = true;
  app.nav.dirty = true;
}

function newWin(kind) {
  const f = headFrame();
  const n = app.wins.filter((x) => x.kind !== 'nav' && x.kind !== 'puck').length;
  const w = addWin(kind);
  placeAround(w, f, ((n % 5) - 2) * 18, 1.4, f.pos.y);
  select(w);
  setStatus(`Opened a new ${KIND_LABEL[kind]} window.`);
  return w;
}

function setSelKind(kind) {
  if (!app.selected) { setStatus('Select a window first (click it).'); return; }
  app.selected.setKind(kind);
  app.selected.follow = false;
  markAll();
  setStatus(`Window is now ${KIND_LABEL[kind]}.`);
}

function closeWin(w) {
  app.wins = app.wins.filter((x) => x !== w);
  if (app.selected === w) app.selected = null;
  if (app.grab && app.grab.win === w) app.grab = null;
  if (app.cursor.win === w) app.cursor.win = null;
  w.dispose();
  markAll();
}

function toggleFollow(w) {
  if (w.follow) w.follow = false;
  else enableFollow(w);
  w.dirty = true;
  setStatus(w.follow ? 'Window will follow you.' : 'Window stays where it is.');
}

function resizeWin(w, k) {
  w.width = THREE.MathUtils.clamp(w.width * k, 0.25, 5);
  w.applySize();
}

function faceMe(w) {
  w.group.lookAt(camera.getWorldPosition(tmpV));
  if (w.follow) enableFollow(w);
}

function stepSheet(w, d) {
  w.sheetIdx = (w.sheetIdx + d + SHEETS.length) % SHEETS.length;
  markAll();
}

function setNavHidden(h) {
  app.navHidden = h;
  app.nav.group.visible = !h;
  app.puck.group.visible = h;
  setStatus(h ? 'Nav bar hidden. Click the = button (or press H) to bring it back.' : 'Nav bar shown.');
}

// ---------- presets and saved layouts ----------
function clearWins() {
  for (const w of app.wins.slice()) if (w !== app.nav && w !== app.puck) { app.wins.splice(app.wins.indexOf(w), 1); w.dispose(); }
  app.selected = null;
  app.cursor.win = null;
  app.grab = null;
}

function pickFirstActive() {
  const w = app.wins.find((x) => x.kind === 'drawings' && x.mode === 'sheet');
  app.activeSheetWinId = w ? w.id : null;
}

function preset(name) {
  clearWins();
  const f = headFrame();
  const h = f.pos.y;
  if (name === 'wall') {
    [-45, -15, 15, 45].forEach((yaw, i) => placeAround(addWin('drawings', { sheet: i, width: 2.2 }), f, yaw, 2.3, h + 0.15));
    placeAround(addWin('takeoffs'), f, 80, 1.6, h);
    placeAround(addWin('takeoffs'), f, -80, 1.6, h);
    placeAround(addWin('flags'), f, 180, 1.8, h);
  } else {
    placeAround(addWin('drawings', { sheet: 0 }), f, 24, 1.6, h);
    placeAround(addWin('drawings', { sheet: 1 }), f, -24, 1.6, h);
    placeAround(addWin('takeoffs'), f, -62, 1.4, h);
    placeAround(addWin('documents'), f, 62, 1.4, h);
  }
  pickFirstActive();
  markAll();
  setStatus(`Loaded the ${name} layout around you.`);
}

function saveLayout() {
  const data = app.wins
    .filter((w) => w !== app.nav && w !== app.puck)
    .map((w) => ({
      kind: w.kind, mode: w.mode, sheetIdx: w.sheetIdx, width: w.width, follow: w.follow,
      pos: w.group.position.toArray(), quat: w.group.quaternion.toArray(),
      off: w.followOffset.toArray(), fq: w.followQuat.toArray(),
    }));
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(data));
    setStatus(`Saved ${data.length} windows.`);
  } catch (e) {
    setStatus('Could not save (storage blocked).');
  }
}

function loadLayout() {
  let data;
  try { data = JSON.parse(localStorage.getItem(LAYOUT_KEY)); } catch (e) { data = null; }
  if (!Array.isArray(data) || !data.length) return false;
  for (const d of data) {
    if (!DIMS[d.kind] || d.kind === 'nav' || d.kind === 'puck') continue;
    const w = addWin(d.kind, { width: d.width });
    w.mode = d.mode;
    w.sheetIdx = d.sheetIdx || 0;
    w.follow = !!d.follow;
    w.group.position.fromArray(d.pos);
    w.group.quaternion.fromArray(d.quat);
    w.followOffset.fromArray(d.off);
    w.followQuat.fromArray(d.fq);
  }
  pickFirstActive();
  return true;
}

// ---------- picking, cursor, grabbing ----------
function pick(origin, dir) {
  raycaster.set(origin, dir);
  raycaster.far = 30;
  const meshes = app.wins.filter((w) => w.group.visible).map((w) => w.mesh);
  const hit = raycaster.intersectObjects(meshes, false)[0];
  if (!hit || !hit.uv) return null;
  return { win: hit.object.userData.win, u: hit.uv.x, v: hit.uv.y, dist: hit.distance };
}

function ctrlRay(c) {
  const o = c.getWorldPosition(new THREE.Vector3());
  const d = new THREE.Vector3(0, 0, -1).applyQuaternion(c.getWorldQuaternion(new THREE.Quaternion()));
  return { o, d };
}

function mouseRay() {
  raycaster.setFromCamera(new THREE.Vector2(app.mouse.x, app.mouse.y), camera);
  return { o: raycaster.ray.origin.clone(), d: raycaster.ray.direction.clone() };
}

function regionAt(w, u, v) {
  const x = u * w.cw;
  const y = (1 - v) * w.ch;
  for (let i = w.regions.length - 1; i >= 0; i--) {
    const r = w.regions[i];
    if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) return r;
  }
  return null;
}

function setHover(w, key) {
  if (!w) return;
  if (w.hoverKey !== key) { w.hoverKey = key; w.dirty = true; }
}

function updateCursor() {
  const c = app.cursor;
  const xr = renderer.xr.isPresenting;
  let hit = null;
  if (xr && c.src === 'ctrl' && app.lastCtrl) {
    const r = ctrlRay(app.lastCtrl);
    hit = pick(r.o, r.d);
    c.win = hit ? hit.win : null;
    if (hit) { c.u = hit.u; c.v = hit.v; }
  } else if (!isGaze() && app.mouse.have) {
    const r = mouseRay();
    hit = pick(r.o, r.d);
    c.win = hit ? hit.win : null;
    if (hit) { c.u = hit.u; c.v = hit.v; }
  }
  // Hover highlight on whatever region the cursor is over.
  for (const w of app.wins) {
    if (w !== c.win) setHover(w, null);
  }
  if (c.win) {
    const r = regionAt(c.win, c.u, c.v);
    setHover(c.win, r ? r.key : null);
  }
}

function onMouseDelta(dx, dy) {
  const c = app.cursor;
  c.src = 'mouse';
  const g = app.gaze;
  // Gaze warp: if you are looking at a different window than the cursor is on,
  // the first mouse movement throws the cursor over to where you are looking.
  if (g.hit && (!c.win || (g.hit.win !== c.win && g.dwell > 0.15))) {
    c.win = g.hit.win; c.u = g.hit.u; c.v = g.hit.v;
    return;
  }
  if (!c.win) return;
  c.u = THREE.MathUtils.clamp(c.u + (dx * SENS) / c.win.cw, 0, 1);
  c.v = THREE.MathUtils.clamp(c.v - (dy * SENS) / c.win.ch, 0, 1);
}

function click(src, ctrl) {
  const c = app.cursor;
  if (!c.win) return;
  select(c.win);
  const r = regionAt(c.win, c.u, c.v);
  if (!r) return;
  if (r.grab) startGrab(c.win, src === 'ctrl' ? 'ctrl' : isGaze() ? 'gaze' : 'mouse', ctrl);
  else if (r.fn) r.fn();
}

function startGrab(w, src, ctrl) {
  const o = src === 'ctrl' ? ctrlRay(ctrl).o : src === 'mouse' ? mouseRay().o : camera.getWorldPosition(new THREE.Vector3());
  const dist = Math.max(0.5, o.distanceTo(w.group.position));
  // Remember where on the ray the window sits, so it doesn't snap its centre to the ray.
  const d = src === 'ctrl' ? ctrlRay(ctrl).d : src === 'mouse' ? mouseRay().d : camera.getWorldDirection(new THREE.Vector3());
  const offset = w.group.position.clone().sub(o.clone().addScaledVector(d, dist));
  app.grab = { win: w, src, ctrl, dist, offset };
  w.follow = false;
  w.dirty = true;
}

function endGrab() {
  if (!app.grab) return;
  const w = app.grab.win;
  app.grab = null;
  if (w.followWasOn) w.followWasOn = false;
  w.dirty = true;
  markAll();
}

function updateGrab(dt) {
  const gr = app.grab;
  if (!gr) return;
  let o; let d;
  if (gr.src === 'ctrl') ({ o, d } = ctrlRay(gr.ctrl));
  else if (gr.src === 'mouse') ({ o, d } = mouseRay());
  else { o = camera.getWorldPosition(new THREE.Vector3()); d = camera.getWorldDirection(new THREE.Vector3()); }
  const p = o.addScaledVector(d, gr.dist).add(gr.offset);
  gr.win.group.position.lerp(p, 1 - Math.exp(-dt * 20));
  const cam = camera.getWorldPosition(tmpV2);
  gr.win.group.lookAt(cam.x, gr.win.group.position.y, cam.z); // stand upright, face you
}

// ---------- follow-me windows ----------
function updateFollow(dt) {
  const f = headFrame();
  const qYaw = new THREE.Quaternion().setFromAxisAngle(UP, f.yaw);
  const k = 1 - Math.exp(-dt * 4);
  for (const w of app.wins) {
    if (w === app.grab?.win) continue;
    let off; let q;
    if (w === app.nav) { off = tmpV.set(0, -0.42, -0.85); q = tmpQ.setFromAxisAngle(new THREE.Vector3(1, 0, 0), -0.46); }
    else if (w === app.puck) { off = tmpV.set(-0.3, -0.42, -0.7); q = tmpQ.setFromAxisAngle(new THREE.Vector3(1, 0, 0), -0.4); }
    else if (w.follow) { off = tmpV.copy(w.followOffset); q = w.followQuat; }
    else continue;
    const target = off.clone().applyAxisAngle(UP, f.yaw).add(f.pos);
    const tq = qYaw.clone().multiply(q);
    w.group.position.lerp(target, k);
    w.group.quaternion.slerp(tq, k);
  }
}

// ---------- gaze: which drawing am I looking at ----------
function updateGaze(dt) {
  if (app.grab) return; // hold the active drawing while you are moving something
  const o = camera.getWorldPosition(new THREE.Vector3());
  const d = camera.getWorldDirection(new THREE.Vector3());
  const hit = pick(o, d);
  app.gaze.hit = hit;
  const w = hit ? hit.win : null;
  if (w !== app.gaze.win) { app.gaze.win = w; app.gaze.dwell = 0; } else app.gaze.dwell += dt;
  if (w && w.kind === 'drawings' && w.mode === 'sheet' && app.gaze.dwell > 0.3 && w.id !== app.activeSheetWinId) {
    app.activeSheetWinId = w.id;
    markAll();
  }
}

// ---------- cursor visual ----------
const cursorMesh = new THREE.Group();
cursorMesh.add(
  new THREE.Mesh(new THREE.RingGeometry(0.6, 1, 32), new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false, transparent: true })),
  new THREE.Mesh(new THREE.CircleGeometry(0.22, 16), new THREE.MeshBasicMaterial({ color: 0x2f8fff, depthTest: false, transparent: true })),
);
cursorMesh.children.forEach((m) => { m.renderOrder = 999; });
cursorMesh.visible = false;
scene.add(cursorMesh);

function updateCursorMesh() {
  const c = app.cursor;
  if (!c.win || !c.win.group.visible) { cursorMesh.visible = false; return; }
  const p = c.win.mesh.localToWorld(new THREE.Vector3(c.u - 0.5, c.v - 0.5, 0.004));
  cursorMesh.position.copy(p);
  cursorMesh.quaternion.copy(c.win.group.getWorldQuaternion(new THREE.Quaternion()));
  const dist = p.distanceTo(camera.getWorldPosition(tmpV2));
  cursorMesh.scale.setScalar(Math.max(0.008, 0.012 * dist));
  cursorMesh.visible = true;
}

// ---------- input: mouse, keyboard ----------
let lookDrag = false;
let yaw = 0;
let pitch = 0;
const keys = new Set();
function applyLook() { camera.rotation.set(pitch, yaw, 0, 'YXZ'); }

renderer.domElement.addEventListener('contextmenu', (e) => e.preventDefault());
window.addEventListener('pointerdown', (e) => {
  if (e.target !== renderer.domElement) return;
  if (e.button === 2) { lookDrag = true; return; }
  if (e.button === 0) {
    if (!isGaze()) {
      app.mouse.x = (e.clientX / window.innerWidth) * 2 - 1;
      app.mouse.y = -(e.clientY / window.innerHeight) * 2 + 1;
      app.mouse.have = true;
      app.cursor.src = 'mouse';
      updateCursor();
    }
    click('mouse');
  }
});
window.addEventListener('pointerup', (e) => {
  if (e.button === 2) lookDrag = false;
  if (e.button === 0 && app.grab && app.grab.src !== 'ctrl') endGrab();
});
window.addEventListener('pointermove', (e) => {
  if (lookDrag && !renderer.xr.isPresenting) {
    yaw -= e.movementX * 0.003;
    pitch = THREE.MathUtils.clamp(pitch - e.movementY * 0.003, -1.3, 1.3);
    applyLook();
    return;
  }
  app.mouse.x = (e.clientX / window.innerWidth) * 2 - 1;
  app.mouse.y = -(e.clientY / window.innerHeight) * 2 + 1;
  app.mouse.have = true;
  if (isGaze()) onMouseDelta(e.movementX, e.movementY);
  else app.cursor.src = 'mouse';
});
window.addEventListener('wheel', (e) => {
  const k = e.deltaY > 0 ? 1 : -1;
  if (app.grab) app.grab.dist = THREE.MathUtils.clamp(app.grab.dist * (k > 0 ? 1.06 : 0.94), 0.4, 10);
  else if (app.cursor.win && app.cursor.win !== app.nav && app.cursor.win !== app.puck) resizeWin(app.cursor.win, k > 0 ? 0.95 : 1.05);
}, { passive: true });

window.addEventListener('keydown', (e) => {
  keys.add(e.key);
  if (e.key === 'h' || e.key === 'H') setNavHidden(!app.navHidden);
  else if (e.key === 'm' || e.key === 'M') { app.gazeMode = !app.gazeMode; setStatus(app.gazeMode ? 'Gaze-warp mouse mode ON (look with arrows).' : 'Desktop pointing mode.'); }
  else if (e.key === 'n' || e.key === 'N') newWin('drawings');
  else if (e.key === 'Delete' && app.selected) closeWin(app.selected);
  else if (e.key === 'Escape') { if (app.grab) endGrab(); }
  else if (e.key === 'Tab') {
    e.preventDefault();
    const list = app.wins.filter((w) => w !== app.nav && w !== app.puck);
    if (list.length) select(list[(list.indexOf(app.selected) + 1) % list.length]);
  }
});
window.addEventListener('keyup', (e) => keys.delete(e.key));

// Desktop view only (a headset sets its own field of view): keep about 100
// degrees across so a narrow browser window still shows the room.
function fitView() {
  camera.aspect = window.innerWidth / window.innerHeight;
  const vfov = 2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(100) / 2) / camera.aspect);
  camera.fov = THREE.MathUtils.clamp(THREE.MathUtils.radToDeg(vfov), 60, 100);
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
}
window.addEventListener('resize', fitView);
fitView();

// ---------- input: controllers ----------
for (let i = 0; i < 2; i++) {
  const c = renderer.xr.getController(i);
  const line = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -4)]),
    new THREE.LineBasicMaterial({ color: 0x66aaff }),
  );
  c.add(line);
  scene.add(c);
  c.addEventListener('selectstart', () => {
    app.lastCtrl = c;
    app.cursor.src = 'ctrl';
    updateCursor();
    click('ctrl', c);
  });
  c.addEventListener('selectend', () => { if (app.grab && app.grab.ctrl === c) endGrab(); });
  c.addEventListener('squeezestart', () => {
    app.lastCtrl = c;
    app.cursor.src = 'ctrl';
    updateCursor();
    if (app.cursor.win && app.cursor.win !== app.nav && app.cursor.win !== app.puck) {
      select(app.cursor.win);
      startGrab(app.cursor.win, 'ctrl', c);
    }
  });
  c.addEventListener('squeezeend', () => { if (app.grab && app.grab.ctrl === c) endGrab(); });
}

// While holding a window in the headset: stick up/down = distance, left/right = size.
function readSticks(dt) {
  const session = renderer.xr.getSession();
  if (!session || !app.grab) return;
  for (const src of session.inputSources) {
    const a = src.gamepad && src.gamepad.axes;
    if (!a || a.length < 4) continue;
    if (Math.abs(a[3]) > 0.15) app.grab.dist = THREE.MathUtils.clamp(app.grab.dist + a[3] * dt * 1.2, 0.4, 10);
    if (Math.abs(a[2]) > 0.15) resizeWin(app.grab.win, 1 + a[2] * dt * 0.8);
  }
  // Left controller X/Y button toggles the nav bar (best-effort: button 4 or 5).
}

// ---------- start up ----------
app.nav = addWin('nav');
app.puck = addWin('puck');
app.puck.group.visible = false;
app.loadedFromSave = loadLayout();
if (!app.loadedFromSave) preset('desk');
select(app.wins.find((w) => w !== app.nav && w !== app.puck));
setStatus(app.loadedFromSave ? 'Loaded your saved layout.' : 'Loaded the starter desk layout.');
// Start the nav bar in its place immediately.
{
  const f = headFrame();
  app.nav.group.position.copy(new THREE.Vector3(0, -0.42, -0.85).applyAxisAngle(UP, f.yaw).add(f.pos));
  app.nav.group.quaternion.setFromAxisAngle(UP, f.yaw).multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -0.46));
  app.puck.group.position.copy(app.nav.group.position);
}

// When a headset session starts, re-centre the starter layout around where you sit.
renderer.xr.addEventListener('sessionstart', () => {
  if (!app.loadedFromSave) setTimeout(() => preset('desk'), 700);
});

let last = 0;
renderer.setAnimationLoop((time) => {
  const dt = Math.min((time - last) / 1000, 0.1);
  last = time;
  if (!renderer.xr.isPresenting) {
    const r = 1.4 * dt;
    if (keys.has('ArrowLeft')) yaw += r;
    if (keys.has('ArrowRight')) yaw -= r;
    if (keys.has('ArrowUp')) pitch = Math.min(1.3, pitch + r);
    if (keys.has('ArrowDown')) pitch = Math.max(-1.3, pitch - r);
    applyLook();
  } else readSticks(dt);

  updateFollow(dt);
  updateGrab(dt);
  updateGaze(dt);
  updateCursor();

  for (const w of app.wins) {
    if (w.dirty) { w.dirty = false; drawWin(w); w.tex.needsUpdate = true; }
    const active = w.id === app.activeSheetWinId && w.kind === 'drawings';
    w.frame.material.color.setHex(w === app.selected ? 0x2f8fff : active ? 0xf0a030 : w.kind === 'nav' || w.kind === 'puck' ? 0x3a4050 : 0x2b303b);
  }
  updateCursorMesh();
  renderer.render(scene, camera);
});
