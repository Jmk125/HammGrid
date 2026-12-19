// VR take-off room prototype: windows you can place anywhere, a nav bar that
// follows you and drives the selected window, take-off panes that show the
// drawing you are looking at, and saved layouts. All content is sample data.
import * as THREE from 'three';
import * as TK from './takeoff.js';
import '/vendor/takeoffFormulaCore.js';
import { SHEETS, TAKEOFFS, DOCS, FLAGS, sheetCanvas, dataState, useRealSheets, setImageLoadedHandler, hgImage, hgForget, thumbUrl, previewUrl } from './charts.js';

const TB = 110; // title bar height in canvas px
const STRIP = 100; // sheet control strip height
const BAR_H = 220; // HammGrid-style take-off bar under the drawing
const PRECISION = 0.2; // hold middle with a tool armed: cursor at 20% speed (same as HammGrid)
const SENS = 2.5; // gaze-warp mouse: canvas px per mouse px
const LAYOUT_KEY = 'hammgridvr.layout.v1';
const LAYOUTS_KEY = 'hammgridvr.layouts.v1'; // named layouts (loadouts)
const NAV_KEY = 'hammgridvr.nav.v1';
const MARKS_KEY = 'hammgridvr.marks.v1';
const NAV_DEFAULT = { off: [0, -0.4, -1.25], width: 1.5 }; // where the nav bar sits relative to your head
const NAV_TILT = -0.35;
const PX_PER_FT = 3072 / 288; // sample sheets are 36 in wide at 1/8" = 1'-0" (288 ft across)
const UP = new THREE.Vector3(0, 1, 0);
const X_AXIS = new THREE.Vector3(1, 0, 0);

const DIMS = {
  drawings: { cw: 3072, ch: TB + STRIP + 2048 + BAR_H, w: 1.8 },
  takeoffs: { cw: 1536, ch: 2048, w: 0.9 },
  documents: { cw: 1536, ch: 2048, w: 0.9 },
  flags: { cw: 1536, ch: 2048, w: 0.9 },
  screen: { cw: 3072, ch: TB + 1728, w: 1.8 },
  photo: { cw: 1536, ch: TB + 1300 + 130, w: 1.0 },
  layouts: { cw: 1536, ch: 2048, w: 0.9 },
  nav: { cw: 3072, ch: 220, w: 1.5 },
  puck: { cw: 256, ch: 256, w: 0.09 },
};
const KIND_LABEL = { drawings: 'Drawings', takeoffs: 'Take-offs', documents: 'Documents', flags: 'Flags', screen: 'PC screen', photo: 'Photo', layouts: 'Layouts' };

// ---------- three.js basics ----------
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.xr.enabled = true;
renderer.xr.setReferenceSpaceType('local-floor');
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0a1f33);
const camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.1, 60);
camera.position.set(0, 1.3, 0);
// Environment: the HammGrid login-screen look. A light-blue grid on a blue floor that
// fades into a darker blue, under a dark-blue gradient sky. All drawn, no textures.
const BG = new THREE.Color(0x0a1f33); // horizon blue; the floor fades into this
const grid = new THREE.Group();
{
  const COL = (h) => new THREE.Color(h);
  const skyMat = new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false,
    uniforms: { uHorizon: { value: COL(0x0a1f33) }, uTop: { value: COL(0x040b15) }, uGlow: { value: COL(0x1f4f7d) } },
    vertexShader: 'varying vec3 vDir; void main(){ vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
    fragmentShader: `varying vec3 vDir; uniform vec3 uHorizon; uniform vec3 uTop; uniform vec3 uGlow;
      void main(){
        float h = clamp(vDir.y, 0.0, 1.0);
        vec3 c = mix(uHorizon, uTop, pow(h, 0.55));
        // soft glow low on the horizon toward one side, like the login screen's corner light
        float g = pow(max(dot(normalize(vec3(vDir.x, 0.0, vDir.z)), normalize(vec3(-0.5, 0.0, -1.0))), 0.0), 3.0) * (1.0 - smoothstep(0.0, 0.5, h));
        c = mix(c, uGlow, g * 0.35);
        gl_FragColor = vec4(c, 1.0);
        #include <colorspace_fragment>
      }`,
  });
  const sky = new THREE.Mesh(new THREE.SphereGeometry(45, 32, 16), skyMat);
  sky.renderOrder = -10;
  sky.frustumCulled = false;
  const floorMat = new THREE.ShaderMaterial({
    uniforms: { uHorizon: { value: COL(0x0a1f33) }, uNear: { value: COL(0x133f68) }, uLine: { value: COL(0x8cc2f0) } },
    vertexShader: 'varying vec2 vXZ; void main(){ vec4 w = modelMatrix * vec4(position,1.0); vXZ = w.xz; gl_Position = projectionMatrix * viewMatrix * w; }',
    fragmentShader: `varying vec2 vXZ; uniform vec3 uHorizon; uniform vec3 uNear; uniform vec3 uLine;
      float lines(vec2 p, float cell){
        vec2 q = p / cell;
        vec2 f = abs(fract(q - 0.5) - 0.5) / max(fwidth(q), vec2(1e-4));
        return 1.0 - min(min(f.x, f.y), 1.0);
      }
      void main(){
        float d = length(vXZ);
        vec3 base = mix(uNear, uHorizon, smoothstep(0.0, 22.0, d)); // lighter blue underfoot, darker away
        float minor = lines(vXZ, 0.5) * 0.18;
        float major = lines(vXZ, 2.5) * 0.45;
        float a = max(minor, major) * (1.0 - smoothstep(6.0, 32.0, d));
        vec3 c = mix(base, uLine, a);
        c = mix(c, uHorizon, smoothstep(26.0, 44.0, d)); // melt into the horizon
        gl_FragColor = vec4(c, 1.0);
        #include <colorspace_fragment>
      }`,
  });
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(120, 120), floorMat);
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -0.002;
  grid.add(sky, floor);
}
scene.add(grid);

// ---------- state ----------
const app = {
  wins: [],
  nav: null,
  puck: null,
  selected: null, // the window the nav bar drives
  activeSheetWinId: null, // the drawing window you are looking at
  navHidden: false,
  gazeMode: new URLSearchParams(location.search).has('gaze'),
  passthrough: false,
  textFocus: null, // { win } the window whose search box is taking typing
  relayOpen: false,
  pcc: 0, // pc-control.js helpers connected
  pads: 0, // PC companion pages connected to the relay
  navOff: new THREE.Vector3(),
  tk: { assemblies: [], assembly: null, omit: null, extra: new Set(), folders: [], items: [], byId: new Map(), armedId: null, mode: 'points', draft: [], draftWin: null, arc: null, undo: [], redo: [], lastClick: 0, axisLock: false, snap: false, snapHit: null, spaced: false, spacedCont: false, spacedEnds: false, hidden: new Set(), pinned: new Map(), sel: null, selItemId: null, boxTool: null, boxStart: null, flags: [], flagSel: null, mkMulti: new Set(), mk: { tool: null, color: '#e11d48', text: '' }, mkSel: null, subInto: null, contInto: null, contSeed: 0, confirm: null },
  mods: { shift: false, ctrl: false, alt: false },
  pan: null, // { win, ax, ay, src } a drawing being dragged
  cursor: { win: null, u: 0.5, v: 0.5, src: 'mouse' },
  grab: null,
  lastCtrl: null,
  mouse: { x: 0, y: 0, have: false },
  precision: false,
  lens: false, // hold M: magnifier lens on the drawing
  gaze: { win: null, dwell: 0, hit: null },
  loadedFromSave: false,
  barNav: null,
  minStack: [],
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
    this.search = '';
    this.tmode = 'list'; // take-off window: 'list' | 'new'
    this.scroll = 0;
    this.newName = '';
    this.newType = 'area';
    this.editId = null;
    this.newColor = '#e53935';
    this.newShape = 'square';
    this.newFormula = '';
    this.newLabel = '';
    this.advanced = false;
    this.extraProps = [];
    this.templates = null;
    this.spacing = '';
    this.floating = false;
    this.label = '';
    this.box = null;
    this.gotoBox = null;
    this.ftab = 'sheet';
    this.fid = null;
    this.fdesc = '';
    this.fcomment = '';
    this.ftags = '';
    this.fconfirm = false;
    for (let i = 0; i < 4; i++) { this[`pn${i}`] = ''; this[`pv${i}`] = ''; }
    this.scaleMenu = false;
    this.view = null;
    this.viewKey = null;
    this.ctrlMode = null;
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
    this.tmode = 'list';
    this.scaleMenu = false;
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
    layoutPane(this);
  }

  dispose() {
    scene.remove(this.group);
    this.tex.dispose();
    this.mesh.geometry.dispose();
    this.frame.geometry.dispose();
    if (this.vid) { this.vid.geometry.dispose(); this.vid.material.dispose(); }
    if (this.pane) { this.pane.geometry.dispose(); this.pane.material.dispose(); this.over.geometry.dispose(); this.over.material.dispose(); this.overTex.dispose(); }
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
  if (w.kind === 'drawings') return w.mode === 'sheet' ? `Drawings ${winSheet(w).number}` : 'Drawings (list)';
  return KIND_LABEL[w.kind];
}

function drawTitle(w, g, title) {
  const sel = w === app.selected;
  g.fillStyle = sel ? '#1d4f86' : '#262b36';
  g.fillRect(0, 0, w.cw, TB);
  w.regions.push({ x: 0, y: 0, w: w.cw, h: TB, grab: true, key: 'title' });
  // Drag handle: the whole title bar moves the window; this chip just makes that obvious.
  g.fillStyle = w.hoverKey === 'title' ? '#4d6794' : '#3b4a66';
  rrect(g, 18, 14, 190, TB - 28, 14);
  g.fill();
  g.fillStyle = '#aebbd6';
  for (let i = 0; i < 3; i++) { rrect(g, 36, 34 + i * 18, 40, 7, 3); g.fill(); }
  txt(g, 'MOVE', 92, 72, 34, '#dbe5f7', true);
  txt(g, title, 236, 72, 52, '#fff', true);
  let x = w.cw - 20;
  const items = [
    ['x', 90, () => closeWin(w), false],
    ['Min', 130, () => minimizeWin(w), false],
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
  drawWinInner(w);
  const bn = app.barNav;
  if (bn && bn.win === w) { // the key-picked button gets a bright outline
    const r = w.regions.find((x) => x.key === bn.key);
    if (r) { const g = w.canvas.getContext('2d'); g.strokeStyle = '#ffd166'; g.lineWidth = 10; rrect(g, r.x - 5, r.y - 5, r.w + 10, r.h + 10, 22); g.stroke(); }
  }
}

function drawWinInner(w) {
  const g = w.canvas.getContext('2d');
  w.regions = [];
  g.clearRect(0, 0, w.cw, w.ch);
  if (w.kind === 'nav') return drawNav(w, g);
  if (w.kind === 'puck') return drawPuck(w, g);

  g.fillStyle = '#1a1d24';
  g.fillRect(0, 0, w.cw, w.ch);
  if (w.kind === 'drawings') return w.mode === 'sheet' ? drawSheet(w, g) : drawSheetList(w, g);
  if (w.kind === 'screen') return drawScreen(w, g);
  if (w.kind === 'layouts') return drawLayouts(w, g);
  if (w.kind === 'photo') return drawPhoto(w, g);
  if (w.kind === 'takeoffs') return drawTakeoffs(w, g);
  if (w.kind === 'flags' && dataState.mode === 'real') return drawFlags(w, g);
  if (w.kind === 'documents' && dataState.mode === 'real') return drawDocsWin(w, g);
  return drawSimpleList(w, g, w.kind === 'documents' ? DOCS : FLAGS);
}

function drawSheetList(w, g) {
  drawTitle(w, g, dataState.mode === 'real' ? `Drawings - ${dataState.project.name}` : 'Drawings (sample data)');
  const focused = app.textFocus && app.textFocus.win === w && app.textFocus.field === 'search';
  w.regions.push({ x: 30, y: TB + 24, w: w.cw - 60, h: 90, key: 'search', fn: () => focusField(w, 'search') });
  g.fillStyle = '#10131a';
  rrect(g, 30, TB + 24, w.cw - 60, 90, 16);
  g.fill();
  if (focused) { g.strokeStyle = '#2f8fff'; g.lineWidth = 5; g.stroke(); }
  if (w.search || focused) txt(g, `${w.search}${focused ? '|' : ''}`, 56, TB + 84, 44, '#f1f3f7');
  else txt(g, 'Search sheets...  (click here, then type on the PC keyboard)', 56, TB + 84, 40, '#7d8596');
  const q = w.search.trim().toLowerCase();
  const shown = SHEETS.map((s, i) => [s, i]).filter(([s]) => !q || `${s.number} ${s.title}`.toLowerCase().includes(q));
  if (!shown.length) txt(g, 'No sheets match.', 56, TB + 220, 44, '#9aa3b5');
  const colW = (w.cw - 90) / 2;
  shown.forEach(([s, i], n) => {
    const x = 30 + (n % 2) * (colW + 30);
    const y = TB + 150 + Math.floor(n / 2) * 170;
    btn(w, g, x, y, colW, 150, '', () => {
      w.mode = 'sheet';
      w.sheetIdx = i;
      markAll();
    });
    let tx = x + 40;
    if (s.versionId) {
      const th = hgImage(thumbUrl(s));
      g.fillStyle = '#fff';
      g.fillRect(x + 14, y + 10, 200, 130);
      if (th) {
        const k = Math.min(200 / th.naturalWidth, 130 / th.naturalHeight);
        g.drawImage(th, x + 14 + (200 - th.naturalWidth * k) / 2, y + 10 + (130 - th.naturalHeight * k) / 2, th.naturalWidth * k, th.naturalHeight * k);
      }
      tx = x + 240;
    }
    txt(g, s.number, tx, y + 70, 60, '#fff', true);
    txt(g, s.title.slice(0, 34), tx, y + 122, 38, '#c9ced8');
  });
}

function drawSheet(w, g) {
  const s = winSheet(w);
  const d = getSD(s);
  drawTitle(w, g, w.floating ? w.label : `${s.number}  ${s.title}`);
  g.fillStyle = '#20242d';
  g.fillRect(0, TB, w.cw, STRIP);
  if (w.floating) btn(w, g, 24, TB + 12, 300, STRIP - 24, 'Reset view', () => { w.gotoBox = w.box; w.dirty = true; markOverlays(); });
  else {
    if (s.doc) {
      btn(w, g, 24, TB + 12, 300, STRIP - 24, (w.linkBack || []).length ? 'Return' : 'Close document', () => ((w.linkBack || []).length ? linkReturn(w) : closeDocView(w)));
      btn(w, g, 340, TB + 12, 170, STRIP - 24, 'Prev pg', () => docPage(w, -1));
      btn(w, g, 526, TB + 12, 170, STRIP - 24, 'Next pg', () => docPage(w, 1));
    } else {
      btn(w, g, 24, TB + 12, 300, STRIP - 24, 'Back to list', () => { w.mode = 'list'; w.scaleMenu = false; markAll(); });
      btn(w, g, 340, TB + 12, 170, STRIP - 24, 'Prev', () => stepSheet(w, -1));
      btn(w, g, 526, TB + 12, 170, STRIP - 24, 'Next', () => stepSheet(w, 1));
    }
  }
  const scaleTxt = d.state !== 'ready' ? 'Loading...' : d.feetPerInch ? TK.scaleLabel(d.feetPerInch) : 'Set scale';
  if (s.doc) {
    if ((s.versions || []).length > 1) btn(w, g, 714, TB + 12, 360, STRIP - 24, `Revision: ${(s.versions.find((v) => v.id === s.docVersionId) || {}).revision_name || 'next'}`.slice(0, 26), () => docRevision(w), { size: 30 });
    txt(g, `page ${s.page}${s.pages ? ' of ' + s.pages : ''}`, 1100, TB + 64, 34, '#c9ced8');
  } else {
    btn(w, g, 714, TB + 12, 360, STRIP - 24, scaleTxt, () => { w.scaleMenu = !w.scaleMenu; w.dirty = true; }, { size: 34, active: d.state === 'ready' && !d.feetPerInch });
    if (!w.floating) txt(g, `${w.sheetIdx + 1} of ${SHEETS.length}`, 1100, TB + 64, 34, '#c9ced8');
  }
  if (w.id === app.activeSheetWinId) txt(g, 'ACTIVE', 1250, TB + 64, 34, '#f0a030', true);
  if ((w.linkBack || []).length && !s.doc) { const b = w.linkBack[w.linkBack.length - 1]; btn(w, g, 1420, TB + 12, 520, STRIP - 24, `Return to ${(b.doc || SHEETS[b.idx]).number}`, () => linkReturn(w), { size: 34, active: true }); }
  // Which thing the mouse is steering right now: the drawing, or the window.
  const m = w.ctrlMode;
  g.fillStyle = m === 'pane' ? '#1f6b2e' : m === 'window' ? '#1d4f86' : '#2a2f3a';
  rrect(g, 2720, TB + 12, 328, STRIP - 24, 14);
  g.fill();
  txt(g, m === 'pane' ? 'MOUSE: DRAWING' : m === 'window' ? 'MOUSE: WINDOW' : 'MOUSE: -', 2884, TB + 62, 32, '#fff', true, 'center');
  if (w.scaleMenu) drawScaleMenu(w, g, d);
  else w.regions.push({ x: 0, y: PANE_Y, w: w.cw, h: PANE_H, key: 'pane', pane: true });
  drawBar(w, g, d);
}

// A text box: click it, then type on the PC keyboard.
function field(w, g, key, x, y, fw, fh, ph, size = 38) {
  const focused = app.textFocus && app.textFocus.win === w && app.textFocus.field === key;
  w.regions.push({ x, y, w: fw, h: fh, key, field: true, fn: () => focusField(w, key) });
  g.fillStyle = '#10131a';
  rrect(g, x, y, fw, fh, 14);
  g.fill();
  if (focused) { g.strokeStyle = '#2f8fff'; g.lineWidth = 5; g.stroke(); }
  const v = w[key] || '';
  if (v || focused) txt(g, `${v}${focused ? '|' : ''}`.slice(-34), x + 18, y + fh / 2 + size * 0.35, size, '#f1f3f7');
  else txt(g, ph, x + 18, y + fh / 2 + size * 0.33, size - 4, '#7d8596');
}

// A toggle with a dot, like HammGrid's chip toggles.
function chip(w, g, x, y, bw, h, label, on, fn) {
  btn(w, g, x, y, bw, h, label, fn, { size: 32, active: on });
  g.beginPath();
  g.arc(x + 30, y + h / 2, 10, 0, Math.PI * 2);
  g.fillStyle = on ? '#fff' : '#6b7488';
  g.fill();
}

function selInst(d) {
  const sel = app.tk.sel;
  return sel && sel.d === d ? d.instances.find((i) => i.id === sel.id) || null : null;
}

// HammGrid's bottom action bar: what you are tracing and how, plus Lock axes and Snap to points.
function drawBar(w, g, d) {
  const tk = app.tk;
  const y0 = BAR_Y;
  g.fillStyle = '#171a21';
  g.fillRect(0, y0, w.cw, BAR_H);
  g.fillStyle = '#2f3644';
  g.fillRect(0, y0, w.cw, 4);
  if (dataState.mode !== 'real') { txt(g, 'Link HammGrid to take off (see the README).', 40, y0 + 120, 40, '#9aa3b5'); return; }
  if (d.sheet.doc) {
    txt(g, 'Document: markups and flags only (take-offs are for drawings).', 40, y0 + 120, 36, '#9aa3b5');
    chip(w, g, w.cw - 24 - 190, y0 + 118, 190, 84, 'Flag', tk.boxTool === 'flag', () => setBoxTool('flag'));
    return;
  }
  const armed = tk.armedId ? tk.byId.get(tk.armedId) : null;
  const si = selInst(d);
  const cur = armed || (si && tk.byId.get(si.item_id)) || (tk.selItemId ? tk.byId.get(tk.selItemId) : null);
  const h = 84;
  const r1 = y0 + 14;
  const r2 = y0 + 118;
  let x = 24;
  const put = (row, label, bw, fn, o) => { btn(w, g, x, row, bw, h, label, fn, { size: 34, ...o }); x += bw + 12; };

  if (tk.confirm) {
    txt(g, tk.confirm.text, x, r1 + 56, 38, '#ffcc80', true);
    x = w.cw - 560;
    put(r1, 'Yes', 250, () => { const f = tk.confirm.fn; tk.confirm = null; w.dirty = true; f(); }, { active: true });
    put(r1, 'Cancel', 250, () => { tk.confirm = null; markAll(); });
  } else if (cur) {
    g.fillStyle = cur.color;
    g.fillRect(x, r1 + 12, 26, h - 24);
    x += 42;
    const here = d.instances.filter((i) => i.item_id === cur.id).reduce((a, i) => a + i.quantity, 0);
    txt(g, cur.name.slice(0, 20), x, r1 + 38, 36, '#fff', true);
    txt(g, `${fmtItemQty(cur, here)} on this sheet${si ? '  -  shape selected' : ''}`.slice(0, 44), x, r1 + 74, 27, '#9fd0ff');
    x += 640;
    if (armed) put(r1, 'Stop', 140, stopTakeoff, { active: true }); else put(r1, 'Start', 140, () => armItem(cur.id));
    if (si && si.item_type !== 'count') put(r1, 'Continue', 190, startContinue);
    if (si && si.item_type === 'area') put(r1, 'Subtract', 190, startSubtract);
    if (si) put(r1, app.tk.extra.size ? `Delete ${1 + app.tk.extra.size} shapes` : 'Delete shape', 250, deleteSel);
    put(r1, tk.hidden.has(cur.id) ? 'Unhide' : 'Hide', 150, () => toggleHide(cur.id));
    put(r1, 'Edit', 130, () => editItem(cur));
    put(r1, 'Remove', 170, () => askRemove(cur, d));
    put(r1, 'Delete', 170, () => askDelete(cur));
  } else {
    if (tk.assembly) {
      txt(g, `ASSEMBLY: ${tk.assembly.name.slice(0, 24)}  -  click two opposite corners of the box`, x, r1 + 56, 34, '#ffb74d', true);
      put(r1, 'Stop', 140, stopAssembly, { active: true });
    } else txt(g, 'Press play on a take-off in the Take-offs window, or click a shape on the drawing to select it.', x, r1 + 56, 34, '#9aa3b5');
  }

  x = 24;
  if (armed) {
    if (tk.subInto) { txt(g, 'SUBTRACTING from the selected area', x, r2 + 56, 32, '#ffb74d', true); x += 560; }
    else if (tk.contInto) { txt(g, 'CONTINUING the selected shape', x, r2 + 56, 32, '#ffb74d', true); x += 520; }
    if (armed.type === 'area') {
      put(r2, 'Point-to-point (P)', 370, () => { tk.mode = 'points'; tk.draft = []; markAll(); markOverlays(); }, { active: tk.mode === 'points' });
      put(r2, 'Box (B)', 200, () => { tk.mode = 'box'; tk.draft = []; tk.arc = null; markAll(); markOverlays(); }, { active: tk.mode === 'box' });
      put(r2, tk.omit ? 'Omit: on' : 'Omit', tk.omit ? 200 : 140, openOmit, { active: !!tk.omit });
    }
    if (armed.type === 'count') {
      chip(w, g, x, r2, 270, h, 'Spaced line', tk.spaced, () => { tk.spaced = !tk.spaced; tk.draft = []; markAll(); markOverlays(); });
      x += 282;
      if (tk.spaced) {
        txt(g, 'Spacing', x, r2 + 56, 30, '#c9ced8');
        field(w, g, 'spacing', x + 130, r2, 290, h, '12" or 1\'-3"', 34);
        x += 440;
        chip(w, g, x, r2, 250, h, 'Continuous', tk.spacedCont, () => { tk.spacedCont = !tk.spacedCont; markAll(); });
        x += 262;
        chip(w, g, x, r2, 340, h, 'Count both ends', tk.spacedEnds, () => { tk.spacedEnds = !tk.spacedEnds; markAll(); });
        x += 352;
      }
    } else if (!(armed.type === 'area' && tk.mode === 'box')) {
      put(r2, 'Arc', 130, startArc, { active: !!tk.arc });
    }
    put(r2, 'Undo', 140, undoStep);
    put(r2, 'Finish', 160, finishDraft);
  }
  let rx = w.cw - 24;
  rx -= 190;
  chip(w, g, rx, r2, 190, h, 'Flag', tk.boxTool === 'flag', () => setBoxTool('flag'));
  rx -= 12 + 250;
  chip(w, g, rx, r2, 250, h, 'Pop out', tk.boxTool === 'pop', () => setBoxTool('pop'));
  rx -= 24 + 330;
  chip(w, g, rx, r2, 330, h, 'Snap to points', tk.snap, () => { tk.snap = !tk.snap; markAll(); markOverlays(); });
  rx -= 12 + 270;
  chip(w, g, rx, r2, 270, h, 'Lock axes', tk.axisLock, () => { tk.axisLock = !tk.axisLock; markAll(); markOverlays(); });
}

function drawScaleMenu(w, g, d) {
  g.fillStyle = '#1a1d24';
  g.fillRect(0, PANE_Y, w.cw, PANE_H);
  txt(g, `Scale for ${winSheet(w).number}`, 60, PANE_Y + 100, 64, '#fff', true);
  txt(g, 'Quantities use this. It is saved to HammGrid, so the PC sees it too.', 60, PANE_Y + 160, 36, '#9aa3b5');
  const cols = 3;
  const bw = (w.cw - 120 - (cols - 1) * 24) / cols;
  TK.STANDARD_SCALES.forEach((sc, i) => {
    const x = 60 + (i % cols) * (bw + 24);
    const y = PANE_Y + 220 + Math.floor(i / cols) * 170;
    const on = d.feetPerInch && Math.abs(d.feetPerInch - sc.feetPerInch) < 0.0001;
    btn(w, g, x, y, bw, 140, sc.label, () => setSheetScale(d, sc.feetPerInch, w), { size: 46, active: !!on });
  });
  btn(w, g, 60, PANE_Y + PANE_H - 190, 420, 130, 'Cancel', () => { w.scaleMenu = false; w.dirty = true; }, { size: 44 });
}

function toolIcon(g, type, cx, cy, color) {
  g.save();
  g.strokeStyle = color;
  g.fillStyle = color;
  g.lineWidth = 8;
  g.lineCap = 'round';
  g.lineJoin = 'round';
  if (type === 'linear') { g.beginPath(); g.moveTo(cx - 30, cy + 22); g.lineTo(cx + 30, cy - 22); g.stroke(); }
  else if (type === 'perimeter') { g.beginPath(); g.moveTo(cx - 32, cy + 20); g.lineTo(cx - 10, cy - 20); g.lineTo(cx + 14, cy + 6); g.lineTo(cx + 34, cy - 22); g.stroke(); }
  else if (type === 'area') { g.beginPath(); g.moveTo(cx - 30, cy + 22); g.lineTo(cx - 22, cy - 22); g.lineTo(cx + 30, cy - 12); g.lineTo(cx + 24, cy + 24); g.closePath(); g.globalAlpha = 0.35; g.fill(); g.globalAlpha = 1; g.stroke(); }
  else { g.fillRect(cx - 20, cy - 20, 40, 40); }
  g.restore();
}

function iconBtn(w, g, x, y, s, kind, fn, on) {
  btn(w, g, x, y, s, s, '', fn, { active: on });
  const cx = x + s / 2;
  const cy = y + s / 2;
  g.save();
  g.fillStyle = '#fff';
  g.strokeStyle = '#fff';
  g.lineWidth = 6;
  g.lineCap = 'round';
  if (kind === 'play') { g.beginPath(); g.moveTo(cx - 11, cy - 19); g.lineTo(cx + 19, cy); g.lineTo(cx - 11, cy + 19); g.closePath(); g.fill(); }
  else if (kind === 'stop') { g.fillRect(cx - 16, cy - 16, 32, 32); }
  else if (kind === 'eye' || kind === 'eyeoff') {
    g.globalAlpha = kind === 'eyeoff' ? 0.55 : 1;
    g.beginPath(); g.ellipse(cx, cy, 25, 15, 0, 0, Math.PI * 2); g.stroke();
    g.beginPath(); g.arc(cx, cy, 7, 0, Math.PI * 2); g.fill();
    if (kind === 'eyeoff') { g.beginPath(); g.moveTo(cx - 26, cy + 20); g.lineTo(cx + 26, cy - 20); g.stroke(); }
  } else if (kind === 'edit') {
    g.beginPath(); g.moveTo(cx - 18, cy + 18); g.lineTo(cx + 16, cy - 16); g.stroke();
    g.fillRect(cx - 22, cy + 16, 12, 6);
  }
  g.restore();
}

function activeSheetData() {
  const a = activeWin();
  return a ? winSD(a) : null;
}

// Items shown in the pane: those placed on this drawing, plus any pulled in or just made.
function itemsOnSheet(d) {
  const tk = app.tk;
  const ids = new Set();
  if (d) { for (const i of d.instances) ids.add(i.item_id); for (const id of pinSet(d)) ids.add(id); }
  if (tk.armedId) ids.add(tk.armedId);
  if (tk.selItemId) ids.add(tk.selItemId);
  return tk.items.filter((it) => ids.has(it.id));
}

function drawTakeoffs(w, g) {
  drawTitle(w, g, 'Take-offs');
  const tk = app.tk;
  if (dataState.mode !== 'real') {
    txt(g, 'Link HammGrid to take off', 40, TB + 140, 48, '#9aa3b5');
    txt(g, '(see the README, node setup-hammgrid.js)', 40, TB + 210, 38, '#7d8596');
    return;
  }
  if (w.tmode === 'new') return drawItemForm(w, g);
  if (w.tmode === 'folder') return drawFolderForm(w, g);
  if (w.tmode === 'omit') return drawOmit(w, g);
  if (w.tmode === 'assemblies') return drawAssemblies(w, g);
  if (w.tmode === 'asmform') return drawAsmForm(w, g);
  if (w.tmode === 'asmtpls') return drawAsmTemplates(w, g);
  if (w.tmode === 'markups') return drawMarkupsPanel(w, g);
  if (w.tmode === 'templates' || w.tmode === 'existing') return drawPicker(w, g);
  const a = activeWin();
  const s = a ? winSheet(a) : null;
  const d = s ? getSD(s) : null;
  g.fillStyle = '#3a2e12';
  g.fillRect(0, TB, w.cw, 96);
  if (!s) {
    txt(g, 'Look at a drawing to take it off.', 30, TB + 62, 42, '#d9c9a0');
  } else {
    txt(g, `Sheet ${s.number}`, 30, TB + 46, 44, '#f0a030', true);
    txt(g, d.state !== 'ready' ? 'Loading...' : d.feetPerInch ? TK.scaleLabel(d.feetPerInch) : 'No scale set (use Set scale on the drawing)', 30, TB + 84, 30, d.feetPerInch ? '#d9c9a0' : '#ff8a65');
  }
  const armed = tk.armedId ? tk.byId.get(tk.armedId) : null;
  // HammGrid's four tool buttons: each starts a brand-new item.
  const tw = (w.cw - 48 - 3 * 14) / 4;
  ['linear', 'perimeter', 'area', 'count'].forEach((t, i) => {
    const x = 24 + i * (tw + 14);
    const on = !!armed && armed.type === t;
    btn(w, g, x, TB + 112, tw, 110, '', () => openForm(w, t, null), { active: on });
    toolIcon(g, t, x + tw / 2, TB + 154, '#fff');
    txt(g, t[0].toUpperCase() + t.slice(1), x + tw / 2, TB + 206, 28, '#dfe6f5', false, 'center');
  });
  const b3 = (w.cw - 48 - 36) / 4;
  btn(w, g, 24, TB + 236, b3, 80, 'Template...', () => { w.tmode = 'templates'; w.scroll = 0; loadTemplates(w); }, { size: 26 });
  btn(w, g, 36 + b3, TB + 236, b3, 80, 'Existing...', () => { w.tmode = 'existing'; w.scroll = 0; w.dirty = true; }, { size: 26 });
  btn(w, g, 48 + 2 * b3, TB + 236, b3, 80, 'Assemblies', () => { w.tmode = 'assemblies'; w.scroll = 0; w.dirty = true; }, { size: 26, active: !!tk.assembly });
  btn(w, g, 60 + 3 * b3, TB + 236, b3, 80, 'Markups', () => { w.tmode = 'markups'; w.scroll = 0; w.dirty = true; }, { size: 26, active: tk.boxTool === 'markup' });
  field(w, g, 'search', 24, TB + 332, w.cw - 48, 76, 'Search take-offs...', 38);

  const onSheet = itemsOnSheet(d);
  const allHidden = onSheet.length > 0 && onSheet.every((i) => tk.hidden.has(i.id));
  const hw = (w.cw - 62) / 2;
  if (onSheet.length) btn(w, g, 24, TB + 420, hw, 66, allHidden ? 'Unhide all' : 'Hide all', () => { for (const i of onSheet) { if (allHidden) tk.hidden.delete(i.id); else tk.hidden.add(i.id); } markAll(); markOverlays(); }, { size: 32 });
  btn(w, g, 38 + hw, TB + 420, hw, 66, 'New folder', () => openFolderForm(w, null), { size: 32 });

  const q = (w.search || '').trim().toLowerCase();
  const shown = onSheet.filter((it) => !q || it.name.toLowerCase().includes(q) || tk.armedId === it.id);
  if (!w.fold) w.fold = new Set();
  // Flat row list: folder headers (collapsible, nested) then their items, then unfiled items.
  const items = [];
  const folderRows = (pid, depth) => {
    let n = 0;
    for (const f of folderKids(pid)) {
      const mine = shown.filter((it) => it.folder_id === f.id);
      const at = items.length;
      items.push({ folder: f, depth, n: 0 });
      let cnt = mine.length;
      mine.forEach((it) => items.push({ it, depth: depth + 1 }));
      const sub = folderRows(f.id, depth + 1);
      cnt += sub;
      items[at].n = cnt;
      if (!cnt) items.splice(at, 1);
      else { n += cnt; if (w.fold.has(f.id)) items.length = at + 1; }
    }
    return n;
  };
  folderRows(null, 0);
  const known = new Set((tk.folders || []).map((f) => f.id));
  shown.filter((it) => !it.folder_id || !known.has(it.folder_id)).forEach((it) => items.push({ it, depth: 0 }));
  const sheetQty = new Map();
  if (d) for (const inst of d.instances) sheetQty.set(inst.item_id, (sheetQty.get(inst.item_id) || 0) + inst.quantity);
  const y0 = TB + 504;
  const rowH = 118;
  const room = Math.max(1, Math.floor((w.ch - y0 - 130) / rowH));
  w.scroll = Math.max(0, Math.min(w.scroll, Math.max(0, items.length - room)));
  if (!items.length) {
    txt(g, onSheet.length ? 'No take-offs match.' : 'Nothing on this drawing yet.', 40, y0 + 60, 38, '#9aa3b5');
    if (!onSheet.length) txt(g, 'Pick a tool above, or use From Template / From Existing.', 40, y0 + 112, 30, '#7d8596');
  }
  items.slice(w.scroll, w.scroll + room).forEach((row, i) => {
    const y = y0 + i * rowH;
    const ind = row.depth * 36;
    if (row.folder) {
      const f = row.folder;
      const closed = w.fold.has(f.id);
      btn(w, g, 24 + ind, y, w.cw - 48 - ind, rowH - 10, '', () => { if (closed) w.fold.delete(f.id); else w.fold.add(f.id); w.dirty = true; });
      g.fillStyle = '#c9d4ea';
      g.beginPath();
      if (closed) { g.moveTo(52 + ind, y + 30); g.lineTo(52 + ind, y + 70); g.lineTo(78 + ind, y + 50); } else { g.moveTo(46 + ind, y + 36); g.lineTo(84 + ind, y + 36); g.lineTo(65 + ind, y + 62); }
      g.closePath();
      g.fill();
      txt(g, f.name.slice(0, 22), 104 + ind, y + 52, 38, '#fff', true);
      txt(g, `${row.n} item${row.n === 1 ? '' : 's'} on this drawing`, 104 + ind, y + 92, 28, '#9aa3b5');
      iconBtn(w, g, w.cw - 24 - 94, y + 8, 84, 'edit', () => openFolderForm(w, f), false);
      return;
    }
    const it = row.it;
    const isArmed = tk.armedId === it.id;
    const isSel = tk.selItemId === it.id;
    const hid = tk.hidden.has(it.id);
    btn(w, g, 24 + ind, y, w.cw - 48 - ind, rowH - 10, '', () => { tk.selItemId = isSel ? null : it.id; tk.sel = null; app.tk.extra.clear(); markAll(); markOverlays(); });
    if (isArmed || isSel) { g.strokeStyle = isArmed ? '#43a047' : '#2f8fff'; g.lineWidth = 6; rrect(g, 24 + ind, y, w.cw - 48 - ind, rowH - 10, 18); g.stroke(); }
    g.fillStyle = hid ? '#555d6d' : it.color;
    g.fillRect(48 + ind, y + 20, 26, rowH - 50);
    txt(g, it.name.slice(0, 22 - row.depth * 2), 96 + ind, y + 48, 38, hid ? '#8f99ad' : '#fff');
    txt(g, fmtItemQty(it, sheetQty.get(it.id) || 0).slice(0, 34 - row.depth * 3), 96 + ind, y + 90, 30, hid ? '#6c7587' : '#9fd0ff');
    let bx = w.cw - 24 - 94;
    iconBtn(w, g, bx, y + 8, 84, hid ? 'eyeoff' : 'eye', () => toggleHide(it.id), false);
    bx -= 96;
    iconBtn(w, g, bx, y + 8, 84, isArmed ? 'stop' : 'play', () => armItem(it.id), isArmed);
    if (isArmed || isSel) { bx -= 96; iconBtn(w, g, bx, y + 8, 84, 'edit', () => editItem(it), false); }
  });
  const by = w.ch - 112;
  btn(w, g, 24, by, 250, 92, 'Undo', undoLast, { size: 38 });
  btn(w, g, 290, by, 250, 92, 'Redo', redoLast, { size: 38 });
  btn(w, g, w.cw - 344, by, 150, 92, 'Up', () => { w.scroll = Math.max(0, w.scroll - room); w.dirty = true; }, { size: 38 });
  btn(w, g, w.cw - 180, by, 150, 92, 'Down', () => { w.scroll += room; w.dirty = true; }, { size: 38 });
}

// Pick a template, or pull an existing item onto this drawing.
function drawPicker(w, g) {
  const tk = app.tk;
  const isT = w.tmode === 'templates';
  txt(g, isT ? 'From template' : 'From existing item', 40, TB + 80, 52, '#fff', true);
  txt(g, isT ? 'Creates a new item in this project from a firm template.' : 'Items from this project that are not on this drawing yet.', 40, TB + 130, 30, '#9aa3b5');
  const d = activeSheetData();
  let rows;
  if (isT) rows = w.templates || [];
  else {
    const on = new Set(itemsOnSheet(d).map((i) => i.id));
    rows = tk.items.filter((i) => !on.has(i.id));
  }
  const y0 = TB + 170;
  const rowH = 112;
  const room = Math.max(1, Math.floor((w.ch - y0 - 140) / rowH));
  w.scroll = Math.max(0, Math.min(w.scroll, Math.max(0, rows.length - room)));
  if (!rows.length) txt(g, isT ? (w.templates ? 'No templates yet (make them on the PC).' : 'Loading...') : 'Every item is already on this drawing.', 40, y0 + 60, 36, '#9aa3b5');
  rows.slice(w.scroll, w.scroll + room).forEach((r, i) => {
    const y = y0 + i * rowH;
    btn(w, g, 24, y, w.cw - 48, rowH - 10, '', () => (isT ? itemFromTemplate(w, r) : pullExisting(w, r)));
    g.fillStyle = r.color;
    g.fillRect(48, y + 18, 26, rowH - 46);
    txt(g, r.name.slice(0, 26), 96, y + 48, 38, '#fff');
    txt(g, r.type + (r.formula ? '  -  has formula' : ''), 96, y + 88, 28, '#9fd0ff');
  });
  const by = w.ch - 112;
  btn(w, g, 24, by, 300, 92, 'Back', () => { w.tmode = 'list'; w.scroll = 0; w.dirty = true; }, { size: 38 });
  btn(w, g, w.cw - 344, by, 150, 92, 'Up', () => { w.scroll = Math.max(0, w.scroll - room); w.dirty = true; }, { size: 38 });
  btn(w, g, w.cw - 180, by, 150, 92, 'Down', () => { w.scroll += room; w.dirty = true; }, { size: 38 });
}

const PALETTE = ['#e53935', '#d81b60', '#8e24aa', '#3949ab', '#039be5', '#00acc1', '#00897b', '#43a047', '#c0ca33', '#fdd835', '#fb8c00', '#6d4c41'];

// New item / edit item, with HammGrid's advanced options (color, shape, formula, properties).
function drawItemForm(w, g) {
  const editing = !!w.editId;
  const T = TB + 14;
  txt(g, editing ? 'Edit take-off item' : 'New take-off item', 40, T + 56, 52, '#fff', true);
  txt(g, 'Name', 40, T + 108, 30, '#9aa3b5');
  field(w, g, 'newName', 24, T + 120, w.cw - 48, 92, 'Click here, then type on the PC keyboard', 42);
  txt(g, 'Type', 40, T + 262, 30, '#9aa3b5');
  ['linear', 'perimeter', 'area', 'count'].forEach((t, i) => {
    const bw = (w.cw - 48 - 3 * 12) / 4;
    btn(w, g, 24 + i * (bw + 12), T + 274, bw, 84, t[0].toUpperCase() + t.slice(1), () => { if (!editing) { w.newType = t; w.dirty = true; } }, { size: 34, active: w.newType === t });
  });
  txt(g, 'Color', 40, T + 394, 30, '#9aa3b5');
  PALETTE.forEach((c, i) => {
    const bw = (w.cw - 48 - 5 * 10) / 6;
    const x = 24 + (i % 6) * (bw + 10);
    const y = T + 406 + Math.floor(i / 6) * 84;
    btn(w, g, x, y, bw, 74, '', () => { w.newColor = c; w.dirty = true; });
    g.fillStyle = c;
    rrect(g, x + 10, y + 10, bw - 20, 54, 12);
    g.fill();
    if (w.newColor === c) { g.strokeStyle = '#fff'; g.lineWidth = 6; rrect(g, x + 4, y + 4, bw - 8, 66, 14); g.stroke(); }
  });
  let y = T + 590;
  btn(w, g, 24, y, w.cw - 48, 76, `Folder: ${w.newFolder ? folderPathName(w.newFolder).slice(0, 40) : 'none'}  (click to change)`, () => { w.newFolder = cycleFolder(w.newFolder); w.dirty = true; }, { size: 32 });
  y += 96;
  if (w.newType === 'count' && !editing) {
    txt(g, 'Marker shape', 40, y + 30, 30, '#9aa3b5');
    ['square', 'circle', 'triangle', 'diamond'].forEach((sh, i) => {
      const bw = (w.cw - 48 - 3 * 12) / 4;
      btn(w, g, 24 + i * (bw + 12), y + 44, bw, 76, sh[0].toUpperCase() + sh.slice(1), () => { w.newShape = sh; w.dirty = true; }, { size: 32, active: w.newShape === sh });
    });
    y += 140;
  }
  btn(w, g, 24, y + 10, w.cw - 48, 76, w.advanced ? 'Advanced options  (hide)' : 'Advanced options...', () => { w.advanced = !w.advanced; w.dirty = true; }, { size: 34 });
  y += 100;
  if (w.advanced) {
    txt(g, 'Output formula (uses the properties below and "takeoff")', 40, y + 30, 28, '#9aa3b5');
    field(w, g, 'newFormula', 24, y + 42, w.cw - 48, 80, 'e.g. takeoff * Height', 38);
    txt(g, 'Output label', 40, y + 160, 28, '#9aa3b5');
    field(w, g, 'newLabel', 24, y + 172, w.cw - 48, 80, 'e.g. SF of drywall', 38);
    txt(g, 'Properties  (name, then a number or a formula)', 40, y + 292, 28, '#9aa3b5');
    const fw = (w.cw - 48 - 12) / 2;
    for (let i = 0; i < 4; i++) {
      field(w, g, `pn${i}`, 24, y + 304 + i * 92, fw, 80, 'Name', 36);
      field(w, g, `pv${i}`, 36 + fw, y + 304 + i * 92, fw, 80, 'Value', 36);
    }
  }
  const by = w.ch - 120;
  btn(w, g, 24, by, 520, 96, editing ? 'Save' : 'Create and start', () => submitItem(w), { size: 40, active: !!w.newName.trim() });
  btn(w, g, 560, by, 300, 96, 'Cancel', () => { w.tmode = 'list'; w.editId = null; w.dirty = true; }, { size: 40 });
}

function drawOmit(w, g) {
  const tk = app.tk;
  const d = activeSheetData();
  txt(g, 'Omit from new area take-offs', 40, TB + 70, 46, '#fff', true);
  txt(g, 'Where a new area overlaps the chosen areas, that part is cut out (holes).', 40, TB + 118, 28, '#9aa3b5');
  const om = tk.omit || { all: false, ids: new Set() };
  const set = (o) => { tk.omit = o && (o.all || o.ids.size) ? o : null; w.dirty = true; markAll(); };
  chip(w, g, 24, TB + 150, w.cw - 48, 80, 'All area take-offs', om.all, () => set({ all: !om.all, ids: om.ids }));
  const areas = tk.items.filter((i) => i.type === 'area' && d && d.instances.some((x) => x.item_id === i.id));
  const y0 = TB + 250, rowH = 96;
  const room = Math.max(1, Math.floor((w.ch - y0 - 140) / rowH));
  w.scroll = Math.max(0, Math.min(w.scroll, Math.max(0, areas.length - room)));
  if (!areas.length) txt(g, 'No area take-offs on this drawing yet.', 40, y0 + 50, 34, '#9aa3b5');
  areas.slice(w.scroll, w.scroll + room).forEach((it, i) => {
    const y = y0 + i * rowH;
    const on = om.all || om.ids.has(it.id);
    chip(w, g, 24, y, w.cw - 48, rowH - 10, `   ${it.name.slice(0, 26)}`, on, () => { const ids = new Set(om.ids); if (ids.has(it.id)) ids.delete(it.id); else ids.add(it.id); set({ all: om.all, ids }); });
    g.fillStyle = it.color;
    g.fillRect(w.cw - 90, y + 14, 40, rowH - 38);
  });
  const by = w.ch - 112;
  btn(w, g, 24, by, 250, 92, 'Done', () => { w.tmode = 'list'; w.dirty = true; }, { size: 38, active: true });
  btn(w, g, 290, by, 300, 92, 'Turn off', () => { tk.omit = null; w.tmode = 'list'; w.dirty = true; markAll(); }, { size: 38 });
  btn(w, g, w.cw - 344, by, 150, 92, 'Up', () => { w.scroll = Math.max(0, w.scroll - room); w.dirty = true; }, { size: 38 });
  btn(w, g, w.cw - 180, by, 150, 92, 'Down', () => { w.scroll += room; w.dirty = true; }, { size: 38 });
}

// ---------- assemblies: one box places the area + four edges on linked items ----------
const ASM_SLOTS = [['area', 'Area', 'area'], ['top', 'Head', 'linear'], ['bottom', 'Sill', 'linear'], ['left', 'Left Jamb', 'linear'], ['right', 'Right Jamb', 'linear']]; // key, default label (HammGrid's), item type
const slotLabel = (a, k, def) => (a && a[`${k}_label`]) || def;
function armAssembly(a) {
  const tk = app.tk;
  if (tk.armedId) stopTakeoff();
  tk.assembly = a;
  tk.boxTool = 'assembly';
  tk.boxStart = null;
  tk.sel = null; tk.extra.clear();
  setStatus(`Assembly ${a.name}: click one corner, then the opposite corner. Esc or Stop ends it.`);
  markAll();
  markOverlays();
}
function stopAssembly() {
  const tk = app.tk;
  tk.assembly = null;
  if (tk.boxTool === 'assembly') tk.boxTool = null;
  tk.boxStart = null;
  setStatus('Stopped.');
  markAll();
  markOverlays();
}
async function placeAssembly(d, a, L, R, T, B) {
  if (R - L < 20 || B - T < 20) { setStatus('Too small, dropped.'); return; }
  const ctx = ctxFor(d);
  const corners = [{ x: L, y: T }, { x: R, y: T }, { x: R, y: B }, { x: L, y: B }];
  const seg = { top: [{ x: L, y: T }, { x: R, y: T }], bottom: [{ x: L, y: B }, { x: R, y: B }], left: [{ x: L, y: T }, { x: L, y: B }], right: [{ x: R, y: T }, { x: R, y: B }] };
  const ids = [];
  let n = 0;
  for (const [key] of ASM_SLOTS) {
    const item = app.tk.byId.get(a[`${key}_item_id`]);
    if (!item) continue;
    const pts = key === 'area' ? corners : seg[key];
    const qty = key === 'area' ? TK.netAreaFeet(ctx, pts, []) : TK.polylineLengthFeet(ctx, pts);
    const per = key === 'area' ? TK.polygonPerimeterFeet(ctx, pts) : null;
    const inst = await postInstance(d, item, { points: pts }, qty, per, true);
    if (inst) { ids.push(inst.id); pinSet(d).add(item.id); }
    n++;
  }
  if (!n) { setStatus('That assembly has no items linked. Edit it in Take-offs > Assemblies.'); return; }
  if (ids.length) pushUndo(placedEntry(d, ids));
  loadItems().catch(() => {});
  setStatus(`Placed ${ids.length} take-off${ids.length === 1 ? '' : 's'} from ${a.name} (Ctrl+Z undoes them together).`);
  markAll();
  markOverlays();
}
function openAsmForm(w, a) {
  w.tmode = 'asmform';
  w.aId = a ? a.id : null;
  w.aName = a ? a.name : '';
  w.aLinks = {};
  for (const [k, def] of ASM_SLOTS) { w.aLinks[k] = a ? a[`${k}_item_id`] || null : null; w[`aL_${k}`] = slotLabel(a, k, def); }
  w.aTpl = false;
  w.aTplPick = null;
  w.aConfirm = false;
  w.dirty = true;
  select(w);
}
function cycleSlot(w, key, type) {
  const ids = [null, ...app.tk.items.filter((i) => i.type === type).map((i) => i.id)];
  w.aLinks[key] = ids[(ids.indexOf(w.aLinks[key] ?? null) + 1) % ids.length];
  w.dirty = true;
}
async function saveAsm(w) {
  const name = (w.aName || '').trim();
  if (!name) { setStatus('Type a name first.'); return; }
  const links = {};
  for (const [k, def] of ASM_SLOTS) { links[`${k}_item_id`] = w.aLinks[k] || null; links[`${k}_label`] = (w[`aL_${k}`] || '').trim() || def; }
  try {
    let id = w.aId;
    if (!id) id = (await hgApi('POST', `/projects/${tkPid()}/take-off-assemblies`, { name, ...(w.aTplPick ? { template_id: w.aTplPick } : {}) })).assembly.id;
    await hgApi('PATCH', `/projects/${tkPid()}/take-off-assemblies/${id}`, { name, ...links });
    await loadItems();
    const a = app.tk.assemblies.find((x) => x.id === id);
    if (app.tk.assembly && a && app.tk.assembly.id === id) app.tk.assembly = a;
    w.tmode = 'assemblies';
    setStatus(`Assembly ${name} saved.`);
  } catch (err) { setStatus(`Could not save the assembly: ${err.message}`); }
  markAll();
}
async function deleteAsm(w) {
  try {
    await hgApi('DELETE', `/projects/${tkPid()}/take-off-assemblies/${w.aId}`);
    if (app.tk.assembly && app.tk.assembly.id === w.aId) stopAssembly();
    await loadItems();
    w.tmode = 'assemblies';
    setStatus('Assembly deleted (its items and shapes are untouched).');
  } catch (err) { setStatus(`Could not delete: ${err.message}`); }
  markAll();
}
function drawAssemblies(w, g) {
  const tk = app.tk;
  txt(g, 'Assemblies', 40, TB + 70, 50, '#fff', true);
  txt(g, 'One box places the area and its four edges on their linked items.', 40, TB + 118, 28, '#9aa3b5');
  const list = tk.assemblies || [];
  const y0 = TB + 150, rowH = 112;
  const room = Math.max(1, Math.floor((w.ch - y0 - 130) / rowH));
  w.scroll = Math.max(0, Math.min(w.scroll, Math.max(0, list.length - room)));
  if (!list.length) txt(g, 'No assemblies yet. Make one with New assembly.', 40, y0 + 60, 34, '#9aa3b5');
  list.slice(w.scroll, w.scroll + room).forEach((a, i) => {
    const y = y0 + i * rowH;
    const on = tk.assembly && tk.assembly.id === a.id;
    btn(w, g, 24, y, w.cw - 48, rowH - 10, '', () => (on ? stopAssembly() : armAssembly(a)));
    if (on) { g.strokeStyle = '#43a047'; g.lineWidth = 6; rrect(g, 24, y, w.cw - 48, rowH - 10, 18); g.stroke(); }
    txt(g, a.name.slice(0, 24), 48, y + 46, 38, '#fff');
    const linked = ASM_SLOTS.filter(([k]) => a[`${k}_item_id`]).map(([k, def]) => slotLabel(a, k, def)).join(', ');
    txt(g, (linked || 'no items linked').slice(0, 40), 48, y + 88, 28, '#9fd0ff');
    iconBtn(w, g, w.cw - 24 - 94, y + 8, 84, 'edit', () => openAsmForm(w, a), false);
    iconBtn(w, g, w.cw - 24 - 190, y + 8, 84, on ? 'stop' : 'play', () => (on ? stopAssembly() : armAssembly(a)), on);
  });
  const by = w.ch - 112;
  btn(w, g, 24, by, 360, 92, 'New assembly', () => openAsmForm(w, null), { size: 36 });
  btn(w, g, 400, by, 300, 92, 'Templates...', () => openAsmTemplates(w), { size: 34 });
  btn(w, g, 716, by, 200, 92, 'Back', () => { w.tmode = 'list'; w.dirty = true; }, { size: 38 });
  btn(w, g, w.cw - 344, by, 150, 92, 'Up', () => { w.scroll = Math.max(0, w.scroll - room); w.dirty = true; }, { size: 38 });
  btn(w, g, w.cw - 180, by, 150, 92, 'Down', () => { w.scroll += room; w.dirty = true; }, { size: 38 });
}
// ---- assembly templates (global label sets, shared with HammGrid) ----
async function loadAsmTemplates() {
  try { app.tk.asmTemplates = (await hgApi('GET', '/take-off-assembly-templates')).templates || []; } catch (e) { app.tk.asmTemplates = app.tk.asmTemplates || []; }
}
async function openAsmTemplates(w) {
  w.tmode = 'asmtpls';
  w.scroll = 0;
  w.dirty = true;
  await loadAsmTemplates();
  w.dirty = true;
}
function openTplForm(w, t) {
  w.tmode = 'asmform';
  w.aTpl = true;
  w.aId = t ? t.id : null;
  w.aName = t ? t.name : '';
  for (const [k, def] of ASM_SLOTS) w[`aL_${k}`] = slotLabel(t, k, def);
  w.aConfirm = false;
  w.dirty = true;
  select(w);
}
async function saveTpl(w) {
  const name = (w.aName || '').trim();
  if (!name) { setStatus('Type a name first.'); return; }
  const body = { name };
  for (const [k, def] of ASM_SLOTS) body[`${k}_label`] = (w[`aL_${k}`] || '').trim() || def;
  try {
    if (w.aId) await hgApi('PATCH', `/take-off-assembly-templates/${w.aId}`, body);
    else await hgApi('POST', '/take-off-assembly-templates', body);
    await loadAsmTemplates();
    w.tmode = 'asmtpls';
    setStatus(`Template ${name} saved.`);
  } catch (err) { setStatus(`Could not save the template: ${err.message}`); }
  markAll();
}
async function deleteTpl(w) {
  try {
    await hgApi('DELETE', `/take-off-assembly-templates/${w.aId}`);
    await loadAsmTemplates();
    w.tmode = 'asmtpls';
    setStatus('Template deleted (assemblies made from it are unchanged).');
  } catch (err) { setStatus(`Could not delete: ${err.message}`); }
  markAll();
}
function drawAsmTemplates(w, g) {
  const list = app.tk.asmTemplates || [];
  txt(g, 'Assembly templates', 40, TB + 70, 50, '#fff', true);
  txt(g, 'Saved sets of slot labels. Pick one when you make a new assembly.', 40, TB + 118, 28, '#9aa3b5');
  const y0 = TB + 150, rowH = 112;
  const room = Math.max(1, Math.floor((w.ch - y0 - 130) / rowH));
  w.scroll = Math.max(0, Math.min(w.scroll, Math.max(0, list.length - room)));
  if (!list.length) txt(g, 'No templates yet. Make one with New template.', 40, y0 + 60, 34, '#9aa3b5');
  list.slice(w.scroll, w.scroll + room).forEach((t, i) => {
    const y = y0 + i * rowH;
    btn(w, g, 24, y, w.cw - 48, rowH - 10, '', () => openTplForm(w, t));
    txt(g, t.name.slice(0, 24), 48, y + 46, 38, '#fff');
    txt(g, ASM_SLOTS.map(([k, def]) => slotLabel(t, k, def)).join(' / ').slice(0, 56), 48, y + 88, 28, '#9fd0ff');
    iconBtn(w, g, w.cw - 24 - 94, y + 8, 84, 'edit', () => openTplForm(w, t), false);
  });
  const by = w.ch - 112;
  btn(w, g, 24, by, 360, 92, 'New template', () => openTplForm(w, null), { size: 36 });
  btn(w, g, 400, by, 220, 92, 'Back', () => { w.tmode = 'assemblies'; w.dirty = true; }, { size: 38 });
  btn(w, g, w.cw - 344, by, 150, 92, 'Up', () => { w.scroll = Math.max(0, w.scroll - room); w.dirty = true; }, { size: 38 });
  btn(w, g, w.cw - 180, by, 150, 92, 'Down', () => { w.scroll += room; w.dirty = true; }, { size: 38 });
}
function pickAsmTemplate(w) {
  const list = app.tk.asmTemplates || [];
  const ids = [null, ...list.map((t) => t.id)];
  w.aTplPick = ids[(ids.indexOf(w.aTplPick ?? null) + 1) % ids.length];
  const t = list.find((x) => x.id === w.aTplPick);
  for (const [k, def] of ASM_SLOTS) w[`aL_${k}`] = slotLabel(t, k, def);
  w.dirty = true;
}
function drawAsmForm(w, g) {
  const T = TB + 14;
  const tpl = !!w.aTpl;
  txt(g, tpl ? (w.aId ? 'Edit template' : 'New template') : (w.aId ? 'Edit assembly' : 'New assembly'), 40, T + 56, 52, '#fff', true);
  txt(g, 'Name', 40, T + 108, 30, '#9aa3b5');
  field(w, g, 'aName', 24, T + 120, w.cw - 48, 92, tpl ? 'e.g. Door' : 'e.g. Window', 42);
  let y0 = T + 250;
  if (!tpl && !w.aId) {
    const t = (app.tk.asmTemplates || []).find((x) => x.id === w.aTplPick);
    if (!app.tk.asmTemplates) loadAsmTemplates().then(() => { w.dirty = true; });
    btn(w, g, 24, T + 224, w.cw - 48, 70, `Start from template: ${t ? t.name.slice(0, 30) : 'none'}  (click to change)`, () => pickAsmTemplate(w), { size: 30 });
    y0 = T + 316;
  }
  txt(g, tpl ? 'Slot labels (click a box, then type):' : 'Slot label (type) and linked item (click to cycle). Edges take linear items; area takes an area item.', 40, y0 + 8, 26, '#9aa3b5');
  ASM_SLOTS.forEach(([k, def, type], i) => {
    const y = y0 + 30 + i * 100;
    field(w, g, `aL_${k}`, 24, y, tpl ? w.cw - 48 : 640, 88, def, 38);
    if (tpl) return;
    const it = w.aLinks[k] ? app.tk.byId.get(w.aLinks[k]) : null;
    btn(w, g, 680, y, w.cw - 704, 88, '', () => cycleSlot(w, k, type));
    if (it) { g.fillStyle = it.color; g.fillRect(700, y + 22, 26, 44); }
    txt(g, it ? it.name.slice(0, 26) : `none (${type} item)`, it ? 742 : 700, y + 56, 34, it ? '#fff' : '#7d8596');
  });
  const by = w.ch - 120;
  btn(w, g, 24, by, 300, 96, 'Save', () => (tpl ? saveTpl(w) : saveAsm(w)), { size: 40, active: !!(w.aName || '').trim() });
  btn(w, g, 340, by, 260, 96, 'Cancel', () => { w.tmode = tpl ? 'asmtpls' : 'assemblies'; w.dirty = true; }, { size: 40 });
  if (w.aId) {
    if (!w.aConfirm) btn(w, g, 616, by, 260, 96, 'Delete', () => { w.aConfirm = true; w.dirty = true; }, { size: 40 });
    else btn(w, g, 616, by, 300, 96, 'Really delete?', () => (tpl ? deleteTpl(w) : deleteAsm(w)), { size: 36, active: true });
  }
}

function drawFolderForm(w, g) {
  const editing = !!w.fEditId;
  const T = TB + 14;
  txt(g, editing ? 'Edit folder' : 'New folder', 40, T + 56, 52, '#fff', true);
  txt(g, 'Name', 40, T + 108, 30, '#9aa3b5');
  field(w, g, 'fName', 24, T + 120, w.cw - 48, 92, 'Click here, then type on the PC keyboard', 42);
  if (!editing) {
    btn(w, g, 24, T + 240, w.cw - 48, 80, `Inside: ${w.fParent ? folderPathName(w.fParent).slice(0, 40) : 'top level'}  (click to change)`, () => { w.fParent = cycleFolder(w.fParent); w.dirty = true; }, { size: 32 });
  } else {
    txt(g, 'Move items between folders from the item edit form (pencil on an item).', 40, T + 270, 28, '#7d8596');
    const c = w.fConfirm;
    if (!c) {
      btn(w, g, 24, T + 360, w.cw - 48, 84, 'Delete folder (items move up one level)', () => { w.fConfirm = 'move'; w.dirty = true; }, { size: 32 });
      btn(w, g, 24, T + 460, w.cw - 48, 84, 'Delete folder and everything in it', () => { w.fConfirm = 'cascade'; w.dirty = true; }, { size: 32 });
    } else {
      txt(g, c === 'cascade' ? 'Deletes the folder, its subfolders AND all their take-offs. Cannot be undone.' : 'Deletes the folder; its items and subfolders move up one level.', 40, T + 392, 28, '#ffb4a8');
      btn(w, g, 24, T + 420, 420, 90, 'Yes, delete', () => deleteFolder(w, c === 'cascade'), { size: 36, active: true });
      btn(w, g, 460, T + 420, 300, 90, 'No', () => { w.fConfirm = null; w.dirty = true; }, { size: 36 });
    }
  }
  const by = w.ch - 120;
  btn(w, g, 24, by, 400, 96, editing ? 'Save' : 'Create', () => saveFolder(w), { size: 40, active: !!(w.fName || '').trim() });
  btn(w, g, 440, by, 300, 96, 'Cancel', () => { w.tmode = 'list'; w.dirty = true; }, { size: 40 });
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
    ['PC screen', () => openScreenWin(), sel && sel.kind === 'screen'],
    [app.wins.some((x) => x.min) ? `Restore (${app.wins.filter((x) => x.min).length})` : 'Restore', restoreLast],
    ['Layouts', openLayoutsWin, sel && sel.kind === 'layouts'],
    ['Desk', () => preset('desk')],
    ['Wall', () => preset('wall')],
    ['Save', saveLayout],
    ['Passthrough', () => setPassthrough(!app.passthrough), app.passthrough],
    ['Perf', () => { app.perf = !app.perf; w.dirty = true; }, app.perf],
    ['Hide', () => setNavHidden(true)],
  ];
  const bw = (w.cw - 24) / spec.length;
  spec.forEach(([label, fn, act], i) => {
    btn(w, g, 12 + i * bw + 6, 14, bw - 12, 120, label, fn, { active: !!act, size: 38 });
  });
  // The strip under the buttons is a handle: grab it to move the whole bar.
  g.fillStyle = '#1b2029';
  g.fillRect(0, 146, w.cw, w.ch - 146);
  w.regions.push({ x: 0, y: 146, w: w.cw, h: w.ch - 146, grab: true, key: 'navgrab' });
  g.fillStyle = '#5b6479';
  for (let i = 0; i < 3; i++) { rrect(g, 24, 164 + i * 16, 44, 8, 4); g.fill(); }
  txt(g, `Driving: ${describe(sel)}   |   ${app.status}`, 90, 200, 36, '#9fd0ff');
  if (app.perf && app.perfText) txt(g, app.perfText, w.cw - 380, 120, 30, '#ffd166', true, 'right');
  txt(g, app.pads > 0 ? 'PC mouse/keyboard: on' : 'PC mouse/keyboard: off', w.cw - 360, 198, 32, app.pads > 0 ? '#7fe08a' : '#7d8596', false, 'right');
  btn(w, g, w.cw - 330, 152, 306, 60, 'Reset bar', () => resetNav(), { size: 32 });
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
  if (app.textFocus && app.textFocus.win === w) app.textFocus = null;
  if (app.barNav && app.barNav.win === w) app.barNav = null;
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
  w.docView = null;
  w.sheetIdx = (w.sheetIdx + d + SHEETS.length) % SHEETS.length;
  w.view = null;
  markAll();
}

function setNavHidden(h) {
  app.navHidden = h;
  app.nav.group.visible = !h;
  app.puck.group.visible = h;
  setStatus(h ? 'Nav bar hidden. Click the = button (or press H) to bring it back.' : 'Nav bar shown.');
}

// ---------- nav bar placement ----------
function saveNav() {
  try { localStorage.setItem(NAV_KEY, JSON.stringify({ off: app.navOff.toArray(), width: app.nav.width })); } catch (e) { /* storage blocked */ }
}

function resetNav(quiet) {
  app.navOff.fromArray(NAV_DEFAULT.off);
  app.nav.width = NAV_DEFAULT.width;
  app.nav.applySize();
  if (quiet !== true) { saveNav(); setStatus('Nav bar put back in its default spot.'); }
}

function loadNav() {
  try {
    const d = JSON.parse(localStorage.getItem(NAV_KEY));
    if (d && Array.isArray(d.off) && d.off.length === 3 && d.width > 0) {
      app.navOff.fromArray(d.off);
      app.nav.width = d.width;
      app.nav.applySize();
      return;
    }
  } catch (e) { /* fall through to default */ }
  resetNav(true);
}

// Called when you let go of the bar: remember where it is relative to your head.
function dropNav() {
  const f = headFrame();
  app.navOff.copy(app.nav.group.position).sub(f.pos).applyAxisAngle(UP, -f.yaw);
  app.navOff.z = Math.min(app.navOff.z, -0.5);
  app.navOff.y = THREE.MathUtils.clamp(app.navOff.y, -1, 0.6);
  saveNav();
  setStatus('Nav bar moved. It keeps this spot relative to you.');
}

// ---------- passthrough ----------
function setPassthrough(on) {
  const s = renderer.xr.getSession();
  if (on && !(s && s.environmentBlendMode && s.environmentBlendMode !== 'opaque')) {
    setStatus(s ? 'Passthrough is not available in this headset session.' : 'Passthrough only works inside the headset.');
    return;
  }
  app.passthrough = on;
  scene.background = on ? null : BG;
  grid.visible = !on;
  renderer.setClearColor(0x000000, on ? 0 : 1);
  setStatus(on ? 'Passthrough on.' : 'Passthrough off.');
}

renderer.xr.addEventListener('sessionend', () => {
  app.passthrough = false;
  scene.background = BG;
  grid.visible = true;
  renderer.setClearColor(0x000000, 1);
});

// Enter button. Starts an AR session when the browser offers one (the Quest does),
// because that is the only way to get passthrough; drawing an opaque background
// makes it look exactly like VR until you turn passthrough on.
async function setupEnterButton() {
  const b = document.createElement('button');
  b.style.cssText = 'padding:12px 22px;font:600 15px system-ui,sans-serif;border:1px solid #fff;border-radius:6px;background:rgba(0,0,0,.6);color:#fff;cursor:pointer';
  document.getElementById('vrbtn').appendChild(b);
  const xr = navigator.xr;
  if (!xr) { b.textContent = 'WebXR not available'; b.disabled = true; return; }
  const [ar, vr] = await Promise.all([
    xr.isSessionSupported('immersive-ar').catch(() => false),
    xr.isSessionSupported('immersive-vr').catch(() => false),
  ]);
  if (!ar && !vr) { b.textContent = 'VR not supported here'; b.disabled = true; return; }
  let session = null;
  const label = () => { b.textContent = session ? 'Exit VR' : 'Enter VR'; };
  label();
  b.onclick = async () => {
    if (session) { session.end(); return; }
    const init = { optionalFeatures: ['local-floor'] };
    let s = null;
    if (ar) { try { s = await xr.requestSession('immersive-ar', init); } catch (e) { s = null; } }
    if (!s && vr) {
      try { s = await xr.requestSession('immersive-vr', init); } catch (e) { setStatus(`Could not start VR: ${e.message}`); return; }
    }
    if (!s) return;
    session = s;
    s.addEventListener('end', () => { session = null; label(); });
    await renderer.xr.setSession(s);
    label();
  };
}
setupEnterButton();

// ---------- HammGrid calls ----------
async function jfetch(url, opts) {
  const r = await fetch(url, opts);
  if (!r.ok) {
    let m = '';
    try { m = (await r.json()).error; } catch (e) { /* not json */ }
    throw new Error(m || `${r.status}`);
  }
  return r.json();
}
const hgApi = (method, path, body) => jfetch(`/hg${path}`, {
  method,
  headers: body ? { 'Content-Type': 'application/json' } : undefined,
  body: body ? JSON.stringify(body) : undefined,
});

// ---------- per-sheet data: page size, scale, scale zones, take-off instances ----------
const PANE_Y = TB + STRIP; // where the drawing area starts inside a drawing window
const PANE_H = 2048;
const BAR_Y = PANE_Y + PANE_H; // the take-off bar starts here
const sheetData = new Map();
const sdKey = (s) => (s.doc ? `d${s.docVersionId}p${s.page}` : s.versionId ? `v${s.versionId}` : `s${s.number}`);

function getSD(s) {
  const k = sdKey(s);
  let d = sheetData.get(k);
  if (!d) {
    d = { key: k, sheet: s, state: 'loading', W: 3072, H: 2048, rs: 1, feetPerInch: null, zones: [], instances: [] };
    sheetData.set(k, d);
    if (s.doc) loadDocSD(d); else if (s.versionId) loadSD(d); else d.state = 'ready';
  }
  return d;
}

async function loadDocSD(d) {
  const s = d.sheet;
  try {
    const size = await jfetch(`/vr/doc/info/${s.docVersionId}?page=${s.page}`);
    s.pages = size.pages;
    s.title = `page ${s.page} of ${size.pages}`;
    d.rs = TK.renderScaleFor(size.w, size.h, false);
    d.W = size.w * d.rs;
    d.H = size.h * d.rs;
    d.markups = await loadMarkupsFor(d);
    d.state = 'ready';
  } catch (err) {
    d.state = 'error';
    setStatus(`Could not open ${s.number}: ${err.message}`);
  }
  markAll();
}

async function loadSD(d) {
  const s = d.sheet;
  const pid = dataState.project.id;
  try {
    const [size, rec] = await Promise.all([jfetch(`/vr/page-size/${s.versionId}`), hgApi('GET', `/projects/${pid}/sheets/${s.id}`)]);
    d.rs = TK.renderScaleFor(size.w, size.h, !!rec.sheet.is_composite);
    d.W = size.w * d.rs;
    d.H = size.h * d.rs;
    d.feetPerInch = rec.sheet.scale_feet_per_inch || null;
    const [zr, ir] = await Promise.all([
      hgApi('GET', `/projects/${pid}/sheets/${s.id}/scale-zones`).catch(() => ({ zones: [] })),
      hgApi('GET', `/projects/${pid}/sheets/${s.id}/take-off-instances`).catch(() => ({ instances: [] })),
    ]);
    d.zones = zr.zones || [];
    d.instances = ir.instances || [];
    d.markups = await loadMarkupsFor(d);
    d.links = await loadLinksFor(d);
    d.state = 'ready';
  } catch (err) {
    d.state = 'error';
    setStatus(`Could not load ${s.number}: ${err.message}`);
  }
  markAll();
}

const winSheet = (w) => w.docView || SHEETS[w.sheetIdx];
const winSD = (w) => getSD(winSheet(w));
const ctxFor = (d) => ({ renderScale: d.rs, feetPerInch: d.feetPerInch, zones: d.zones });

async function setSheetScale(d, feetPerInch, w) {
  try {
    await hgApi('PATCH', `/projects/${dataState.project.id}/sheets/${d.sheet.id}`, { scale_feet_per_inch: feetPerInch });
    d.feetPerInch = feetPerInch;
    setStatus(`${d.sheet.number} scale set to ${TK.scaleLabel(feetPerInch)}.`);
  } catch (err) {
    setStatus(`Could not save the scale: ${err.message}`);
  }
  if (w) w.scaleMenu = false;
  markAll();
}

// ---------- view: pan and zoom of the drawing inside a window ----------
function fitSheetView(w, d) {
  const fit = Math.min(w.cw / d.W, PANE_H / d.H) * 0.98;
  w.view = { cx: d.W / 2, cy: d.H / 2, zoom: fit, fit };
}

const paneToSheet = (w, px, py) => ({ x: w.view.cx + (px - w.cw / 2) / w.view.zoom, y: w.view.cy + (py - PANE_H / 2) / w.view.zoom });
const sheetToPane = (w, x, y) => ({ px: (x - w.view.cx) * w.view.zoom + w.cw / 2, py: (y - w.view.cy) * w.view.zoom + PANE_H / 2 });
const uvToPane = (w, u, v) => ({ px: u * w.cw, py: (1 - v) * w.ch - PANE_Y });

function clampView(w, d) {
  const v = w.view;
  v.zoom = THREE.MathUtils.clamp(v.zoom, v.fit * 0.4, v.fit * 14);
  v.cx = THREE.MathUtils.clamp(v.cx, -d.W * 0.1, d.W * 1.1);
  v.cy = THREE.MathUtils.clamp(v.cy, -d.H * 0.1, d.H * 1.1);
  w.overDirty = true;
}

function zoomAt(w, factor) {
  if (!w.view) return;
  const c = app.cursor;
  const { px, py } = c.win === w ? uvToPane(w, c.u, c.v) : { px: w.cw / 2, py: PANE_H / 2 };
  const p = paneToSheet(w, px, py);
  w.view.zoom *= factor;
  clampView(w, winSD(w));
  w.view.cx = p.x - (px - w.cw / 2) / w.view.zoom;
  w.view.cy = p.y - (py - PANE_H / 2) / w.view.zoom;
  clampView(w, winSD(w));
}

function startPan(w, src, wantSelect) {
  if (!w.view) return;
  const c = app.cursor;
  const { px, py } = uvToPane(w, c.u, c.v);
  const a = paneToSheet(w, px, py);
  app.pan = { win: w, ax: a.x, ay: a.y, src, sx: px, sy: py, moved: !wantSelect, sel: !!wantSelect, boxSel: !!(wantSelect && app.mods.shift && app.tk.sel), cur: a };
  if (wantSelect && !app.mods.shift) {
    const mk = startMarkupDrag(w, a);
    if (mk) app.pan.mk = mk;
  }
}

// Shift+drag a rectangle (with a shape already selected): add every shape touching it.
function boxSelect(p) {
  const w = p.win, d = winSD(w), tk = app.tk;
  const x0 = Math.min(p.ax, p.cur.x), x1 = Math.max(p.ax, p.cur.x), y0 = Math.min(p.ay, p.cur.y), y1 = Math.max(p.ay, p.cur.y);
  const inside = (q) => q.x >= x0 && q.x <= x1 && q.y >= y0 && q.y <= y1;
  const hits = d.instances.filter((i) => {
    const pts = i.geometry && i.geometry.points;
    if (!pts || !pts.length || tk.hidden.has(i.item_id)) return false;
    return pts.some((q, k) => inside(q) || (k && inside({ x: (q.x + pts[k - 1].x) / 2, y: (q.y + pts[k - 1].y) / 2 })));
  });
  w.overDirty = true;
  if (!hits.length) { setStatus('No shapes in that box.'); markOverlays(); return; }
  if (!tk.sel || tk.sel.d !== d) tk.sel = { id: hits[0].id, d, w };
  for (const i of hits) if (i.id !== tk.sel.id) tk.extra.add(i.id);
  setStatus(`${1 + tk.extra.size} shape(s) selected. Delete removes them all.`);
  markAll();
  markOverlays();
}

// Esc and a right-click without dragging do the same thing: undo the current step, else stop the tool.
function stopToolOrTrace() {
  const tk = app.tk;
  if (tk.armedId) { cancelTrace(); return true; }
  if (tk.boxTool) { tk.mk.tool = null; tk.boxTool = null; tk.boxStart = null; tk.assembly = null; setStatus('Stopped.'); markAll(); markOverlays(); return true; }
  return false;
}

function endPan(src) {
  const p = app.pan;
  if (!p || (src && p.src !== src)) return;
  app.pan = null;
  if (p.rc && p.win.view) {
    const q = uvToPane(p.win, app.cursor.u, app.cursor.v);
    if (app.cursor.win === p.win && Math.hypot(q.px - p.rc.px, q.py - p.rc.py) < 16) { stopToolOrTrace(); return; }
  }
  if (p.mk && p.moved) { finishMarkupDrag(p); return; }
  if (p.boxSel && p.moved) { boxSelect(p); return; }
  if (p.sel && !p.moved) selectAt(p.win);
}

// The point you grabbed stays under the cursor, for a mouse or a controller ray alike.
function updatePan() {
  const p = app.pan;
  const c = app.cursor;
  if (!p || c.win !== p.win || !p.win.view) return;
  const { px, py } = uvToPane(p.win, c.u, c.v);
  if (!p.moved) { if (Math.hypot(px - p.sx, py - p.sy) < 16) return; p.moved = true; }
  if (p.mk) { applyMarkupDrag(p, paneToSheet(p.win, px, py)); return; }
  if (p.boxSel) { p.cur = paneToSheet(p.win, px, py); p.win.overDirty = true; return; }
  p.win.view.cx = p.ax - (px - p.win.cw / 2) / p.win.view.zoom;
  p.win.view.cy = p.ay - (py - PANE_H / 2) / p.win.view.zoom;
  clampView(p.win, winSD(p.win));
}

// ---------- the drawing area itself: base image on the GPU, take-offs on an overlay ----------
const PANE_VERT = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }';
const PANE_FRAG = `
uniform sampler2D uMap; uniform sampler2D uHi; uniform vec4 uHiRect; uniform float uHiOn; uniform vec2 uRepeat; uniform vec2 uOffset; varying vec2 vUv;
void main() {
  vec2 t = vUv * uRepeat + uOffset;
  if (t.x < 0.0 || t.x > 1.0 || t.y < 0.0 || t.y > 1.0) { gl_FragColor = vec4(0.09, 0.10, 0.13, 1.0); }
  else if (uHiOn > 0.5 && t.x >= uHiRect.x && t.x <= uHiRect.z && t.y >= uHiRect.y && t.y <= uHiRect.w) { gl_FragColor = texture2D(uHi, (t - uHiRect.xy) / (uHiRect.zw - uHiRect.xy)); }
  else { gl_FragColor = texture2D(uMap, t); }
  #include <colorspace_fragment>
}`;
// HammGrid-style crosshair: dashed red lines across the whole drawing on both axes, solid at the centre.
const CROSS_FRAG = `
uniform vec2 uCur; uniform vec2 uPx; uniform vec3 uColor; varying vec2 vUv;
void main() {
  vec2 d = (vUv - uCur) * uPx;
  float t = 2.5;
  float h = 1.0 - smoothstep(t - 1.0, t + 1.0, abs(d.y));
  float v = 1.0 - smoothstep(t - 1.0, t + 1.0, abs(d.x));
  float dashH = step(mod(d.x, 44.0), 26.0);
  float dashV = step(mod(d.y, 44.0), 26.0);
  float a = max(h * dashH, v * dashV);
  float c = max(h * step(abs(d.x), 14.0), v * step(abs(d.y), 14.0));
  a = max(a, c);
  if (a < 0.05) discard;
  gl_FragColor = vec4(uColor, a);
}`;
const OVER_W = 1536;
const OVER_H = 1024;
const baseTex = new Map();

function ensurePane(w) {
  if (w.pane) return;
  w.pane = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1),
    new THREE.ShaderMaterial({ uniforms: { uMap: { value: null }, uHi: { value: null }, uHiRect: { value: new THREE.Vector4() }, uHiOn: { value: 0 }, uRepeat: { value: new THREE.Vector2(1, 1) }, uOffset: { value: new THREE.Vector2() } }, vertexShader: PANE_VERT, fragmentShader: PANE_FRAG, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 }),
  );
  w.pane.position.z = 0.004;
  w.overCanvas = document.createElement('canvas');
  w.overCanvas.width = OVER_W;
  w.overCanvas.height = OVER_H;
  w.overTex = new THREE.CanvasTexture(w.overCanvas);
  w.overTex.colorSpace = THREE.SRGBColorSpace;
  w.over = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: w.overTex, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -8 }));
  w.over.position.z = 0.008;
  w.cross = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShaderMaterial({
    uniforms: { uCur: { value: new THREE.Vector2(0.5, 0.5) }, uPx: { value: new THREE.Vector2(w.cw, PANE_H) }, uColor: { value: new THREE.Color(0xff2d2d) } },
    vertexShader: PANE_VERT,
    fragmentShader: CROSS_FRAG,
    transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -6, polygonOffsetUnits: -12,
  }));
  w.cross.position.z = 0.012;
  w.cross.visible = false;
  w.group.add(w.pane, w.over, w.cross);
  layoutPane(w);
}

function layoutPane(w) {
  if (!w.pane) return;
  const h = w.height;
  const yc = h / 2 - ((PANE_Y + PANE_H / 2) / w.ch) * h;
  for (const m of [w.pane, w.over, w.cross]) {
    m.scale.set(w.width, (h * PANE_H) / w.ch, 1);
    m.position.y = yc;
  }
}

// The headset has little memory: keep only the last few drawings' big textures, drop the rest.
function evictBaseTex(justAdded) {
  const inUse = new Set([justAdded]);
  for (const w of app.wins) if (w.kind === 'drawings' && w.mode === 'sheet') inUse.add(sdKey(winSheet(w)));
  for (const [k, t] of baseTex) {
    if (baseTex.size <= 6) break;
    if (inUse.has(k)) continue;
    t.dispose();
    if (t.userData.url) hgForget(t.userData.url);
    baseTex.delete(k);
  }
}

function baseTexture(s, idx) {
  const key = sdKey(s);
  let t = baseTex.get(key);
  if (t) return t;
  const src = s.doc ? hgImage(`/vr/doc/page/${s.docVersionId}?page=${s.page}&px=3072`) : s.versionId ? hgImage(previewUrl(s)) : sheetCanvas(idx);
  if (!src) return null;
  t = new THREE.Texture(src);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = maxAniso;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.needsUpdate = true;
  t.userData.url = s.doc ? `/vr/doc/page/${s.docVersionId}?page=${s.page}&px=3072` : previewUrl(s);
  baseTex.set(key, t);
  evictBaseTex(key);
  return t;
}


// Sharp deep-zoom: once the view settles zoomed in, ask the VR server for a high-res
// render of just the visible part (PyMuPDF) and draw it over the stretched preview.
function updateHi(w, d, now) {
  const v = w.view;
  const u = w.pane.material.uniforms;
  if (!d.sheet.versionId && !d.sheet.doc) { u.uHiOn.value = 0; return; }
  const sig = `${Math.round(v.cx)},${Math.round(v.cy)},${v.zoom.toFixed(4)}`;
  if (w.hiSig !== sig) { w.hiSig = sig; w.hiSigT = now; }
  const pw = w.cw / v.zoom, ph = PANE_H / v.zoom;
  const vis = { x0: Math.max(0, v.cx - pw / 2), y0: Math.max(0, v.cy - ph / 2), x1: Math.min(d.W, v.cx + pw / 2), y1: Math.min(d.H, v.cy + ph / 2) };
  const hi = w.hi;
  const covers = hi && hi.key === d.key && hi.x0 <= vis.x0 + 1 && hi.y0 <= vis.y0 + 1 && hi.x1 >= vis.x1 - 1 && hi.y1 >= vis.y1 - 1;
  const sharpEnough = hi && hi.pxPerSheet >= v.zoom * 0.85;
  if (hi && hi.key === d.key && hi.tex) {
    u.uHi.value = hi.tex;
    u.uHiRect.value.set(hi.x0 / d.W, 1 - hi.y1 / d.H, hi.x1 / d.W, 1 - hi.y0 / d.H);
    u.uHiOn.value = 1;
  } else u.uHiOn.value = 0;
  if (v.zoom < v.fit * 1.3) return;
  if (covers && sharpEnough) return;
  if (w.hiLoading || now - w.hiSigT < 400) return;
  const padX = pw * 0.15, padY = ph * 0.15;
  const x0 = Math.max(0, vis.x0 - padX), y0 = Math.max(0, vis.y0 - padY), x1 = Math.min(d.W, vis.x1 + padX), y1 = Math.min(d.H, vis.y1 + padY);
  const px = Math.min(4096, Math.round((x1 - x0) * v.zoom * (OVER_W > 0 ? 1 : 1)));
  if (px < 256) return;
  w.hiLoading = true;
  const key = d.key;
  const url = `${d.sheet.doc ? `/vr/doc/tile/${d.sheet.docVersionId}?page=${d.sheet.page}&` : `/vr/tile/${d.sheet.versionId}?`}x=${x0 / d.W}&y=${y0 / d.H}&w=${(x1 - x0) / d.W}&h=${(y1 - y0) / d.H}&px=${px}`;
  const img = new Image();
  img.onload = () => {
    w.hiLoading = false;
    if (w.hi && w.hi.tex) w.hi.tex.dispose();
    const tex = new THREE.Texture(img);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.minFilter = THREE.LinearMipmapLinearFilter; // filtered down to the headset's pixels, no shimmer
    tex.generateMipmaps = true;
    tex.anisotropy = maxAniso;
    tex.needsUpdate = true;
    w.hi = { key, tex, x0, y0, x1, y1, pxPerSheet: px / (x1 - x0) };
    w.hiSigT = performance.now() + 0;
  };
  img.onerror = () => { w.hiLoading = false; w.hiSigT = performance.now() + 3000; };
  img.src = url;
}

function updatePane(w, now) {
  const show = w.kind === 'drawings' && w.mode === 'sheet' && !w.scaleMenu;
  if (!show) { if (w.pane) { w.pane.visible = false; w.over.visible = false; } return; }
  ensurePane(w);
  const s = winSheet(w);
  const d = getSD(s);
  const key = sdKey(s);
  if (w.viewKey !== key) { w.viewKey = key; w.view = null; }
  const tex = d.state === 'ready' ? baseTexture(s, w.sheetIdx) : null;
  if (!tex) { w.pane.visible = false; w.over.visible = false; return; }
  if (!w.view) { fitSheetView(w, d); if (w.restoreView) { Object.assign(w.view, w.restoreView); w.restoreView = null; } w.overDirty = true; }
  if (w.gotoBox) { focusBox(w, d, w.gotoBox, w.floating ? 1.04 : 1.6, w.floating ? 14 : 5); w.gotoBox = null; }
  w.pane.visible = true;
  w.over.visible = true;
  const v = w.view;
  const pw = w.cw / v.zoom;
  const ph = PANE_H / v.zoom;
  const u = w.pane.material.uniforms;
  u.uMap.value = tex;
  u.uRepeat.value.set(pw / d.W, ph / d.H);
  u.uOffset.value.set((v.cx - pw / 2) / d.W, 1 - (v.cy + ph / 2) / d.H);
  updateHi(w, d, now);
  if (w.overDirty && now - (w.overT || 0) > 40) { w.overDirty = false; w.overT = now; drawOverlay(w, d); }
}

function markOverlays() { app.wins.forEach((x) => { x.overDirty = true; }); }

function cursorSheetPoint(w) {
  const c = app.cursor;
  if (c.win !== w || !w.view) return null;
  const { px, py } = uvToPane(w, c.u, c.v);
  return paneToSheet(w, px, py);
}

function drawMarker(c, shape, x, y, r) {
  c.beginPath();
  if (shape === 'circle') c.arc(x, y, r, 0, Math.PI * 2);
  else if (shape === 'triangle') { c.moveTo(x, y - r); c.lineTo(x + r, y + r * 0.8); c.lineTo(x - r, y + r * 0.8); c.closePath(); }
  else if (shape === 'diamond') { c.moveTo(x, y - r * 1.2); c.lineTo(x + r * 1.2, y); c.lineTo(x, y + r * 1.2); c.lineTo(x - r * 1.2, y); c.closePath(); }
  else c.rect(x - r, y - r, r * 2, r * 2);
  c.fill();
  c.lineWidth = 1.5;
  c.strokeStyle = '#fff';
  c.stroke();
}

function drawOverlay(w, d) {
  const c = w.overCanvas.getContext('2d');
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.clearRect(0, 0, OVER_W, OVER_H);
  if (!w.view) { w.overTex.needsUpdate = true; return; }
  const k = OVER_W / w.cw;
  const P = (p) => { const q = sheetToPane(w, p.x, p.y); return [q.px * k, q.py * k]; };
  const path = (pts, close) => { c.beginPath(); pts.forEach((p, i) => { const [x, y] = P(p); if (i) c.lineTo(x, y); else c.moveTo(x, y); }); if (close) c.closePath(); };
  c.lineJoin = 'round';
  c.lineCap = 'round';
  const tk = app.tk;
  for (const f of flagsOn(d)) {
    const gm = f.geometry;
    const [x0, y0] = P({ x: gm.x * d.W, y: gm.y * d.H });
    const [x1, y1] = P({ x: (gm.x + gm.w) * d.W, y: (gm.y + gm.h) * d.H });
    c.save();
    if (tk.flagSel === f.id) { c.strokeStyle = '#fff'; c.lineWidth = 9; c.strokeRect(x0, y0, x1 - x0, y1 - y0); }
    c.strokeStyle = '#f97316';
    c.fillStyle = 'rgba(249,115,22,0.25)';
    c.lineWidth = 3;
    c.fillRect(x0, y0, x1 - x0, y1 - y0);
    c.strokeRect(x0, y0, x1 - x0, y1 - y0);
    if (gm.description) { c.font = 'bold 22px Arial'; c.fillStyle = '#000'; c.fillText(gm.description.slice(0, 30), x0 + 7, y0 - 7); c.fillStyle = '#ffb066'; c.fillText(gm.description.slice(0, 30), x0 + 6, y0 - 8); }
    c.restore();
  }
  drawMarkupsOverlay(w, d, c, k, P);
  for (const inst of d.instances) {
    const g = inst.geometry;
    if (!g || !g.points || !g.points.length || tk.hidden.has(inst.item_id)) continue;
    const col = inst.item_color || '#ff00aa';
    if ((tk.sel && tk.sel.id === inst.id) || tk.extra.has(inst.id)) {
      c.save();
      c.strokeStyle = '#ffffff';
      c.lineWidth = 10;
      c.globalAlpha = 0.9;
      if (inst.item_type === 'count') { const [x, y] = P(g.points[0]); c.beginPath(); c.arc(x, y, 14, 0, Math.PI * 2); c.stroke(); }
      else { path(g.points, inst.item_type === 'area'); c.stroke(); }
      c.restore();
    }
    c.strokeStyle = col;
    c.fillStyle = col;
    if (inst.item_type === 'count') { const [x, y] = P(g.points[0]); drawMarker(c, inst.item_shape, x, y, 6); continue; }
    c.lineWidth = 3;
    if (inst.item_type === 'area') {
      c.beginPath();
      for (const ring of [g.points, ...(g.holes || [])]) ring.forEach((p, i) => { const [x, y] = P(p); if (i) c.lineTo(x, y); else c.moveTo(x, y); });
      c.closePath();
      c.globalAlpha = 0.3;
      c.fill('evenodd');
      c.globalAlpha = 1;
      c.stroke();
    } else { path(g.points, false); c.stroke(); }
  }
  // the trace in progress, with a rubber band to the cursor
  const item = tk.armedId ? tk.byId.get(tk.armedId) : null;
  const liveNow = item && app.cursor.win === w ? liveCursorPoint(w, item) : null;
  if (item && tk.draftWin === w && tk.draft.length) {
    c.strokeStyle = item.color;
    c.fillStyle = item.color;
    c.lineWidth = 3;
    c.setLineDash([10, 7]);
    const live = liveNow;
    let pts = tk.draft;
    if (live) {
      if (tk.arc && tk.arc.through) pts = [...tk.draft, ...TK.arcPointsThrough(tk.draft[tk.draft.length - 1], tk.arc.through, live)];
      else if (item.type === 'area' && tk.mode === 'box' && tk.draft.length === 1) pts = TK.boxCorners(tk.draft[0], live);
      else pts = [...tk.draft, live];
    }
    path(pts, item.type === 'area' && pts.length > 2);
    c.stroke();
    c.setLineDash([]);
    for (const p of tk.draft) { const [x, y] = P(p); c.beginPath(); c.arc(x, y, 5, 0, Math.PI * 2); c.fillStyle = '#fff'; c.fill(); c.lineWidth = 2; c.strokeStyle = item.color; c.stroke(); }
    if (tk.arc && tk.arc.through) { const [x, y] = P(tk.arc.through); c.beginPath(); c.arc(x, y, 6, 0, Math.PI * 2); c.fillStyle = '#ffd54f'; c.fill(); }
    if (live && tk.draft.length) {
      const ctx = ctxFor(d);
      const last = tk.draft[tk.draft.length - 1];
      if (d.feetPerInch) {
        const len = TK.polylineLengthFeet(ctx, [last, live]);
        const [x, y] = P(live);
        c.font = '22px Arial';
        c.fillStyle = '#000';
        c.fillText(`${Math.round(len * 10) / 10} ft`, x + 14, y - 12);
        c.fillStyle = '#fff';
        c.fillText(`${Math.round(len * 10) / 10} ft`, x + 13, y - 13);
      }
    }
  }
  if (app.pan && app.pan.boxSel && app.pan.moved && app.pan.win === w) {
    const [x0, y0] = P({ x: app.pan.ax, y: app.pan.ay });
    const [x1, y1] = P(app.pan.cur);
    c.save();
    c.setLineDash([12, 8]);
    c.lineWidth = 4;
    c.strokeStyle = '#2f8fff';
    c.fillStyle = 'rgba(47,143,255,0.12)';
    c.fillRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
    c.strokeRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
    c.restore();
  }
  if (tk.boxStart && tk.boxStart.w === w) {
    const cp = cursorSheetPoint(w);
    if (cp) {
      const [x0, y0] = P(tk.boxStart.pt);
      const [x1, y1] = P(cp);
      c.save();
      c.setLineDash([12, 8]);
      c.lineWidth = 4;
      c.strokeStyle = tk.boxTool === 'pop' ? '#4fc3f7' : tk.boxTool === 'assembly' ? '#43a047' : tk.boxTool === 'markup' ? tk.mk.color : '#f97316';
      const mt = tk.boxTool === 'markup' ? tk.mk.tool : null;
      if (mt === 'line' || mt === 'arrow' || mt === 'photo') { c.beginPath(); c.moveTo(x0, y0); c.lineTo(x1, y1); c.stroke(); }
      else c.strokeRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
      c.restore();
    }
  }
  if (item && tk.snapHit && liveNow && tk.snap) {
    const [x, y] = P(tk.snapHit);
    c.beginPath();
    c.arc(x, y, 13, 0, Math.PI * 2);
    c.strokeStyle = '#ffeb3b';
    c.lineWidth = 4;
    c.stroke();
  }
  // running quantity while tracing a new shape
  if (item && liveNow && tk.draftWin === w && tk.draft.length && !tk.subInto && !tk.contInto && !(item.type === 'count') && d.feetPerInch) {
    const ctx = ctxFor(d);
    const pts = item.type === 'area' && tk.mode === 'box' && tk.draft.length === 1 ? TK.boxCorners(tk.draft[0], liveNow) : [...tk.draft, liveNow];
    const q = item.type === 'area' ? TK.polygonAreaFeet(ctx, pts) : TK.polylineLengthFeet(ctx, pts);
    const here = d.instances.filter((i) => i.item_id === item.id).reduce((a, i) => a + i.quantity, 0);
    const label = `${item.name.slice(0, 18)}: ${fmtItemQty(item, here + q)}`;
    c.font = 'bold 30px Arial';
    const tw = c.measureText(label).width + 36;
    c.fillStyle = 'rgba(16,19,26,0.85)';
    rrect(c, 18, 18, tw, 54, 12);
    c.fill();
    c.fillStyle = item.color;
    c.fillRect(28, 30, 10, 30);
    c.fillStyle = '#fff';
    c.fillText(label, 48, 54);
  }
  if (app.lens && app.cursor.win === w && app.cursor.paneMode) drawLens(w, d, c, k);
  w.overTex.needsUpdate = true;
}

// Hold M: a round 3x lens at the cursor (HammGrid's magnifier), so tight snap points can be eyeballed
// without changing the zoom. Draws from the sharp tile when it covers the spot, else the preview.
function drawLens(w, d, c, k) {
  const cp = cursorSheetPoint(w);
  const tex = w.pane.material.uniforms.uMap.value;
  if (!cp || !tex || !tex.image) return;
  const { px, py } = uvToPane(w, app.cursor.u, app.cursor.v);
  const cx = px * k, cy = py * k;
  const R = 150;
  const sr = R / k / 3 / w.view.zoom; // source radius in sheet units
  let img = tex.image, ox = 0, oy = 0, sx = img.width / d.W, sy = img.height / d.H;
  const hi = w.hi;
  if (hi && hi.tex && hi.tex.image && hi.key === d.key && cp.x - sr >= hi.x0 && cp.x + sr <= hi.x1 && cp.y - sr >= hi.y0 && cp.y + sr <= hi.y1) {
    img = hi.tex.image; ox = hi.x0; oy = hi.y0; sx = img.width / (hi.x1 - hi.x0); sy = img.height / (hi.y1 - hi.y0);
  }
  c.save();
  c.beginPath();
  c.arc(cx, cy, R, 0, Math.PI * 2);
  c.fillStyle = '#ffffff';
  c.fill();
  c.clip();
  try { c.drawImage(img, (cp.x - sr - ox) * sx, (cp.y - sr - oy) * sy, 2 * sr * sx, 2 * sr * sy, cx - R, cy - R, 2 * R, 2 * R); } catch (e) { /* image not ready */ }
  c.restore();
  c.beginPath();
  c.arc(cx, cy, R, 0, Math.PI * 2);
  c.strokeStyle = '#2f8fff';
  c.lineWidth = 6;
  c.stroke();
  c.strokeStyle = 'rgba(225,29,72,0.9)';
  c.lineWidth = 2;
  c.beginPath();
  c.moveTo(cx - 16, cy); c.lineTo(cx + 16, cy); c.moveTo(cx, cy - 16); c.lineTo(cx, cy + 16);
  c.stroke();
}

// ---------- formulas (HammGrid's own engine, so VR quantities match the PC) ----------
const FX = globalThis.TakeoffFormula;

function itemProps(item) {
  try {
    const p = typeof item.properties === 'string' ? JSON.parse(item.properties) : item.properties;
    return Array.isArray(p) ? p : [];
  } catch (e) { return []; }
}

function rawQty(type, v) {
  if (type === 'area') return `${Math.round(v).toLocaleString()} SF`;
  if (type === 'count') return `${Math.round(v)}`;
  return `${v.toFixed(1)} ft`;
}

// Same display rule as HammGrid: a formula's output is the headline, the raw take-off in brackets.
function fmtItemQty(item, raw) {
  if (item.formula && FX) {
    try {
      const props = itemProps(item);
      const r = FX.evaluateFormula(FX.normalizeFormula(item.formula, props), FX.propertyVariables(props, raw));
      if (r.ok) {
        const f = r.value.toLocaleString(undefined, { maximumFractionDigits: 2 });
        return `${item.output_label ? `${f} ${item.output_label}` : f} (${rawQty(item.type, raw)})`;
      }
    } catch (e) { /* fall through to the raw number */ }
  }
  return rawQty(item.type, raw);
}

// ---------- geometry helpers ----------
function distSeg(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function inPoly(p, pts) {
  let c = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i];
    const b = pts[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) c = !c;
  }
  return c;
}

// The shape under a sheet point (the one drawn last wins), ignoring hidden items.
function hitInstance(w, d, pt) {
  const tol = 22 / w.view.zoom;
  let best = null;
  for (const inst of d.instances) {
    if (app.tk.hidden.has(inst.item_id)) continue;
    const pts = inst.geometry && inst.geometry.points;
    if (!pts || !pts.length) continue;
    let hit = false;
    if (inst.item_type === 'count') hit = Math.hypot(pt.x - pts[0].x, pt.y - pts[0].y) < tol * 1.2;
    else if (inst.item_type === 'area') hit = inPoly(pt, pts) || pts.some((p, i) => distSeg(pt, p, pts[(i + 1) % pts.length]) < tol);
    else hit = pts.some((p, i) => i && distSeg(pt, pts[i - 1], p) < tol);
    if (hit) best = inst;
  }
  return best;
}

// Snap to points: pull the cursor onto a nearby existing point (this trace's, or any placed shape's).
function snapToPoints(w, d, pt) {
  if (!app.tk.snap) return { pt, snapped: false };
  const tol = 26 / w.view.zoom;
  let best = null;
  let bd = tol;
  const cand = [...app.tk.draft];
  for (const inst of d.instances) {
    if (app.tk.hidden.has(inst.item_id)) continue;
    const g = inst.geometry;
    if (g && g.points) cand.push(...g.points);
  }
  for (const p of cand) {
    const dd = Math.hypot(p.x - pt.x, p.y - pt.y);
    if (dd < bd) { bd = dd; best = p; }
  }
  return best ? { pt: { x: best.x, y: best.y }, snapped: true } : { pt, snapped: false };
}

// Where the next point lands: Lock axes (or Shift) snaps to 45 degrees, Snap to points pulls onto points.
function resolvePoint(w, item, raw) {
  const tk = app.tk;
  const last = tk.draft[tk.draft.length - 1];
  const wants = tk.axisLock ? !app.mods.shift : app.mods.shift;
  const boxy = item.type === 'area' && tk.mode === 'box';
  let pt = raw;
  if (wants && last && !boxy && !(tk.arc && tk.arc.through)) pt = TK.snapToAngle(last, pt);
  const s = snapToPoints(w, winSD(w), pt);
  tk.snapHit = s.snapped ? s.pt : null;
  return s.pt;
}

function liveCursorPoint(w, item) {
  const p = cursorSheetPoint(w);
  return p ? resolvePoint(w, item, p) : null;
}

// "12"" / "1'-3"" / "3'" / a bare number (inches) -> feet, or null.
function parseLen(str) {
  const s = String(str || '').trim().replace(/[\u201C\u201D\u2033]/g, '"').replace(/[\u2018\u2019\u2032]/g, "'");
  if (!s) return null;
  let m = s.match(/^(\d+(?:\.\d+)?)\s*'\s*-?\s*(?:(\d+(?:\.\d+)?)\s*"?)?$/);
  if (m) return Number(m[1]) + (m[2] ? Number(m[2]) / 12 : 0);
  m = s.match(/^(\d+(?:\.\d+)?)\s*"?$/);
  if (m) return Number(m[1]) / 12;
  return null;
}

// Counts along a drawn line at a fixed spacing.
function spacedPoints(d, pts, spacingFt, ends) {
  const pxPerFt = (d.rs * 72) / d.feetPerInch;
  const step = spacingFt * pxPerFt;
  const seg = [];
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    const l = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    seg.push({ a: pts[i - 1], b: pts[i], l, s: total });
    total += l;
  }
  const at = (t) => {
    for (let i = 0; i < seg.length; i++) {
      const sg = seg[i];
      if (t <= sg.s + sg.l || i === seg.length - 1) {
        const f = sg.l ? (t - sg.s) / sg.l : 0;
        return { x: sg.a.x + (sg.b.x - sg.a.x) * f, y: sg.a.y + (sg.b.y - sg.a.y) * f };
      }
    }
    return pts[0];
  };
  const out = [];
  if (!(step > 0) || !(total > 0)) return out;
  if (ends) {
    for (let t = 0; t <= total + 1e-6 && out.length < 500; t += step) out.push(at(t));
    if (total - (out.length - 1) * step > step * 0.25) out.push(at(total));
  } else {
    const n = Math.max(1, Math.min(500, Math.round(total / step)));
    for (let i = 0; i < n; i++) out.push(at((total / n) * (i + 0.5)));
  }
  return out;
}

// ---------- take-off items ----------
const tkPid = () => dataState.project.id;

async function loadItems() {
  const { items } = await hgApi('GET', `/projects/${tkPid()}/take-off-items`);
  app.tk.items = items;
  app.tk.byId = new Map(items.map((i) => [i.id, i]));
  try { app.tk.assemblies = (await hgApi('GET', `/projects/${tkPid()}/take-off-assemblies`)).assemblies || []; } catch { app.tk.assemblies = app.tk.assemblies || []; }
  try { app.tk.folders = (await hgApi('GET', `/projects/${tkPid()}/take-off-folders`)).folders || []; } catch { app.tk.folders = app.tk.folders || []; }
  markAll();
}

// ---------- take-off folders (nest via parent_folder_id, like HammGrid) ----------
function folderKids(pid) { return (app.tk.folders || []).filter((f) => (f.parent_folder_id || null) === pid).sort((a, b) => a.name.localeCompare(b.name)); }
function folderOrder() {
  const out = [];
  const walk = (pid, path, depth) => { for (const f of folderKids(pid)) { const p = path ? `${path} / ${f.name}` : f.name; out.push({ f, path: p, depth }); walk(f.id, p, depth + 1); } };
  walk(null, '', 0);
  return out;
}
function folderPathName(id) { const e = folderOrder().find((x) => x.f.id === id); return e ? e.path : 'No folder'; }
function cycleFolder(cur) {
  const ids = [null, ...folderOrder().map((e) => e.f.id)];
  return ids[(ids.indexOf(cur ?? null) + 1) % ids.length];
}
function openFolderForm(w, f) {
  w.tmode = 'folder';
  w.fEditId = f ? f.id : null;
  w.fName = f ? f.name : '';
  w.fParent = f ? f.parent_folder_id || null : null;
  w.fConfirm = null;
  w.dirty = true;
  select(w);
}
async function saveFolder(w) {
  const name = (w.fName || '').trim();
  if (!name) { setStatus('Type a folder name first.'); return; }
  try {
    if (w.fEditId) await hgApi('PATCH', `/projects/${tkPid()}/take-off-folders/${w.fEditId}`, { name });
    else await hgApi('POST', `/projects/${tkPid()}/take-off-folders`, { name, parent_folder_id: w.fParent });
    await loadItems();
    w.tmode = 'list';
    setStatus(`Folder ${name} saved.`);
  } catch (err) { setStatus(`Could not save the folder: ${err.message}`); }
  markAll();
}
async function deleteFolder(w, cascade) {
  try {
    await hgApi('DELETE', `/projects/${tkPid()}/take-off-folders/${w.fEditId}${cascade ? '?cascade=true' : ''}`);
    if (cascade) { for (const d of sheetData.values()) d.instances = d.instances.filter((i) => app.tk.byId.has(i.item_id)); await reloadSheetInstances(); }
    await loadItems();
    w.tmode = 'list';
    setStatus('Folder deleted.');
  } catch (err) { setStatus(`Could not delete the folder: ${err.message}`); }
  markAll();
  markOverlays();
}
async function reloadSheetInstances() {
  for (const d of sheetData.values()) {
    if (!d.sheet.versionId) continue;
    try { d.instances = (await hgApi('GET', `/projects/${tkPid()}/sheets/${d.sheet.id}/take-off-instances`)).instances || []; } catch {}
  }
}

function pinSet(d) {
  let s = app.tk.pinned.get(d.key);
  if (!s) { s = new Set(); app.tk.pinned.set(d.key, s); }
  return s;
}

function openForm(w, type, item) {
  w.tmode = 'new';
  w.editId = item ? item.id : null;
  w.newType = item ? item.type : type || 'area';
  w.newName = item ? item.name : '';
  w.newColor = item ? item.color : TK.nextColor(app.tk.items.length);
  w.newShape = item && item.shape ? item.shape : 'square';
  w.newFolder = item ? item.folder_id || null : null;
  w.newFormula = item ? item.formula || '' : '';
  w.newLabel = item ? item.output_label || '' : '';
  const props = item ? itemProps(item) : [];
  for (let i = 0; i < 4; i++) {
    const p = props[i];
    w[`pn${i}`] = p ? p.name : '';
    w[`pv${i}`] = p ? (p.expr ? p.expr : String(p.value)) : '';
  }
  w.extraProps = props.slice(4);
  w.advanced = !!(item && (item.formula || props.length));
  w.dirty = true;
  select(w);
}

function editItem(item) {
  let tw = app.wins.find((x) => x.kind === 'takeoffs');
  if (!tw) { tw = addWin('takeoffs'); placeAround(tw, headFrame(), 60, 1.4, headFrame().pos.y); }
  openForm(tw, null, item);
  markAll();
}

async function submitItem(w) {
  const name = w.newName.trim();
  if (!name) { setStatus('Type a name first.'); return; }
  const props = [];
  for (let i = 0; i < 4; i++) {
    const pn = (w[`pn${i}`] || '').trim();
    const pv = (w[`pv${i}`] || '').trim();
    if (!pn && !pv) continue;
    if (!pn || !pv) { setStatus('Each property needs a name and a value.'); return; }
    props.push(/^-?\d*\.?\d+$/.test(pv) ? { name: pn, value: Number(pv) } : { name: pn, value: null, expr: pv });
  }
  props.push(...(w.extraProps || []));
  const body = { name, color: w.newColor, properties: props, formula: w.newFormula.trim(), output_label: w.newLabel.trim(), folder_id: w.newFolder || null };
  const editing = !!w.editId;
  try {
    let id = w.editId;
    if (editing) await hgApi('PATCH', `/projects/${tkPid()}/take-off-items/${id}`, body);
    else {
      const r = await hgApi('POST', `/projects/${tkPid()}/take-off-items`, { ...body, type: w.newType, shape: w.newType === 'count' ? w.newShape : undefined });
      id = r.item.id;
    }
    await loadItems();
    w.tmode = 'list';
    w.editId = null;
    w.newName = '';
    const a = activeWin();
    if (a) pinSet(winSD(a)).add(id);
    if (editing) { setStatus(`Saved ${name}.`); markOverlays(); } else armItem(id);
  } catch (err) {
    setStatus(`Could not save the item: ${err.message}`);
  }
}

async function loadTemplates(w) {
  try { w.templates = (await hgApi('GET', '/take-off-templates')).templates || []; } catch (err) { w.templates = []; setStatus(`Could not load templates: ${err.message}`); }
  w.dirty = true;
}

async function itemFromTemplate(w, t) {
  try {
    const r = await hgApi('POST', `/projects/${tkPid()}/take-off-items`, {
      name: t.name, type: t.type, color: t.color, shape: t.type === 'count' ? t.shape || 'square' : undefined,
      properties: itemProps(t), formula: t.formula || '', output_label: t.output_label || '',
    });
    await loadItems();
    const a = activeWin();
    if (a) pinSet(winSD(a)).add(r.item.id);
    w.tmode = 'list';
    armItem(r.item.id);
  } catch (err) {
    setStatus(`Could not use that template: ${err.message}`);
  }
}

function pullExisting(w, item) {
  const a = activeWin();
  if (a) pinSet(winSD(a)).add(item.id);
  app.tk.selItemId = item.id;
  w.tmode = 'list';
  w.dirty = true;
  markAll();
}

function toggleHide(id) {
  const h = app.tk.hidden;
  if (h.has(id)) h.delete(id); else h.add(id);
  markAll();
  markOverlays();
}

function askRemove(item, d) {
  const n = d.instances.filter((i) => i.item_id === item.id).length;
  app.tk.confirm = { text: `Remove ${n} "${item.name.slice(0, 16)}" from this sheet?`, fn: () => removeFromSheet(item, d) };
  markAll();
}

async function removeFromSheet(item, d) {
  try {
    await hgApi('DELETE', `/projects/${tkPid()}/sheets/${d.sheet.id}/take-off-instances?item_id=${item.id}`);
    d.instances = d.instances.filter((i) => i.item_id !== item.id);
    pinSet(d).delete(item.id);
    if (app.tk.armedId === item.id) stopTakeoff();
    app.tk.sel = null; app.tk.extra.clear();
    app.tk.selItemId = null;
    setStatus(`Removed ${item.name} from this sheet.`);
    loadItems().catch(() => {});
  } catch (err) { setStatus(`Could not remove: ${err.message}`); }
  markAll();
  markOverlays();
}

function askDelete(item) {
  app.tk.confirm = { text: `Delete "${item.name.slice(0, 16)}" from the whole project? Cannot be undone.`, fn: () => deleteItem(item) };
  markAll();
}

async function deleteItem(item) {
  try {
    await hgApi('DELETE', `/projects/${tkPid()}/take-off-items/${item.id}`);
    for (const d of sheetData.values()) d.instances = d.instances.filter((i) => i.item_id !== item.id);
    if (app.tk.armedId === item.id) stopTakeoff();
    app.tk.sel = null; app.tk.extra.clear();
    app.tk.selItemId = null;
    app.tk.undo = [];
    app.tk.redo = [];
    setStatus(`Deleted ${item.name}.`);
    await loadItems();
  } catch (err) { setStatus(`Could not delete: ${err.message}`); }
  markAll();
  markOverlays();
}

// ---------- arming, tracing, undo ----------
function armRaw(id) {
  const tk = app.tk;
  commitIfValid();
  if (tk.armedId !== id) tk.omit = null;
  if (tk.boxTool === 'assembly' || tk.boxTool === 'markup') { tk.boxTool = null; tk.assembly = null; tk.mk.tool = null; tk.boxStart = null; }
  tk.armedId = id;
  tk.selItemId = null;
  tk.sel = null; app.tk.extra.clear();
  tk.draft = [];
  tk.arc = null;
  tk.draftWin = null;
  tk.mode = 'points';
  tk.subInto = null;
  tk.contInto = null;
  tk.confirm = null;
  tk.boxTool = null;
  tk.boxStart = null;
}

function armItem(id) {
  const tk = app.tk;
  { const aw = activeWin(); if (aw && winSheet(aw).doc) { setStatus('Take-offs are for drawings. Open a drawing first.'); return; } }
  if (tk.armedId === id) { stopTakeoff(); return; }
  armRaw(id);
  const it = tk.byId.get(id);
  const hint = { count: 'click each one (Spaced line places them along a line).', linear: 'two clicks, A for an arc.', perimeter: 'click points, Enter to finish, A for an arc.', area: 'click points, Enter to finish, A arc, B box.' }[it.type];
  setStatus(`Started ${it.name}: ${hint}`);
  markAll();
  markOverlays();
}

function commitIfValid() {
  const tk = app.tk;
  const it = tk.armedId ? tk.byId.get(tk.armedId) : null;
  if (it) {
    const need = tk.subInto || it.type === 'area' ? 3 : 2;
    const fresh = tk.contInto ? tk.draft.length > tk.contSeed : true;
    if ((it.type !== 'count' || tk.spaced) && tk.draft.length >= need && fresh) finishDraft();
  }
  tk.draft = [];
  tk.arc = null;
}

function stopTakeoff() {
  commitIfValid();
  const tk = app.tk;
  tk.armedId = null;
  tk.draftWin = null;
  tk.subInto = null;
  tk.contInto = null;
  setStatus('Stopped.');
  markAll();
  markOverlays();
}

function cancelTrace() {
  const tk = app.tk;
  if (tk.arc) { tk.arc = null; markOverlays(); return; }
  if (tk.draft.length) { tk.draft = []; tk.contInto = null; markOverlays(); return; }
  if (tk.armedId) { tk.armedId = null; tk.subInto = null; tk.contInto = null; setStatus('Stopped.'); markAll(); markOverlays(); }
}

function startArc() {
  const tk = app.tk;
  const it = tk.armedId ? tk.byId.get(tk.armedId) : null;
  if (!it || it.type === 'count' || !tk.draft.length) { setStatus('Place a first point, then press Arc.'); return; }
  if (it.type === 'area' && tk.mode === 'box') return;
  tk.arc = { through: null };
  setStatus('Arc: click a point on the curve, then click where it ends.');
  markAll();
}

// Backspace / the Undo button: one step back in the trace, else undo the last change.
function undoStep() {
  const tk = app.tk;
  if (tk.arc) { if (tk.arc.through) tk.arc.through = null; else tk.arc = null; markAll(); markOverlays(); return; }
  if (tk.draft.length > (tk.contInto ? tk.contSeed : 0)) { tk.draft.pop(); markOverlays(); return; }
  undoLast();
}

const joinInst = (inst, item) => ({ ...inst, item_name: item.name, item_color: item.color, item_type: item.type, item_shape: item.shape });

function pushUndo(entry) { app.tk.undo.push(entry); app.tk.redo = []; }

function placedEntry(d, ids) {
  return {
    undo: async () => { for (const id of ids) await hgApi('DELETE', `/take-off-instances/${id}`); d.instances = d.instances.filter((i) => !ids.includes(i.id)); },
    redo: async () => {
      for (const id of ids) {
        const r = await hgApi('POST', `/take-off-instances/${id}/restore`);
        d.instances.push(joinInst(r.instance, app.tk.byId.get(r.instance.item_id) || {}));
      }
    },
  };
}

function deletedEntry(d, id) { const e = placedEntry(d, Array.isArray(id) ? id : [id]); return { undo: e.redo, redo: e.undo }; }

async function setGeom(inst, g) {
  await hgApi('PATCH', `/take-off-instances/${inst.id}`, { geometry: g.geometry, quantity: g.quantity, perimeter: g.perimeter });
  inst.geometry = g.geometry;
  inst.quantity = g.quantity;
  inst.perimeter = g.perimeter;
}

async function runHistory(from, to, verb) {
  const tk = app.tk;
  const e = tk[from].pop();
  if (!e) { setStatus(`Nothing to ${verb}.`); return; }
  try {
    await (from === 'undo' ? e.undo() : e.redo());
    tk[to].push(e);
    tk.sel = null; app.tk.extra.clear();
    setStatus(`${verb[0].toUpperCase()}${verb.slice(1)} done.`);
    loadItems().catch(() => {});
  } catch (err) {
    setStatus(`Could not ${verb}: ${err.message}`);
  }
  markAll();
  markOverlays();
}
const undoLast = () => runHistory('undo', 'redo', 'undo');
const redoLast = () => runHistory('redo', 'undo', 'redo');

async function postInstance(d, item, geometry, quantity, perimeter, batch) {
  try {
    const { instance } = await hgApi('POST', `/projects/${tkPid()}/sheets/${d.sheet.id}/take-off-instances`, {
      item_id: item.id, geometry, quantity, perimeter,
    });
    d.instances.push(joinInst({ ...instance, geometry }, item));
    if (!batch) {
      pushUndo(placedEntry(d, [instance.id]));
      setStatus(`Placed ${fmtItemQty(item, quantity)} of ${item.name}.`);
      loadItems().catch(() => {});
    }
    markOverlays();
    return instance;
  } catch (err) {
    setStatus(`Could not save: ${err.message}`);
    return null;
  }
}

async function patchShape(d, inst, geometry, quantity, perimeter, msg) {
  const prev = { geometry: inst.geometry, quantity: inst.quantity, perimeter: inst.perimeter };
  const next = { geometry, quantity, perimeter };
  try {
    await setGeom(inst, next);
    pushUndo({ undo: () => setGeom(inst, prev), redo: () => setGeom(inst, next) });
    setStatus(msg);
    loadItems().catch(() => {});
  } catch (err) { setStatus(`Could not save: ${err.message}`); }
  markAll();
  markOverlays();
}

async function placeSpaced(w, d, item, pts) {
  const sp = parseLen(w.spacing);
  const ids = [];
  const pos = spacedPoints(d, pts, sp, app.tk.spacedEnds);
  for (const p of pos) {
    const inst = await postInstance(d, item, { points: [p] }, 1, null, true);
    if (inst) ids.push(inst.id);
  }
  if (ids.length) {
    pushUndo(placedEntry(d, ids));
    setStatus(`Placed ${ids.length} ${item.name} along the line.`);
    loadItems().catch(() => {});
  }
  markAll();
  markOverlays();
}

function finishDraft() {
  const tk = app.tk;
  const w = tk.draftWin;
  const item = tk.armedId ? tk.byId.get(tk.armedId) : null;
  if (!w || !item || !tk.draft.length) return;
  const pts = tk.draft;
  const d = winSD(w);
  const ctx = ctxFor(d);
  const spaced = item.type === 'count' && tk.spaced;
  const need = tk.subInto || item.type === 'area' ? 3 : 2;
  if (pts.length < need) { setStatus('Not enough points yet.'); return; }
  if (spaced && !(parseLen(w.spacing) > 0)) { setStatus('Type a spacing first (12" or 1\'-3").'); return; }
  tk.draft = [];
  tk.arc = null;
  if (tk.subInto) {
    const inst = d.instances.find((i) => i.id === tk.subInto);
    if (!inst) { tk.subInto = null; return; }
    const holes = [...(inst.geometry.holes || []), pts];
    const qty = TK.netAreaFeet(ctx, inst.geometry.points, holes);
    patchShape(d, inst, { points: inst.geometry.points, holes }, qty > 0 ? qty : inst.quantity, inst.perimeter, 'Subtracted that area.');
    return;
  }
  if (tk.contInto) {
    const inst = d.instances.find((i) => i.id === tk.contInto);
    tk.contInto = null;
    if (!inst) return;
    const holes = inst.geometry.holes;
    const geom = holes && holes.length ? { points: pts, holes } : { points: pts };
    const qty = item.type === 'area' ? TK.netAreaFeet(ctx, pts, holes || []) : TK.polylineLengthFeet(ctx, pts);
    const per = item.type === 'area' ? TK.polygonPerimeterFeet(ctx, pts) : inst.perimeter;
    patchShape(d, inst, geom, qty, per, 'Extended that shape.');
    return;
  }
  if (spaced) { placeSpaced(w, d, item, pts); return; }
  let quantity;
  let perimeter = null;
  if (item.type === 'area') { quantity = TK.netAreaFeet(ctx, pts, []); perimeter = TK.polygonPerimeterFeet(ctx, pts); } else quantity = TK.polylineLengthFeet(ctx, pts);
  if (!(quantity > 0)) { setStatus('That has no size, dropped.'); markOverlays(); return; }
  if (item.type === 'area' && tk.omit) {
    omitHoles(d, pts).then((holes) => {
      const net = holes.length ? TK.netAreaFeet(ctx, pts, holes) : quantity;
      if (holes.length) setStatus(`Omitted ${(quantity - net).toFixed(1)} SF (${holes.length} area${holes.length === 1 ? '' : 's'}).`);
      return postInstance(d, item, holes.length ? { points: pts, holes } : { points: pts }, net, perimeter);
    });
  } else postInstance(d, item, { points: pts }, quantity, perimeter);
  markOverlays();
}

// Omit: parts of a new area that overlap chosen existing areas become holes (HammGrid's own
// takeoffOmit.js + polygon-clipping, loaded on first use).
async function omitHoles(d, pts) {
  const om = app.tk.omit;
  const geoms = d.instances.filter((i) => i.item_type === 'area' && (om.all || om.ids.has(i.item_id))).map((i) => i.geometry);
  if (!geoms.length) return [];
  try {
    const { computeOmitHoles } = await import('/vendor/takeoffOmit.js');
    return computeOmitHoles(pts, geoms);
  } catch (err) { setStatus(`Omit failed, placed without cutting anything out: ${err.message}`); return []; }
}
function openOmit() {
  let tw = app.wins.find((x) => x.kind === 'takeoffs');
  if (!tw) { tw = addWin('takeoffs'); placeAround(tw, headFrame(), 60, 1.4, headFrame().pos.y); }
  tw.tmode = 'omit';
  tw.scroll = 0;
  tw.dirty = true;
  markAll();
}

// A click inside the drawing area while an item is started.
function paneClick(w) {
  const tk = app.tk;
  if (tk.boxTool) { boxClick(w); return; }
  const item = tk.armedId ? tk.byId.get(tk.armedId) : null;
  const d = winSD(w);
  if (!item || d.state !== 'ready' || !w.view) return;
  if (!d.feetPerInch) { w.scaleMenu = true; w.dirty = true; setStatus('Pick this sheet\'s scale first.'); return; }
  if (tk.draft.length && tk.draftWin !== w) { setStatus('Finish or cancel the trace on the other drawing first (Esc).'); return; }
  const raw = cursorSheetPoint(w);
  if (!raw) return;
  const pt = resolvePoint(w, item, raw);
  const last = tk.draft[tk.draft.length - 1];
  if (item.type === 'count' && !tk.spaced) {
    postInstance(d, item, { points: [pt] }, 1, null);
    return;
  }
  tk.draftWin = w;
  if (item.type === 'count') { // spaced line: two clicks, or keep clicking when Continuous is on
    tk.draft.push(pt);
    markOverlays();
    if (!tk.spacedCont && tk.draft.length === 2) finishDraft();
    return;
  }
  if (tk.arc) {
    if (!tk.arc.through) { tk.arc.through = pt; markOverlays(); return; }
    const arc = TK.arcPointsThrough(last, tk.arc.through, pt);
    tk.arc = null;
    tk.draft.push(...arc);
    markOverlays();
    if (item.type === 'linear' && !tk.contInto) finishDraft();
    return;
  }
  if (item.type === 'area' && tk.mode === 'box') {
    if (!tk.draft.length) { tk.draft = [pt]; markOverlays(); return; }
    tk.draft = TK.boxCorners(tk.draft[0], pt);
    finishDraft();
    return;
  }
  if (item.type === 'linear' && !tk.contInto) {
    tk.draft.push(pt);
    markOverlays();
    if (tk.draft.length === 2) finishDraft();
    return;
  }
  // perimeter, area and continued shapes: clicking back on the last point (or double-clicking) finishes
  const now = performance.now();
  if (tk.draft.length >= (item.type === 'area' ? 3 : 2) && (!tk.contInto || tk.draft.length > tk.contSeed)) {
    const near = Math.hypot(pt.x - last.x, pt.y - last.y) < 16 / w.view.zoom;
    const dbl = now - tk.lastClick < 400 && Math.hypot(pt.x - last.x, pt.y - last.y) < 80 / w.view.zoom;
    if (near || dbl) { finishDraft(); return; }
  }
  tk.lastClick = now;
  tk.draft.push(pt);
  markOverlays();
}

// ---------- selecting shapes: continue, subtract, delete ----------
function selectAt(w) {
  const d = winSD(w);
  const pt = cursorSheetPoint(w);
  if (!pt || !w.view) return;
  const inst = hitInstance(w, d, pt);
  const tk = app.tk;
  if (inst && app.mods.shift && tk.sel && tk.sel.d === d) {
    // Shift+click: add or remove a shape from the multi-selection.
    if (inst.id === tk.sel.id) {
      const nxt = [...tk.extra][0];
      if (nxt !== undefined) { tk.extra.delete(nxt); tk.sel = { id: nxt, d, w }; } else tk.sel = null; app.tk.extra.clear();
    } else if (tk.extra.has(inst.id)) tk.extra.delete(inst.id);
    else tk.extra.add(inst.id);
    setStatus(`${tk.sel ? 1 + tk.extra.size : 0} shape(s) selected. Delete removes them all.`);
    markAll();
    markOverlays();
    return;
  }
  tk.extra.clear();
  tk.sel = inst ? { id: inst.id, d, w } : null;
  if (inst) app.tk.selItemId = null;
  else {
    const fl = hitFlag(d, pt);
    const mk = fl ? null : hitMarkup(w, d, pt);
    const again = mk && tk.mkSel === mk.id && mk.type !== 'photo' && mk.linked_document_id;
    tk.mkSel = mk ? mk.id : null;
    if (again) { openLinkedDoc(w, mk); markAll(); markOverlays(); return; }
    if (fl) { openFlagForm(findFlagsWin(), fl); setStatus('Flag selected. Edit it in the Flags window.'); }
    else if (mk) { app.tk.flagSel = null; if (mk.type === 'photo') openPhotoViewer(mk); else setStatus(`${mk.type} markup selected${mk.linked_document_id ? ' (linked to a document: click it again to open)' : ''}. Delete removes it; Take-offs > Markups publishes it.`); }
    else {
      app.tk.flagSel = null;
      const lk = hitLink(d, pt);
      if (lk) openLink(w, lk);
    }
  }
  markAll();
  markOverlays();
}

function selectedShape() {
  const s = app.tk.sel;
  if (!s) return null;
  const inst = s.d.instances.find((i) => i.id === s.id);
  return inst ? { inst, d: s.d, w: s.w } : null;
}

function startContinue() {
  const s = selectedShape();
  if (!s || s.inst.item_type === 'count') return;
  armRaw(s.inst.item_id);
  const tk = app.tk;
  tk.contInto = s.inst.id;
  tk.draft = s.inst.geometry.points.map((p) => ({ ...p }));
  tk.contSeed = tk.draft.length;
  tk.draftWin = s.w;
  setStatus('Continuing: click more points, Enter to finish.');
  markAll();
  markOverlays();
}

function startSubtract() {
  const s = selectedShape();
  if (!s || s.inst.item_type !== 'area') return;
  armRaw(s.inst.item_id);
  const tk = app.tk;
  tk.subInto = s.inst.id;
  tk.draftWin = s.w;
  setStatus('Subtracting: trace the opening (B for a box), Enter to finish, Stop when done.');
  markAll();
  markOverlays();
}

async function deleteSel() {
  const s = selectedShape();
  if (!s) return;
  const ids = [s.inst.id, ...[...app.tk.extra].filter((id) => s.d.instances.some((i) => i.id === id))];
  try {
    for (const id of ids) await hgApi('DELETE', `/take-off-instances/${id}`);
    s.d.instances = s.d.instances.filter((i) => !ids.includes(i.id));
    pushUndo(deletedEntry(s.d, ids));
    app.tk.sel = null; app.tk.extra.clear();
    app.tk.extra.clear();
    setStatus(ids.length > 1 ? `Deleted ${ids.length} shapes (Ctrl+Z brings them back).` : 'Deleted that shape (Ctrl+Z brings it back).');
    loadItems().catch(() => {});
  } catch (err) { setStatus(`Could not delete: ${err.message}`); }
  markAll();
  markOverlays();
}

// Take-off keys: Enter finish, Esc cancel, Backspace step back, A arc, B/P box or points,
// Ctrl+Z undo, Ctrl+Y redo, Delete removes the selected shape.
function takeoffKey(e) {
  const tk = app.tk;
  if (dataState.mode !== 'real') return false;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (e.ctrlKey && k === 'z' && !e.shiftKey) { undoLast(); return true; }
  if (e.ctrlKey && (k === 'y' || (k === 'z' && e.shiftKey))) { redoLast(); return true; }
  if (k === 'Delete' && tk.sel && !tk.armedId) { deleteSel(); return true; }
  if (k === 'Delete' && tk.mkSel && !tk.armedId) { deleteMarkup(); return true; }
  if (k === 'Escape' && !tk.armedId && (tk.sel || tk.selItemId || tk.confirm)) { tk.sel = null; app.tk.extra.clear(); tk.selItemId = null; tk.confirm = null; markAll(); markOverlays(); return true; }
  if (!e.ctrlKey && !e.altKey && !e.metaKey) {
    if (k === 'f') { setBoxTool('flag'); return true; }
    if (k === 'p' && !tk.armedId && app.cursor.win && app.cursor.win.kind === 'drawings' && app.cursor.paneMode) { setBoxTool('pop'); return true; }
    if (k === 'Escape' && tk.boxTool) { tk.mk.tool = null; tk.boxTool = null; tk.boxStart = null; tk.assembly = null; setStatus('Stopped.'); markAll(); markOverlays(); return true; }
  }
  if (!tk.armedId) return false;
  const it = tk.byId.get(tk.armedId);
  if (e.ctrlKey || e.altKey || e.metaKey) return false;
  switch (k) {
    case 'Enter': finishDraft(); return true;
    case 'Escape': cancelTrace(); return true;
    case 'Backspace': undoStep(); return true;
    case 'a': startArc(); return true;
    case 'b': if (it.type === 'area') { tk.mode = 'box'; tk.draft = []; markAll(); markOverlays(); return true; } return false;
    case 'p': if (it.type === 'area') { tk.mode = 'points'; tk.draft = []; markAll(); markOverlays(); return true; } return false;
    default: return false;
  }
}

function focusField(w, field) {
  app.textFocus = { win: w, field };
  w.dirty = true;
  setStatus('Typing. Enter or Esc to finish.');
}

// ---------- box tools: Flag and Pop out (floating pane) ----------
function setBoxTool(name) {
  const tk = app.tk;
  if (tk.boxTool === name) name = null;
  if (name && tk.armedId) stopTakeoff();
  tk.boxTool = name;
  tk.mk.tool = null;
  tk.assembly = null;
  tk.boxStart = null;
  tk.sel = null; app.tk.extra.clear();
  setStatus(name === 'flag' ? 'Flag: click one corner, then the opposite corner (Esc cancels).' : name === 'pop' ? 'Pop out: click one corner, then the opposite corner of the part to float (Esc cancels).' : 'Stopped.');
  markAll();
  markOverlays();
}

function boxClick(w) {
  const tk = app.tk;
  const d = winSD(w);
  if (d.state !== 'ready' || !w.view) return;
  const pt = cursorSheetPoint(w);
  if (!pt) return;
  if (tk.boxTool === 'markup') { markupClick(w, d, pt); return; }
  if (!tk.boxStart || tk.boxStart.w !== w) { tk.boxStart = { w, pt }; setStatus('Now click the opposite corner.'); markOverlays(); return; }
  const a = tk.boxStart.pt;
  tk.boxStart = null;
  const bw = Math.abs(pt.x - a.x);
  const bh = Math.abs(pt.y - a.y);
  if (bw < 20 || bh < 20) { setStatus('Too small, dropped.'); markOverlays(); return; }
  const box = { x: Math.min(a.x, pt.x) / d.W, y: Math.min(a.y, pt.y) / d.H, w: bw / d.W, h: bh / d.H };
  const tool = tk.boxTool;
  if (tool === 'assembly') {
    tk.boxStart = null;
    markOverlays();
    placeAssembly(d, tk.assembly, Math.min(a.x, pt.x), Math.max(a.x, pt.x), Math.min(a.y, pt.y), Math.max(a.y, pt.y));
    return;
  }
  tk.boxTool = null;
  markAll();
  markOverlays();
  if (tool === 'pop') popOut(w, box); else createFlag(w, d, box);
}

// Fit a box (fractions of the sheet) into a drawing window's view.
function focusBox(w, d, b, pad, maxMul) {
  const bw = Math.max(b.w * d.W, 1);
  const bh = Math.max(b.h * d.H, 1);
  const fit = Math.min(w.cw / d.W, PANE_H / d.H) * 0.98;
  const zoom = Math.min(Math.min(w.cw / (bw * pad), PANE_H / (bh * pad)), fit * maxMul);
  w.view = { cx: (b.x + b.w / 2) * d.W, cy: (b.y + b.h / 2) * d.H, zoom, fit };
  w.overDirty = true;
}

function popOut(w, box) {
  const d = winSD(w);
  const n = app.wins.filter((x) => x.floating).length;
  const nw = addWin('drawings', { sheet: w.sheetIdx, width: 1.2 });
  nw.docView = w.docView || null;
  nw.floating = true;
  nw.label = `${d.sheet.number} detail ${n + 1}`;
  nw.box = box;
  nw.gotoBox = box;
  const f = headFrame();
  placeAround(nw, f, 38 - 16 * (n % 5), 1.5, f.pos.y + 0.05);
  setStatus(`Popped out ${nw.label}. It has its own pan and zoom, and you can take off in it.`);
  markAll();
}

// ---------- markups: line, arrow, rectangle, cloud, text and photo pins (HammGrid's own markups) ----------
const MK_TOOLS = [['multiselect', 'Select several'], ['link', 'Link to sheet'], ['line', 'Line'], ['arrow', 'Arrow'], ['rect', 'Rectangle'], ['cloud-small', 'Cloud'], ['cloud-large', 'Big cloud'], ['text', 'Text'], ['textbox', 'Text box'], ['photo', 'Photo pin']];
const MK_COLORS = ['#e11d48', '#2563eb', '#16a34a', '#eab308', '#f97316', '#111827', '#ffffff'];
const CLOUD_BUMP = { 'cloud-small': 14, 'cloud-large': 30 };
const PHOTO_COLORS = { empty: '#e11d48', linked: '#2563eb' };

async function loadMarkupsFor(d) {
  try {
    if (d.sheet.doc) return ((await hgApi('GET', `/documents/${d.sheet.docId}/markups`)).markups || []).filter((m) => m.type !== 'flag' && (m.geometry.page || 1) === d.sheet.page);
    return ((await hgApi('GET', `/sheets/${d.sheet.id}/markups`)).markups || []).filter((m) => m.type !== 'flag');
  } catch (e) { return []; }
}
async function reloadMarkups(d) {
  d.markups = await loadMarkupsFor(d);
  markAll();
  markOverlays();
}

function armMarkup(tool) {
  const tk = app.tk;
  if (tk.mk.tool === tool && tk.boxTool === 'markup') { stopMarkup(); return; }
  if ((tool === 'text' || tool === 'textbox') && !(tk.mk.text || '').trim()) { setStatus('Type the text in the box first, then pick Text and click where it goes.'); return; }
  if (tool === 'link') { const aw = activeWin(); if (aw && winSheet(aw).doc) { setStatus('Sheet links go on drawings, not documents.'); return; } }
  if (tk.armedId) stopTakeoff();
  tk.assembly = null;
  tk.boxTool = 'markup';
  tk.mk.tool = tool;
  tk.boxStart = null;
  tk.sel = null; tk.extra.clear();
  if (tool !== 'multiselect') tk.mkMulti.clear();
  tk.mk.pendingLink = null;
  setStatus(tool === 'multiselect' ? 'Select several: click markups to add or remove them, then Publish or Delete in Take-offs > Markups.' : tool === 'text' ? 'Text: click where it goes (Esc stops).' : tool === 'photo' ? 'Photo pin: click the spot, then click the way the camera faces (Esc stops).' : `${MK_TOOLS.find((t) => t[0] === tool)[1]}: click two points (Esc stops).`);
  markAll();
  markOverlays();
}
function stopMarkup() {
  const tk = app.tk;
  tk.mk.tool = null;
  if (tk.boxTool === 'markup') tk.boxTool = null;
  tk.boxStart = null;
  setStatus('Stopped.');
  markAll();
  markOverlays();
}

const mkBase = (d) => (d.sheet.doc ? `/documents/${d.sheet.docId}/markups` : `/sheets/${d.sheet.id}/markups`);
const stampPage = (d, g) => (d.sheet.doc ? { ...g, page: d.sheet.page } : g);

async function createMarkup(d, type, geometry, style) {
  try {
    const r = await hgApi('POST', mkBase(d), { type, geometry: stampPage(d, geometry), style });
    await reloadMarkups(d);
    app.tk.mkSel = r.markup.id;
    setStatus(`${type === 'photo' ? 'Photo pin' : type} placed (private to you; publish it from Take-offs > Markups). Click another spot or press Esc.`);
  } catch (err) { setStatus(`Could not place it: ${err.message}`); }
}

function markupClick(w, d, pt) {
  const tk = app.tk;
  const tool = tk.mk.tool;
  const style = { color: tk.mk.color, strokeWidth: 2 };
  if (tool === 'multiselect') {
    const hit = hitMarkup(w, d, pt);
    if (hit) { if (tk.mkMulti.has(hit.id)) tk.mkMulti.delete(hit.id); else tk.mkMulti.add(hit.id); tk.mkSel = null; setStatus(`${tk.mkMulti.size} markup(s) selected.`); markAll(); markOverlays(); }
    return;
  }
  if (tool === 'text') {
    const text = (tk.mk.text || '').trim();
    if (!text) { setStatus('Type the text in Take-offs > Markups first.'); return; }
    createMarkup(d, 'text', { x: pt.x / d.W, y: pt.y / d.H, text }, { color: tk.mk.color, fontSize: 20 });
    return;
  }
  if (!tk.boxStart || tk.boxStart.w !== w) { tk.boxStart = { w, pt }; setStatus(tool === 'photo' ? 'Now click the direction the camera faces.' : 'Now click the second point.'); markOverlays(); return; }
  const a = tk.boxStart.pt;
  tk.boxStart = null;
  markOverlays();
  if (tool === 'line' || tool === 'arrow') {
    if (Math.hypot(pt.x - a.x, pt.y - a.y) < 10) { setStatus('Too short, dropped.'); return; }
    createMarkup(d, tool, { x1: a.x / d.W, y1: a.y / d.H, x2: pt.x / d.W, y2: pt.y / d.H }, style);
  } else if (tool === 'photo') {
    const dx = pt.x - a.x, dy = pt.y - a.y;
    let deg = Math.hypot(dx, dy) < 4 ? 0 : (Math.atan2(dx, -dy) * 180) / Math.PI;
    if (deg < 0) deg += 360;
    createMarkup(d, 'photo', { x: a.x / d.W, y: a.y / d.H, direction: deg }, { color: PHOTO_COLORS.empty, strokeWidth: 2 });
  } else {
    const bw = Math.abs(pt.x - a.x), bh = Math.abs(pt.y - a.y);
    if (bw < 10 || bh < 10) { setStatus('Too small, dropped.'); return; }
    const geom = { x: Math.min(a.x, pt.x) / d.W, y: Math.min(a.y, pt.y) / d.H, w: bw / d.W, h: bh / d.H };
    if (tool === 'link') {
      tk.mk.pendingLink = { d, rect: geom };
      const tw = app.wins.find((x) => x.kind === 'takeoffs');
      if (tw) { tw.tmode = 'markups'; tw.mkTab = 'markups'; tw.linkSearch = ''; tw.scroll = 0; tw.dirty = true; }
      setStatus('Now pick the drawing this link opens (Take-offs > Markups).');
      markAll();
      markOverlays();
      return;
    }
    if (tool === 'pin') { savePin(w, d, geom); return; }
    if (tool === 'rect') createMarkup(d, 'rect', geom, style);
    else if (tool === 'textbox') createMarkup(d, 'text', { ...geom, text: (tk.mk.text || '').trim() }, { color: tk.mk.color, strokeWidth: 2 });
    else createMarkup(d, 'cloud', geom, { ...style, bumpSize: CLOUD_BUMP[tool] });
  }
}

const mkSelected = (d) => (d.markups || []).find((m) => m.id === app.tk.mkSel) || null;

async function deleteMarkup() {
  const w = activeWin();
  const d = w ? winSD(w) : null;
  const m = d ? mkSelected(d) : null;
  if (!m) return;
  try {
    await hgApi('DELETE', `/markups/${m.id}`);
    app.tk.mkSel = null;
    await reloadMarkups(d);
    setStatus('Markup deleted.');
  } catch (err) { setStatus(`Could not delete: ${err.message}`); }
}
async function setMarkupVisibility(m, d, vis) {
  try { await hgApi('PATCH', `/markups/${m.id}`, { visibility: vis }); await reloadMarkups(d); setStatus(vis === 'published' ? 'Markup published (everyone sees it).' : 'Markup is private again.'); } catch (err) { setStatus(`Could not change it: ${err.message}`); }
}

function cloudPts(x, y, w, h, bump) {
  const per = 2 * (Math.max(w, 1) + Math.max(h, 1));
  const n = Math.max(4, Math.round(per / bump));
  const at = (dd) => (dd <= w ? { x: x + dd, y } : dd <= w + h ? { x: x + w, y: y + dd - w } : dd <= 2 * w + h ? { x: x + w - (dd - w - h), y: y + h } : { x, y: y + h - (dd - 2 * w - h) });
  const pts = [];
  for (let i = 0; i <= n; i++) pts.push(at((per * i) / n));
  return pts;
}

function wrapText(c, text, maxW) {
  const lines = [];
  for (const para of String(text || '').split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const t = line ? `${line} ${word}` : word;
      if (c.measureText(t).width <= maxW || !line) line = t; else { lines.push(line); line = word; }
    }
    lines.push(line);
  }
  return lines;
}

function drawMarkupsOverlay(w, d, c, k, P) {
  drawLinksOverlay(w, d, c, P);
  if (app.tk.mk.pendingLink && app.tk.mk.pendingLink.d === d) {
    const r = app.tk.mk.pendingLink.rect;
    const [x0, y0] = P({ x: r.x * d.W, y: r.y * d.H });
    const [x1, y1] = P({ x: (r.x + r.w) * d.W, y: (r.y + r.h) * d.H });
    c.save(); c.strokeStyle = '#14b8a6'; c.lineWidth = 5; c.setLineDash([10, 6]); c.strokeRect(x0, y0, x1 - x0, y1 - y0); c.restore();
  }
  const zoom = w.view.zoom * k; // overlay px per sheet unit
  const sel = app.tk.mkSel;
  for (const m of d.markups || []) {
    const g = m.geometry || {};
    const col = (m.style && m.style.color) || '#e11d48';
    const lw = Math.max(3, ((m.style && m.style.strokeWidth) || 2) * 1.6);
    c.save();
    c.globalAlpha = m.visibility === 'published' ? 1 : 0.8;
    c.strokeStyle = col;
    c.fillStyle = col;
    c.lineWidth = lw;
    if (m.type === 'line' || m.type === 'arrow') {
      const [x1, y1] = P({ x: g.x1 * d.W, y: g.y1 * d.H });
      const [x2, y2] = P({ x: g.x2 * d.W, y: g.y2 * d.H });
      if (m.id === sel) { c.save(); c.strokeStyle = '#fff'; c.lineWidth = lw + 8; c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2, y2); c.stroke(); c.restore(); }
      c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2, y2); c.stroke();
      if (m.type === 'arrow') {
        const a = Math.atan2(y2 - y1, x2 - x1), hl = 22;
        c.beginPath(); c.moveTo(x2, y2); c.lineTo(x2 - hl * Math.cos(a - 0.4), y2 - hl * Math.sin(a - 0.4)); c.lineTo(x2 - hl * Math.cos(a + 0.4), y2 - hl * Math.sin(a + 0.4)); c.closePath(); c.fill();
      }
    } else if (m.type === 'rect' || m.type === 'cloud') {
      const [x0, y0] = P({ x: g.x * d.W, y: g.y * d.H });
      const [x1, y1] = P({ x: (g.x + g.w) * d.W, y: (g.y + g.h) * d.H });
      const trace = () => {
        if (m.type === 'rect') { c.beginPath(); c.rect(x0, y0, x1 - x0, y1 - y0); return; }
        const bump = (m.style && m.style.bumpSize) || 14;
        const pts = cloudPts(g.x * d.W, g.y * d.H, g.w * d.W, g.h * d.H, bump);
        const cx = (g.x + g.w / 2) * d.W, cy = (g.y + g.h / 2) * d.H;
        c.beginPath();
        pts.forEach((p, i) => {
          const [px, py] = P(p);
          if (!i) { c.moveTo(px, py); return; }
          const q = pts[i - 1], mx = (p.x + q.x) / 2, my = (p.y + q.y) / 2;
          const nx = mx - cx, ny = my - cy, len = Math.hypot(nx, ny) || 1;
          const [qx, qy] = P({ x: mx + (nx / len) * bump * 0.5, y: my + (ny / len) * bump * 0.5 });
          c.quadraticCurveTo(qx, qy, px, py);
        });
        c.closePath();
      };
      if (m.id === sel) { c.save(); c.strokeStyle = '#fff'; c.lineWidth = lw + 8; trace(); c.stroke(); c.restore(); }
      trace(); c.stroke();
    } else if (m.type === 'text') {
      const [x, y] = P({ x: g.x * d.W, y: g.y * d.H });
      const fs = Math.max(10, ((m.style && m.style.fontSize) || 20) * zoom * 0.9);
      if (g.w > 0 && g.h > 0) {
        const [x1, y1] = P({ x: (g.x + g.w) * d.W, y: (g.y + g.h) * d.H });
        c.fillStyle = 'rgba(255,255,255,0.85)';
        c.fillRect(x, y, x1 - x, y1 - y);
        c.strokeRect(x, y, x1 - x, y1 - y);
        let f = Math.min(fs, (y1 - y) * 0.8), lines;
        for (; f > 8; f -= 2) { c.font = `${f}px Arial`; lines = wrapText(c, g.text, x1 - x - 14); if (lines.length * f * 1.25 <= y1 - y - 8) break; }
        c.font = `${f}px Arial`; lines = wrapText(c, g.text, x1 - x - 14);
        c.fillStyle = col;
        lines.forEach((ln, i) => c.fillText(ln, x + 7, y + 4 + f * (1.05 + i * 1.25)));
      } else {
        c.font = `${fs}px Arial`;
        const lines = String(g.text || '').split('\n');
        if (m.id === sel) { c.fillStyle = 'rgba(255,255,255,0.5)'; c.fillRect(x - 4, y - fs, Math.max(...lines.map((l) => c.measureText(l).width)) + 8, lines.length * fs * 1.2 + 8); c.fillStyle = col; }
        lines.forEach((ln, i) => c.fillText(ln, x, y + i * fs * 1.2));
      }
    } else if (m.type === 'photo') {
      const [x, y] = P({ x: g.x * d.W, y: g.y * d.H });
      const pc = m.linked_document_id ? PHOTO_COLORS.linked : PHOTO_COLORS.empty;
      const dir = ((g.direction || 0) * Math.PI) / 180, L = 36, sp = (24 * Math.PI) / 180;
      c.globalAlpha *= 0.4;
      c.fillStyle = pc;
      c.beginPath(); c.moveTo(x, y); c.lineTo(x + L * Math.sin(dir - sp), y - L * Math.cos(dir - sp)); c.lineTo(x + L * Math.sin(dir + sp), y - L * Math.cos(dir + sp)); c.closePath(); c.fill();
      c.globalAlpha = m.visibility === 'published' ? 1 : 0.85;
      c.beginPath(); c.arc(x, y, 12, 0, Math.PI * 2); c.fillStyle = pc; c.fill();
      c.lineWidth = m.id === sel ? 6 : 3; c.strokeStyle = '#fff'; c.stroke();
    }
    c.restore();
  }
  // halo on multi-selected markups, handles on the single selected one
  for (const m of d.markups || []) {
    if (!app.tk.mkMulti.has(m.id)) continue;
    const bb = mkBounds(m, d);
    if (!bb) continue;
    const [x0, y0] = P({ x: bb.x0, y: bb.y0 });
    const [x1, y1] = P({ x: bb.x1, y: bb.y1 });
    c.save(); c.setLineDash([10, 7]); c.strokeStyle = '#2f8fff'; c.lineWidth = 5; c.strokeRect(x0 - 8, y0 - 8, x1 - x0 + 16, y1 - y0 + 16); c.restore();
  }
  const one = (d.markups || []).find((m) => m.id === sel);
  if (one && !app.tk.armedId) {
    for (const h of mkHandles(w, one, d)) {
      const [hx, hy] = P(h);
      c.fillStyle = '#ffffff'; c.strokeStyle = '#2f8fff'; c.lineWidth = 4;
      c.beginPath(); c.rect(hx - 9, hy - 9, 18, 18); c.fill(); c.stroke();
    }
  }
}

function mkBounds(m, d) {
  const g = m.geometry || {};
  if (m.type === 'line' || m.type === 'arrow') return { x0: Math.min(g.x1, g.x2) * d.W, y0: Math.min(g.y1, g.y2) * d.H, x1: Math.max(g.x1, g.x2) * d.W, y1: Math.max(g.y1, g.y2) * d.H };
  if (m.type === 'photo') return { x0: g.x * d.W - 14, y0: g.y * d.H - 14, x1: g.x * d.W + 14, y1: g.y * d.H + 14 };
  if (g.w > 0 && g.h > 0) return { x0: g.x * d.W, y0: g.y * d.H, x1: (g.x + g.w) * d.W, y1: (g.y + g.h) * d.H };
  if (m.type === 'text') { const fs = (m.style && m.style.fontSize) || 20; return { x0: g.x * d.W, y0: g.y * d.H - fs, x1: g.x * d.W + Math.max(40, String(g.text || '').length * fs * 0.55), y1: g.y * d.H + fs * 0.3 }; }
  return null;
}

function mkHandles(w, m, d) {
  const g = m.geometry || {};
  if (m.type === 'line' || m.type === 'arrow') return [{ k: 'p1', x: g.x1 * d.W, y: g.y1 * d.H }, { k: 'p2', x: g.x2 * d.W, y: g.y2 * d.H }];
  if (m.type === 'photo') {
    const L = 72 / w.view.zoom, rad = ((g.direction || 0) * Math.PI) / 180;
    return [{ k: 'dir', x: g.x * d.W + Math.sin(rad) * L, y: g.y * d.H - Math.cos(rad) * L }];
  }
  if (g.w > 0 && g.h > 0) return [{ k: 'nw', x: g.x * d.W, y: g.y * d.H }, { k: 'ne', x: (g.x + g.w) * d.W, y: g.y * d.H }, { k: 'sw', x: g.x * d.W, y: (g.y + g.h) * d.H }, { k: 'se', x: (g.x + g.w) * d.W, y: (g.y + g.h) * d.H }];
  return [];
}

// Dragging a selected markup: a handle reshapes it, the body moves it (saved when you let go).
function startMarkupDrag(w, pt) {
  const tk = app.tk;
  if (!tk.mkSel || tk.armedId || tk.boxTool) return null;
  const d = winSD(w);
  const m = (d.markups || []).find((x) => x.id === tk.mkSel);
  if (!m) return null;
  const tol = 22 / w.view.zoom;
  const h = mkHandles(w, m, d).find((q) => Math.hypot(q.x - pt.x, q.y - pt.y) <= tol);
  const body = !h && hitMarkup(w, d, pt);
  if (!h && !(body && body.id === m.id)) return null;
  return { m, d, handle: h ? h.k : null, start: pt, orig: JSON.parse(JSON.stringify(m.geometry)) };
}
function applyMarkupDrag(p, pt) {
  const { m, d, handle, start, orig } = p.mk;
  const g = m.geometry;
  const fx = pt.x / d.W, fy = pt.y / d.H;
  if (!handle) {
    const dx = (pt.x - start.x) / d.W, dy = (pt.y - start.y) / d.H;
    if (m.type === 'line' || m.type === 'arrow') { g.x1 = orig.x1 + dx; g.y1 = orig.y1 + dy; g.x2 = orig.x2 + dx; g.y2 = orig.y2 + dy; }
    else { g.x = orig.x + dx; g.y = orig.y + dy; }
  } else if (handle === 'p1') { g.x1 = fx; g.y1 = fy; }
  else if (handle === 'p2') { g.x2 = fx; g.y2 = fy; }
  else if (handle === 'dir') {
    const dx = pt.x - orig.x * d.W, dy = pt.y - orig.y * d.H;
    if (Math.hypot(dx, dy) > 4) { let deg = (Math.atan2(dx, -dy) * 180) / Math.PI; if (deg < 0) deg += 360; g.direction = deg; }
  } else {
    const fxx = handle.endsWith('w') ? orig.x + orig.w : orig.x;
    const fyy = handle.startsWith('n') ? orig.y + orig.h : orig.y;
    g.x = Math.min(fxx, fx); g.y = Math.min(fyy, fy); g.w = Math.max(0.002, Math.abs(fx - fxx)); g.h = Math.max(0.002, Math.abs(fy - fyy));
  }
  p.win.overDirty = true;
}
async function finishMarkupDrag(p) {
  const { m, d } = p.mk;
  try { await hgApi('PATCH', `/markups/${m.id}`, { geometry: m.geometry }); setStatus('Markup updated.'); }
  catch (err) { setStatus(`Could not save the change: ${err.message}`); await reloadMarkups(d); }
  markOverlays();
}

async function patchMarkupStyle(m, d, patch) {
  try { await hgApi('PATCH', `/markups/${m.id}`, { style: { ...(m.style || {}), ...patch } }); await reloadMarkups(d); } catch (err) { setStatus(`Could not change it: ${err.message}`); }
}
async function setMarkupText(m, d, text) {
  try { await hgApi('PATCH', `/markups/${m.id}`, { geometry: { ...m.geometry, text } }); await reloadMarkups(d); setStatus('Text updated.'); } catch (err) { setStatus(`Could not change it: ${err.message}`); }
}
async function multiAct(d, act) {
  const ids = [...app.tk.mkMulti];
  let fail = 0;
  for (const id of ids) {
    try { if (act === 'delete') await hgApi('DELETE', `/markups/${id}`); else await hgApi('PATCH', `/markups/${id}`, { visibility: act }); } catch (e) { fail++; }
  }
  if (act === 'delete') app.tk.mkMulti.clear();
  await reloadMarkups(d);
  setStatus(`${act === 'delete' ? 'Deleted' : act === 'published' ? 'Published' : 'Made private'} ${ids.length - fail} markup(s)${fail ? `, ${fail} not allowed` : ''}.`);
}

function hitMarkup(w, d, pt) {
  const tol = 14 / w.view.zoom;
  let best = null, bd = Infinity;
  for (const m of d.markups || []) {
    const g = m.geometry || {};
    let dist = Infinity;
    if (m.type === 'line' || m.type === 'arrow') dist = distSeg(pt, { x: g.x1 * d.W, y: g.y1 * d.H }, { x: g.x2 * d.W, y: g.y2 * d.H });
    else if (m.type === 'rect' || m.type === 'cloud') {
      const x0 = g.x * d.W, y0 = g.y * d.H, x1 = (g.x + g.w) * d.W, y1 = (g.y + g.h) * d.H;
      if (pt.x >= x0 && pt.x <= x1 && pt.y >= y0 && pt.y <= y1) dist = tol * 0.4 + Math.min(Math.min(pt.x - x0, x1 - pt.x, pt.y - y0, y1 - pt.y), tol) * 0.5; // inside counts; edges win over interiors
    } else if (m.type === 'text') {
      const x0 = g.x * d.W, y0 = g.y * d.H;
      const fs = (m.style && m.style.fontSize) || 20;
      const bw = g.w > 0 ? g.w * d.W : Math.max(40, String(g.text || '').length * fs * 0.55), bh = g.h > 0 ? g.h * d.H : fs * 1.3;
      const top = g.w > 0 ? y0 : y0 - fs;
      if (pt.x >= x0 && pt.x <= x0 + bw && pt.y >= top && pt.y <= top + bh) dist = tol * 0.6;
    } else if (m.type === 'photo') dist = Math.hypot(pt.x - g.x * d.W, pt.y - g.y * d.H);
    if (dist <= tol && dist < bd) { best = m; bd = dist; }
  }
  return best;
}

// ---- photo viewer window ----
async function openPhotoViewer(m) {
  let pw = app.wins.find((x) => x.kind === 'photo');
  if (!pw) { pw = addWin('photo'); const f = headFrame(); placeAround(pw, f, 24, 1.3, f.pos.y); }
  pw.photoV = { markup: m, versions: [], idx: 0, loading: !!m.linked_document_id, name: '' };
  select(pw);
  pw.dirty = true;
  if (!m.linked_document_id) { setStatus('This photo pin has no photo yet (it is red). Attach photos from the PC or iPad.'); return; }
  try {
    const r = await hgApi('GET', `/documents/${m.linked_document_id}`);
    pw.photoV.versions = r.versions || [];
    pw.photoV.name = (r.document && r.document.name) || '';
    pw.photoV.idx = Math.max(0, pw.photoV.versions.findIndex((v) => v.id === (r.document && r.document.current_version_id)));
    setStatus(`${pw.photoV.versions.length} photo${pw.photoV.versions.length === 1 ? '' : 's'} on this pin.`);
  } catch (err) { setStatus(`Could not load the photos: ${err.message}`); }
  pw.photoV.loading = false;
  pw.dirty = true;
}

function drawPhoto(w, g) {
  drawTitle(w, g, 'Photo');
  g.fillStyle = '#0b0d11';
  g.fillRect(0, TB, w.cw, w.ch - TB);
  const pv = w.photoV;
  if (!pv) { txt(g, 'Click a blue photo pin on a drawing.', w.cw / 2, TB + 500, 44, '#9aa3b5', false, 'center'); return; }
  const v = pv.versions[pv.idx];
  if (!pv.markup.linked_document_id && !pv.peek) { txt(g, 'No photo on this pin yet.', w.cw / 2, TB + 500, 48, '#ffb4a8', false, 'center'); return; }
  if (pv.loading || !v) { txt(g, 'Loading...', w.cw / 2, TB + 500, 48, '#9aa3b5', false, 'center'); return; }
  const img = hgImage(v.url || `/hg/document-versions/${v.id}/preview`);
  const ah = 1300;
  if (!img) txt(g, 'Loading the photo...', w.cw / 2, TB + ah / 2, 44, '#9aa3b5', false, 'center');
  else {
    const sc = Math.min(w.cw / img.width, ah / img.height);
    const iw = img.width * sc, ih = img.height * sc;
    g.drawImage(img, (w.cw - iw) / 2, TB + (ah - ih) / 2, iw, ih);
  }
  const by = TB + ah + 18;
  const n = pv.versions.length;
  btn(w, g, 24, by, 220, 94, 'Prev', () => { pv.idx = (pv.idx + n - 1) % n; w.dirty = true; }, { size: 38 });
  btn(w, g, w.cw - 244, by, 220, 94, 'Next', () => { pv.idx = (pv.idx + 1) % n; w.dirty = true; }, { size: 38 });
  txt(g, `${pv.idx + 1} / ${n}   ${(v.revision_name || pv.name || '').slice(0, 30)}`, w.cw / 2, by + 62, 36, '#dfe6f5', false, 'center');
}

// ---------- sheet links: callout rectangles that open another drawing ----------
async function loadLinksFor(d) {
  try { return (await hgApi('GET', `/projects/${tkPid()}/sheets/${d.sheet.id}/links`)).links || []; } catch (e) { return []; }
}
async function reloadLinks(d) { d.links = await loadLinksFor(d); markAll(); markOverlays(); }

function drawLinksOverlay(w, d, c, P) {
  for (const l of d.links || []) {
    const r = l.rect || {};
    if (!(r.w > 0 && r.h > 0)) continue;
    const [x0, y0] = P({ x: r.x * d.W, y: r.y * d.H });
    const [x1, y1] = P({ x: (r.x + r.w) * d.W, y: (r.y + r.h) * d.H });
    if (x1 < 0 || y1 < 0 || x0 > OVER_W || y0 > OVER_H) continue;
    c.save();
    c.strokeStyle = l.pin ? '#a855f7' : '#14b8a6';
    c.fillStyle = l.pin ? 'rgba(168,85,247,0.10)' : 'rgba(20,184,166,0.10)';
    c.lineWidth = 2.5;
    c.setLineDash([8, 5]);
    c.fillRect(x0, y0, x1 - x0, y1 - y0);
    c.strokeRect(x0, y0, x1 - x0, y1 - y0);
    if (x1 - x0 > 90 && l.target_sheet_number) { c.setLineDash([]); c.font = 'bold 20px Arial'; c.fillStyle = '#0f766e'; c.fillText(l.target_sheet_number, x0 + 5, y0 + 20); }
    c.restore();
  }
}

function hitLink(d, pt) {
  let best = null, ba = Infinity;
  for (const l of d.links || []) {
    const r = l.rect || {};
    const x0 = r.x * d.W, y0 = r.y * d.H, x1 = (r.x + r.w) * d.W, y1 = (r.y + r.h) * d.H;
    if (pt.x >= x0 && pt.x <= x1 && pt.y >= y0 && pt.y <= y1 && (x1 - x0) * (y1 - y0) < ba) { best = l; ba = (x1 - x0) * (y1 - y0); }
  }
  return best;
}

function openLink(w, l) {
  const idx = SHEETS.findIndex((s) => s.id === l.target_sheet_id);
  if (idx < 0) { setStatus(`Sheet ${l.target_sheet_number || ''} is not in this project list.`); return; }
  if (w.floating) { setStatus('Open links from a main drawing window, not a pop-out.'); return; }
  (w.linkBack = w.linkBack || []).push({ idx: w.sheetIdx, view: w.view ? { ...w.view } : null, doc: w.docView || null });
  w.docView = null;
  w.sheetIdx = idx;
  w.view = null;
  if (l.pin && l.pin.region) w.gotoBox = l.pin.region;
  setStatus(`Opened ${l.target_sheet_number || 'the linked sheet'}${l.pin ? ' at your pinned detail' : ''}. Use Return (top bar) to go back.`);
  markAll();
  markOverlays();
}
function linkReturn(w) {
  const b = (w.linkBack || []).pop();
  if (!b) return;
  w.docView = b.doc || null;
  w.sheetIdx = b.idx;
  w.view = null;
  w.restoreView = b.view;
  markAll();
  markOverlays();
}

// Pinned details: a saved close-up of a spot on the linked sheet, shown by Peek (HammGrid's per-user pins).
function startPin(w, l, srcD) {
  if (!w) return;
  const idx = SHEETS.findIndex((s) => s.id === l.target_sheet_id);
  if (idx < 0) { setStatus('The linked sheet is not in this project list.'); return; }
  (w.linkBack = w.linkBack || []).push({ idx: w.sheetIdx, view: w.view ? { ...w.view } : null, doc: w.docView || null });
  w.docView = null;
  w.sheetIdx = idx;
  w.view = null;
  if (l.pin && l.pin.region) w.gotoBox = l.pin.region;
  const tk = app.tk;
  if (tk.armedId) stopTakeoff();
  tk.boxTool = 'markup';
  tk.mk.tool = 'pin';
  tk.mk.pinFor = { link: l, srcD };
  tk.boxStart = null;
  setStatus(`Pin detail: click two corners around the part of ${l.target_sheet_number} you want to keep (Esc cancels).`);
  markAll();
  markOverlays();
}
async function savePin(w, d, region) {
  const pf = app.tk.mk.pinFor;
  if (!pf) return;
  try {
    await hgApi('PUT', `/projects/${tkPid()}/link-pins`, { link_id: pf.link.id, region, target_version_id: d.sheet.versionId });
    stopMarkup();
    app.tk.mk.pinFor = null;
    linkReturn(w);
    await reloadLinks(pf.srcD);
    setStatus('Detail pinned. Peek in Take-offs > Markups > Links shows it; clicking the link opens the sheet right there.');
  } catch (err) { setStatus(`Could not pin it: ${err.message}`); }
}
function peekPin(l) {
  let pw = app.wins.find((x) => x.kind === 'photo');
  if (!pw) { pw = addWin('photo'); const f = headFrame(); placeAround(pw, f, 24, 1.3, f.pos.y); }
  const url = `/hg${String(l.pin.image_url).replace(/^\/api/, '')}`;
  pw.photoV = { markup: { linked_document_id: null }, peek: true, versions: [{ id: 0, url }], idx: 0, loading: false, name: `Pinned detail of ${l.target_sheet_number}` };
  select(pw);
  pw.dirty = true;
  setStatus(l.pin.check === 'revised' ? 'That sheet was revised since you pinned this - Confirm it in the Links list once you have checked.' : 'Pinned detail.');
}
async function unpin(d, l) {
  try { await hgApi('DELETE', `/projects/${tkPid()}/link-pins/${l.pin.id}`); await reloadLinks(d); setStatus('Pin removed.'); } catch (err) { setStatus(`Could not unpin: ${err.message}`); }
}
async function confirmPin(d, l) {
  try { await hgApi('POST', `/projects/${tkPid()}/link-pins/${l.pin.id}/confirm`, { link_id: l.id }); await reloadLinks(d); setStatus('Pin confirmed against the current sheet.'); } catch (err) { setStatus(`Could not confirm: ${err.message}`); }
}

async function saveLink(d, target) {
  const pl = app.tk.mk.pendingLink;
  if (!pl) return;
  try {
    await hgApi('POST', `/projects/${tkPid()}/sheets/${d.sheet.id}/links`, { target_sheet_id: target.id, rect: pl.rect });
    app.tk.mk.pendingLink = null;
    await reloadLinks(d);
    setStatus(`Linked to ${target.number}. Click inside the dashed box to open it.`);
  } catch (err) { setStatus(`Could not add the link: ${err.message}`); }
}
async function deleteLink(d, l) {
  try { await hgApi('DELETE', `/projects/${tkPid()}/sheets/${d.sheet.id}/links/${l.id}`); await reloadLinks(d); setStatus('Link deleted.'); } catch (err) { setStatus(`Could not delete the link: ${err.message}`); }
}

function drawLinkPicker(w, g, d) {
  txt(g, 'Link to which drawing?', 40, TB + 70, 46, '#fff', true);
  txt(g, 'The dashed box you drew will open it. Pick a sheet:', 40, TB + 118, 28, '#9aa3b5');
  field(w, g, 'linkSearch', 24, TB + 140, w.cw - 48, 80, 'Search sheet number or title...', 36);
  const q = (w.linkSearch || '').trim().toLowerCase();
  const list = SHEETS.filter((s) => s.id !== d.sheet.id && (!q || `${s.number} ${s.title}`.toLowerCase().includes(q)));
  const rowH = 84, y0 = TB + 240;
  const room = Math.max(1, Math.floor((w.ch - y0 - 130) / rowH));
  w.scroll = Math.max(0, Math.min(w.scroll, Math.max(0, list.length - room)));
  list.slice(w.scroll, w.scroll + room).forEach((s, i) => {
    const y = y0 + i * rowH;
    btn(w, g, 24, y, w.cw - 48, rowH - 8, '', () => saveLink(d, s));
    txt(g, s.number, 48, y + 50, 34, '#f0a030', true);
    txt(g, String(s.title || '').slice(0, 40), 230, y + 50, 30, '#fff');
  });
  const by = w.ch - 112;
  btn(w, g, 24, by, 300, 92, 'Cancel', () => { app.tk.mk.pendingLink = null; w.dirty = true; markOverlays(); }, { size: 36 });
  btn(w, g, w.cw - 380, by, 150, 92, 'Up', () => { w.scroll = Math.max(0, w.scroll - room); w.dirty = true; }, { size: 34 });
  btn(w, g, w.cw - 220, by, 190, 92, 'Down', () => { w.scroll += room; w.dirty = true; }, { size: 34 });
}

function drawLinksList(w, g, d) {
  txt(g, 'Links on this sheet', 40, TB + 70, 46, '#fff', true);
  txt(g, 'Click a dashed box on the drawing to open it. Manual links can be deleted here.', 40, TB + 118, 26, '#9aa3b5');
  const list = d ? (d.links || []) : [];
  const rowH = 92, y0 = TB + 150;
  const room = Math.max(1, Math.floor((w.ch - y0 - 130) / rowH));
  w.scroll = Math.max(0, Math.min(w.scroll, Math.max(0, list.length - room)));
  if (!list.length) txt(g, 'No links on this sheet.', 40, y0 + 50, 32, '#7d8596');
  list.slice(w.scroll, w.scroll + room).forEach((l, i) => {
    const y = y0 + i * rowH;
    const win = activeWin();
    const acts = [];
    if (l.pin) {
      acts.push(['Peek', 150, () => peekPin(l)]);
      if (l.pin.check === 'revised') acts.push(['Confirm', 190, () => confirmPin(d, l)]);
      acts.push(['Re-pin', 170, () => startPin(win, l, d)]);
      acts.push([w.linkDel === 'p' + l.id ? 'Really?' : 'Unpin', 170, () => { if (w.linkDel === 'p' + l.id) { w.linkDel = null; unpin(d, l); } else { w.linkDel = 'p' + l.id; w.dirty = true; } }]);
    } else acts.push(['Pin detail', 220, () => startPin(win, l, d)]);
    if (l.link_type === 'manual') acts.push([w.linkDel === l.id ? 'Really?' : 'Delete', 170, () => { if (w.linkDel === l.id) { w.linkDel = null; deleteLink(d, l); } else { w.linkDel = l.id; w.dirty = true; } }]);
    const aw = acts.reduce((a, b) => a + b[1] + 8, 0);
    btn(w, g, 24, y, w.cw - 48 - aw, rowH - 8, '', () => { if (win) openLink(win, l); });
    txt(g, `${l.target_sheet_number || '?'}  ${String(l.target_title || '').slice(0, 22)}`, 48, y + 40, 30, '#fff');
    txt(g, `${l.link_type === 'manual' ? 'manual' : 'auto'}${l.pin ? (l.pin.check === 'revised' ? '  pinned - sheet REVISED, check it' : l.pin.check === 'moved' ? '  pinned - link moved' : '  pinned detail') : ''}${l.label ? '  ' + l.label : ''}`.slice(0, 44), 48, y + 72, 24, l.pin && l.pin.check ? '#ffcc80' : '#9fd0ff');
    let ax = w.cw - 24;
    for (let k = acts.length - 1; k >= 0; k--) { const [lab, bw, fn] = acts[k]; ax -= bw; btn(w, g, ax, y, bw, rowH - 8, lab, fn, { size: 28, active: lab === 'Really?' || lab === 'Confirm' }); ax -= 8; }
  });
  const by = w.ch - 112;
  btn(w, g, w.cw - 540, by, 150, 92, 'Back', () => { w.mkTab = 'markups'; w.scroll = 0; w.dirty = true; }, { size: 36 });
  btn(w, g, w.cw - 380, by, 150, 92, 'Up', () => { w.scroll = Math.max(0, w.scroll - room); w.dirty = true; }, { size: 34 });
  btn(w, g, w.cw - 220, by, 190, 92, 'Down', () => { w.scroll += room; w.dirty = true; }, { size: 34 });
}

// ---- Take-offs window > Markups ----
function drawMarkupsPanel(w, g) {
  const tk = app.tk;
  const a = activeWin();
  const d = a ? winSD(a) : null;
  if (d && tk.mk.pendingLink) return drawLinkPicker(w, g, d);
  if (w.docPick) return drawDocPicker(w, g);
  if (w.mkTab === 'links') return drawLinksList(w, g, d);
  const sel = d ? mkSelected(d) : null;
  txt(g, 'Markups', 40, TB + 70, 50, '#fff', true);
  txt(g, 'HammGrid markups, private to you until published.', 40, TB + 118, 28, '#9aa3b5');
  const tw = (w.cw - 48 - 3 * 14) / 4;
  MK_TOOLS.forEach(([key, label], i) => {
    const x = 24 + (i % 4) * (tw + 14), y = TB + 150 + Math.floor(i / 4) * 96;
    btn(w, g, x, y, tw, 84, label, () => armMarkup(key), { size: 27, active: tk.boxTool === 'markup' && tk.mk.tool === key });
  });
  const cy = TB + 150 + 3 * 96 + 8;
  txt(g, 'Color', 40, cy + 50, 30, '#c9ced8');
  MK_COLORS.forEach((col, i) => {
    const x = 200 + i * 100;
    btn(w, g, x, cy, 84, 70, '', () => { tk.mk.color = col; if (sel && sel.type !== 'photo') patchMarkupStyle(sel, d, { color: col }); w.dirty = true; markOverlays(); }, {});
    g.fillStyle = col; g.fillRect(x + 12, cy + 12, 60, 46);
    if (tk.mk.color === col) { g.strokeStyle = '#2f8fff'; g.lineWidth = 6; g.strokeRect(x + 6, cy + 6, 72, 58); }
  });
  txt(g, 'Text (click the box and type; used by Text, Text box, and Set text):', 40, cy + 112, 26, '#9aa3b5');
  field(w, g, 'mkText', 24, cy + 124, w.cw - 48, 80, 'e.g. Verify with architect', 38);
  tk.mk.text = w.mkText || '';
  if (tk.boxTool === 'markup') btn(w, g, w.cw - 244, TB + 20, 220, 80, 'Stop', stopMarkup, { size: 34, active: true });

  // actions on the selected markup: weight, text, reload its text into the box
  let ay = cy + 218;
  if (sel) {
    let x = 24;
    const put = (label, bw, fn) => { btn(w, g, x, ay, bw, 72, label, fn, { size: 28 }); x += bw + 10; };
    const sw0 = (sel.style && sel.style.strokeWidth) || 2;
    if (sel.type !== 'photo' && sel.type !== 'text') { put('Thinner', 190, () => patchMarkupStyle(sel, d, { strokeWidth: Math.max(1, sw0 - 1) })); put('Thicker', 190, () => patchMarkupStyle(sel, d, { strokeWidth: Math.min(8, sw0 + 1) })); }
    if (sel.type === 'text') {
      put('Set text', 220, () => { if ((w.mkText || '').trim()) setMarkupText(sel, d, w.mkText.trim()); else setStatus('Type the new text in the box first.'); });
      put('Load text', 220, () => { w.mkText = (sel.geometry && sel.geometry.text) || ''; w.dirty = true; });
      const fs0 = (sel.style && sel.style.fontSize) || 20;
      if (!(sel.geometry.w > 0)) { put('Smaller', 170, () => patchMarkupStyle(sel, d, { fontSize: Math.max(8, fs0 - 4) })); put('Bigger', 170, () => patchMarkupStyle(sel, d, { fontSize: fs0 + 4 })); }
    }
    if (sel.type !== 'photo') {
      ay += 84;
      x = 24;
      if (sel.linked_document_id) {
        put('Open document', 300, () => openLinkedDoc(a, sel));
        put('Unlink', 200, () => setMarkupDoc(sel, d, null));
        put('Change...', 220, () => { w.docPick = { markupId: sel.id, d }; w.docSearch = ''; w.scroll = 0; w.dirty = true; });
      } else put('Link document...', 340, () => { w.docPick = { markupId: sel.id, d }; w.docSearch = ''; w.scroll = 0; w.dirty = true; });
    }
    txt(g, 'Drag its handles or body on the drawing to reshape or move it.', 24, ay + 104, 24, '#7d8596');
    ay += 120;
  }
  if (tk.mkMulti.size) {
    txt(g, `${tk.mkMulti.size} selected:`, 24, ay + 48, 32, '#fff', true);
    btn(w, g, 260, ay, 240, 72, 'Publish all', () => multiAct(d, 'published'), { size: 28 });
    btn(w, g, 510, ay, 240, 72, 'Make private', () => multiAct(d, 'private'), { size: 28 });
    btn(w, g, 760, ay, 220, 72, 'Delete all', () => multiAct(d, 'delete'), { size: 28 });
    btn(w, g, 990, ay, 200, 72, 'Clear', () => { tk.mkMulti.clear(); w.dirty = true; markOverlays(); }, { size: 28 });
    ay += 90;
  }

  const y0 = ay + 6;
  txt(g, d ? `On ${d.sheet.number}:` : 'Look at a drawing to see its markups.', 40, y0 + 38, 34, '#fff', true);
  const list = d ? (d.markups || []) : [];
  const rowH = 88, ry = y0 + 54;
  const room = Math.max(1, Math.floor((w.ch - ry - 140) / rowH));
  w.scroll = Math.max(0, Math.min(w.scroll, Math.max(0, list.length - room)));
  if (d && !list.length) txt(g, 'No markups on this sheet yet.', 40, ry + 50, 30, '#7d8596');
  list.slice(w.scroll, w.scroll + room).forEach((m, i) => {
    const y = ry + i * rowH, on = tk.mkSel === m.id || tk.mkMulti.has(m.id);
    btn(w, g, 24, y, w.cw - 48, rowH - 8, '', () => {
      if (tk.mk.tool === 'multiselect') { if (tk.mkMulti.has(m.id)) tk.mkMulti.delete(m.id); else tk.mkMulti.add(m.id); } else { tk.mkSel = m.id; if (m.type === 'photo') openPhotoViewer(m); }
      w.dirty = true; markOverlays();
    });
    if (on) { g.strokeStyle = '#2f8fff'; g.lineWidth = 6; rrect(g, 24, y, w.cw - 48, rowH - 8, 18); g.stroke(); }
    g.fillStyle = (m.style && m.style.color) || '#e11d48';
    g.fillRect(44, y + 18, 24, 40);
    const g0 = m.geometry || {};
    const desc = m.type === 'text' ? `"${String(g0.text || '').slice(0, 24)}"` : m.type === 'photo' ? (m.linked_document_id ? 'photo attached' : 'no photo yet') : m.linked_document_id ? `-> ${docName(m.linked_document_id)}`.slice(0, 26) : '';
    txt(g, `${m.type}  ${desc}`.slice(0, 34), 90, y + 36, 30, '#fff');
    txt(g, `${m.visibility === 'published' ? 'Published' : 'Private'}  -  ${m.author_name || ''}`.slice(0, 44), 90, y + 68, 24, '#9fd0ff');
  });
  const by = w.ch - 112;
  if (sel) {
    btn(w, g, 24, by, 360, 92, sel.visibility === 'published' ? 'Make private' : 'Publish', () => setMarkupVisibility(sel, d, sel.visibility === 'published' ? 'private' : 'published'), { size: 34 });
    if (!w.mkConfirm) btn(w, g, 400, by, 220, 92, 'Delete', () => { w.mkConfirm = true; w.dirty = true; }, { size: 36 });
    else btn(w, g, 400, by, 300, 92, 'Really delete?', () => { w.mkConfirm = false; deleteMarkup(); }, { size: 32, active: true });
  }
  btn(w, g, w.cw - 780, by, 220, 92, 'Links...', () => { w.mkTab = 'links'; w.scroll = 0; w.dirty = true; }, { size: 32 });
  btn(w, g, w.cw - 540, by, 150, 92, 'Back', () => { w.tmode = 'list'; w.dirty = true; }, { size: 36 });
  btn(w, g, w.cw - 380, by, 150, 92, 'Up', () => { w.scroll = Math.max(0, w.scroll - room); w.dirty = true; }, { size: 34 });
  btn(w, g, w.cw - 220, by, 190, 92, 'Down', () => { w.scroll += room; w.dirty = true; }, { size: 34 });
}

// ---------- documents: the project's RFIs, submittals, specs and photos, opened right in a drawing window ----------
app.docs = { list: [], folders: [], loaded: false };
const docName = (id) => ((app.docs.list.find((x) => x.id === id) || {}).name || `document ${id}`);

async function loadDocs() {
  if (dataState.mode !== 'real') return;
  try {
    const [a, b] = await Promise.all([hgApi('GET', `/projects/${tkPid()}/documents`), hgApi('GET', `/projects/${tkPid()}/documents/folders`)]);
    app.docs.list = a.documents || [];
    app.docs.folders = b.folders || [];
    app.docs.loaded = true;
  } catch (err) { setStatus(`Could not load documents: ${err.message}`); }
  markAll();
}

function docTargetWin() {
  const a = activeWin();
  return a && a.kind === 'drawings' && !a.floating ? a : app.wins.find((x) => x.kind === 'drawings' && !x.floating) || null;
}

async function openDocument(doc, opts = {}) {
  const w = opts.win || docTargetWin();
  if (!w) { setStatus('Open a Drawings window first, then pick the document.'); return; }
  let versions = [];
  try { versions = (await hgApi('GET', `/documents/${doc.id}`)).versions || []; } catch (e) { /* fall back to the current version */ }
  const vid = doc.current_version_id || (versions[0] && versions[0].id);
  if (!vid) { setStatus('That document has no file.'); return; }
  if (opts.push) (w.linkBack = w.linkBack || []).push({ idx: w.sheetIdx, view: w.view ? { ...w.view } : null, doc: w.docView || null });
  w.docView = { doc: true, id: null, docId: doc.id, docVersionId: vid, page: opts.page || 1, number: doc.name, title: '', versions };
  w.mode = 'sheet';
  w.scaleMenu = false;
  w.view = null;
  app.activeSheetWinId = w.id;
  setStatus(`Opened ${doc.name}. Markups and flags work here; Close document goes back.`);
  markAll();
  markOverlays();
}

function openLinkedDoc(w, m) {
  const doc = app.docs.list.find((x) => x.id === m.linked_document_id);
  if (!doc) { setStatus('That linked document is not in the list (reload from the Documents window).'); return; }
  openDocument(doc, { win: w, push: true });
}

function closeDocView(w) { w.docView = null; w.view = null; markAll(); markOverlays(); }
function docPage(w, dir) {
  const s = w.docView;
  if (!s) return;
  const np = Math.max(1, Math.min(s.pages || 1, s.page + dir));
  if (np === s.page) return;
  w.docView = { ...s, page: np };
  w.view = null;
  markAll();
  markOverlays();
}
function docRevision(w) {
  const s = w.docView;
  if (!s || !(s.versions || []).length) return;
  const i = s.versions.findIndex((v) => v.id === s.docVersionId);
  const nv = s.versions[(i + 1) % s.versions.length];
  w.docView = { ...s, docVersionId: nv.id, page: 1, pages: 0 };
  w.view = null;
  setStatus(`Showing revision ${nv.revision_name || nv.id}.`);
  markAll();
  markOverlays();
}

async function setMarkupDoc(m, d, docId) {
  try {
    await hgApi('PATCH', `/markups/${m.id}`, { linked_document_id: docId });
    await reloadMarkups(d);
    setStatus(docId ? `Linked to ${docName(docId)}. Click the markup again to open it.` : 'Document unlinked.');
  } catch (err) { setStatus(`Could not change the link: ${err.message}`); }
}

function drawDocPicker(w, g) {
  const dp = w.docPick;
  txt(g, 'Link to which document?', 40, TB + 70, 46, '#fff', true);
  field(w, g, 'docSearch', 24, TB + 100, w.cw - 48, 80, 'Search documents...', 36);
  const q = (w.docSearch || '').trim().toLowerCase();
  const list = app.docs.list.filter((x) => !q || x.name.toLowerCase().includes(q));
  const rowH = 84, y0 = TB + 200;
  const room = Math.max(1, Math.floor((w.ch - y0 - 130) / rowH));
  w.scroll = Math.max(0, Math.min(w.scroll, Math.max(0, list.length - room)));
  if (!list.length) txt(g, 'No documents match.', 40, y0 + 50, 32, '#7d8596');
  list.slice(w.scroll, w.scroll + room).forEach((doc, i) => {
    const y = y0 + i * rowH;
    btn(w, g, 24, y, w.cw - 48, rowH - 8, '', () => { const m = (dp.d.markups || []).find((x) => x.id === dp.markupId); w.docPick = null; w.dirty = true; if (m) setMarkupDoc(m, dp.d, doc.id); });
    txt(g, doc.name.slice(0, 52), 48, y + 50, 32, '#fff');
  });
  const by = w.ch - 112;
  btn(w, g, 24, by, 300, 92, 'Cancel', () => { w.docPick = null; w.dirty = true; }, { size: 36 });
  btn(w, g, w.cw - 380, by, 150, 92, 'Up', () => { w.scroll = Math.max(0, w.scroll - room); w.dirty = true; }, { size: 34 });
  btn(w, g, w.cw - 220, by, 190, 92, 'Down', () => { w.scroll += room; w.dirty = true; }, { size: 34 });
}

function drawDocsWin(w, g) {
  drawTitle(w, g, `Documents - ${dataState.project.name}`);
  if (!app.docs.loaded && !w.docsAsked) { w.docsAsked = true; loadDocs(); }
  field(w, g, 'search', 24, TB + 14, w.cw - 48 - 250, 76, 'Search documents...', 38);
  btn(w, g, w.cw - 24 - 230, TB + 14, 230, 76, 'Reload', loadDocs, { size: 32 });
  const q = (w.search || '').trim().toLowerCase();
  const rows = [];
  const fid = w.dfolder || null;
  if (q) app.docs.list.filter((x) => x.name.toLowerCase().includes(q)).forEach((x) => rows.push({ doc: x }));
  else {
    if (fid) { const cur = app.docs.folders.find((f) => f.id === fid); rows.push({ up: true, parent: cur ? cur.parent_folder_id : null }); }
    app.docs.folders.filter((f) => (f.parent_folder_id || null) === fid).forEach((f) => rows.push({ folder: f }));
    app.docs.list.filter((x) => (x.folder_id || null) === fid).forEach((x) => rows.push({ doc: x }));
  }
  const y0 = TB + 110, rowH = 124;
  const room = Math.max(1, Math.floor((w.ch - y0 - 130) / rowH));
  w.scroll = Math.max(0, Math.min(w.scroll, Math.max(0, rows.length - room)));
  if (!rows.length) txt(g, app.docs.loaded ? 'Nothing here.' : 'Loading...', 40, y0 + 60, 38, '#9aa3b5');
  rows.slice(w.scroll, w.scroll + room).forEach((r, i) => {
    const y = y0 + i * rowH;
    if (r.up) { btn(w, g, 24, y, w.cw - 48, rowH - 10, '', () => { w.dfolder = r.parent; w.scroll = 0; w.dirty = true; }); txt(g, '..  (up one folder)', 50, y + 70, 38, '#9fd0ff'); return; }
    if (r.folder) { btn(w, g, 24, y, w.cw - 48, rowH - 10, '', () => { w.dfolder = r.folder.id; w.scroll = 0; w.dirty = true; }); txt(g, `[ ${r.folder.name} ]`, 50, y + 70, 40, '#f0a030', true); return; }
    const doc = r.doc;
    btn(w, g, 24, y, w.cw - 48, rowH - 10, '', () => openDocument(doc));
    txt(g, doc.name.slice(0, 46), 50, y + 52, 36, '#fff');
    const ls = (doc.linked_sheets || []).map((x) => x.sheet_number).join(', ');
    txt(g, `${doc.revision_name ? 'Rev ' + doc.revision_name + '   ' : ''}${doc.is_image ? 'photo   ' : ''}${ls ? 'markups on: ' + ls : ''}`.slice(0, 64), 50, y + 96, 26, '#9fd0ff');
  });
  const by = w.ch - 112;
  btn(w, g, w.cw - 380, by, 150, 92, 'Up', () => { w.scroll = Math.max(0, w.scroll - room); w.dirty = true; }, { size: 34 });
  btn(w, g, w.cw - 220, by, 190, 92, 'Down', () => { w.scroll += room; w.dirty = true; }, { size: 34 });
}

// ---------- flags ----------
async function loadFlags() {
  try { app.tk.flags = (await hgApi('GET', `/projects/${tkPid()}/flags`)).flags || []; } catch (err) { app.tk.flags = []; }
  markAll();
  markOverlays();
}

const flagOnSheet = (f, s) => (s.doc ? f.target_document_id === s.docId && (f.geometry.page || 1) === s.page : f.target_sheet_id === s.id && !f.target_document_id);
const flagsOn = (d) => app.tk.flags.filter((f) => f.type === 'flag' && flagOnSheet(f, d.sheet));

function hitFlag(d, pt) {
  let best = null;
  for (const f of flagsOn(d)) {
    const g = f.geometry;
    if (pt.x >= g.x * d.W && pt.x <= (g.x + g.w) * d.W && pt.y >= g.y * d.H && pt.y <= (g.y + g.h) * d.H) best = f;
  }
  return best;
}

async function createFlag(w, d, box) {
  try {
    const r = await hgApi('POST', mkBase(d), { type: 'flag', geometry: stampPage(d, { ...box, description: '', comment: '', tags: [] }), style: { color: '#f97316', strokeWidth: 2 } });
    await loadFlags();
    const f = app.tk.flags.find((x) => x.id === r.markup.id);
    setStatus('Flag placed. Add a description in the Flags window.');
    if (f) openFlagForm(findFlagsWin(), f);
  } catch (err) { setStatus(`Could not place the flag: ${err.message}`); }
}

function findFlagsWin() {
  let fw = app.wins.find((x) => x.kind === 'flags');
  if (!fw) { fw = addWin('flags'); const f = headFrame(); placeAround(fw, f, -62, 1.4, f.pos.y); }
  return fw;
}

function openFlagForm(fw, f) {
  fw.tmode = 'flagform';
  fw.fid = f.id;
  fw.fdesc = f.geometry.description || '';
  fw.fcomment = f.geometry.comment || '';
  fw.ftags = (f.geometry.tags || []).join(', ');
  fw.fconfirm = false;
  app.tk.flagSel = f.id;
  fw.dirty = true;
  markOverlays();
}

async function saveFlag(fw) {
  const f = app.tk.flags.find((x) => x.id === fw.fid);
  if (!f) return;
  const tags = [...new Set(fw.ftags.split(/[,;]/).map((t) => t.trim()).filter(Boolean))];
  try {
    await hgApi('PATCH', `/markups/${f.id}`, { geometry: { ...f.geometry, description: fw.fdesc.trim(), comment: fw.fcomment, tags } });
    await loadFlags();
    fw.tmode = 'list';
    setStatus('Flag saved.');
  } catch (err) { setStatus(`Could not save the flag: ${err.message}`); }
  fw.dirty = true;
}

async function setFlagVisibility(fw, vis) {
  const f = app.tk.flags.find((x) => x.id === fw.fid);
  if (!f) return;
  try { await hgApi('PATCH', `/markups/${f.id}`, { visibility: vis }); await loadFlags(); setStatus(vis === 'published' ? 'Flag published.' : 'Flag is private.'); } catch (err) { setStatus(`Could not change it: ${err.message}`); }
}

async function deleteFlag(fw) {
  try {
    await hgApi('DELETE', `/markups/${fw.fid}`);
    app.tk.flagSel = null;
    fw.tmode = 'list';
    await loadFlags();
    setStatus('Flag deleted.');
  } catch (err) { setStatus(`Could not delete: ${err.message}`); }
  fw.dirty = true;
}

// Take the drawing you are looking at to a flag.
function gotoFlag(f) {
  const idx = f.target_document_id ? 0 : SHEETS.findIndex((s) => s.id === f.target_sheet_id);
  if (idx < 0) { setStatus('That flag is on a sheet that is not loaded.'); return; }
  const w = activeWin() && !activeWin().floating ? activeWin() : app.wins.find((x) => x.kind === 'drawings' && !x.floating);
  if (!w) return;
  w.mode = 'sheet';
  if (f.target_document_id) {
    const vid = (app.docs.list.find((x) => x.id === f.target_document_id) || {}).current_version_id;
    if (!vid) { setStatus('That flag is on a document that is not loaded.'); return; }
    w.docView = { doc: true, id: null, docId: f.target_document_id, docVersionId: vid, page: f.geometry.page || 1, number: f.location, title: '' };
  } else { w.docView = null; w.sheetIdx = idx; }
  w.scaleMenu = false;
  w.gotoBox = f.geometry;
  app.tk.flagSel = f.id;
  app.activeSheetWinId = w.id;
  markAll();
  markOverlays();
}

function drawFlags(w, g) {
  drawTitle(w, g, 'Flags');
  const tk = app.tk;
  if (w.tmode === 'flagform') return drawFlagForm(w, g);
  const a = activeWin();
  const s = a ? winSheet(a) : null;
  const half = (w.cw - 62) / 2;
  btn(w, g, 24, TB + 14, half, 76, 'This sheet', () => { w.ftab = 'sheet'; w.scroll = 0; w.dirty = true; }, { size: 34, active: w.ftab !== 'all' });
  btn(w, g, 38 + half, TB + 14, half, 76, 'All sheets', () => { w.ftab = 'all'; w.scroll = 0; w.dirty = true; }, { size: 34, active: w.ftab === 'all' });
  field(w, g, 'search', 24, TB + 104, w.cw - 48, 76, 'Search flags...', 38);
  const q = (w.search || '').trim().toLowerCase();
  const rows = tk.flags.filter((f) => f.type === 'flag'
    && (w.ftab === 'all' || (s && flagOnSheet(f, s)))
    && (!q || `${f.location} ${f.geometry.description || ''} ${(f.geometry.tags || []).join(' ')} ${f.geometry.comment || ''}`.toLowerCase().includes(q)));
  const y0 = TB + 196;
  const rowH = 124;
  const room = Math.max(1, Math.floor((w.ch - y0 - 130) / rowH));
  w.scroll = Math.max(0, Math.min(w.scroll, Math.max(0, rows.length - room)));
  if (!rows.length) {
    txt(g, w.ftab === 'all' ? 'No flags in this project.' : 'No flags on this sheet.', 40, y0 + 60, 38, '#9aa3b5');
    txt(g, 'Press F, or Flag under a drawing, then box the spot.', 40, y0 + 112, 30, '#7d8596');
  }
  rows.slice(w.scroll, w.scroll + room).forEach((f, i) => {
    const y = y0 + i * rowH;
    const sel = tk.flagSel === f.id;
    btn(w, g, 24, y, w.cw - 48, rowH - 10, '', () => { tk.flagSel = f.id; gotoFlag(f); });
    if (sel) { g.strokeStyle = '#f97316'; g.lineWidth = 6; rrect(g, 24, y, w.cw - 48, rowH - 10, 18); g.stroke(); }
    g.fillStyle = '#f97316';
    g.fillRect(48, y + 20, 22, rowH - 50);
    txt(g, `${f.location}  ${f.geometry.description || '(no description)'}`.slice(0, 30), 90, y + 50, 36, '#fff');
    const sub = [(f.geometry.tags || []).map((t) => `#${t}`).join(' '), f.visibility === 'published' ? 'published' : 'private'].filter(Boolean).join('   ');
    txt(g, sub.slice(0, 40), 90, y + 94, 28, '#9fd0ff');
    iconBtn(w, g, w.cw - 24 - 94, y + 12, 84, 'edit', () => openFlagForm(w, f), false);
  });
  const by = w.ch - 112;
  btn(w, g, 24, by, 300, 92, 'Place flag', () => setBoxTool('flag'), { size: 36, active: tk.boxTool === 'flag' });
  btn(w, g, w.cw - 344, by, 150, 92, 'Up', () => { w.scroll = Math.max(0, w.scroll - room); w.dirty = true; }, { size: 38 });
  btn(w, g, w.cw - 180, by, 150, 92, 'Down', () => { w.scroll += room; w.dirty = true; }, { size: 38 });
}

function drawFlagForm(w, g) {
  const f = app.tk.flags.find((x) => x.id === w.fid);
  const T = TB + 14;
  txt(g, f ? `Flag on ${f.location}` : 'Flag', 40, T + 56, 52, '#fff', true);
  txt(g, 'Description', 40, T + 120, 30, '#9aa3b5');
  field(w, g, 'fdesc', 24, T + 132, w.cw - 48, 92, 'Short description', 42);
  txt(g, 'Comment', 40, T + 276, 30, '#9aa3b5');
  field(w, g, 'fcomment', 24, T + 288, w.cw - 48, 92, 'Longer note', 42);
  txt(g, 'Tags (comma-separated)', 40, T + 432, 30, '#9aa3b5');
  field(w, g, 'ftags', 24, T + 444, w.cw - 48, 92, 'e.g. electrical, coordination', 42);
  const half = (w.cw - 62) / 2;
  btn(w, g, 24, T + 580, half, 84, 'Private', () => setFlagVisibility(w, 'private'), { size: 36, active: !!f && f.visibility !== 'published' });
  btn(w, g, 38 + half, T + 580, half, 84, 'Published', () => setFlagVisibility(w, 'published'), { size: 36, active: !!f && f.visibility === 'published' });
  btn(w, g, 24, T + 690, half, 96, 'Go to flag', () => f && gotoFlag(f), { size: 38 });
  btn(w, g, 38 + half, T + 690, half, 96, w.fconfirm ? 'Really delete?' : 'Delete', () => { if (w.fconfirm) deleteFlag(w); else { w.fconfirm = true; w.dirty = true; } }, { size: 38, active: w.fconfirm });
  const by = w.ch - 120;
  btn(w, g, 24, by, 400, 96, 'Save', () => saveFlag(w), { size: 40, active: true });
  btn(w, g, 440, by, 300, 96, 'Back', () => { w.tmode = 'list'; w.fconfirm = false; w.dirty = true; }, { size: 40 });
}

// ---------- presets and saved layouts ----------
function clearWins(keepLayouts) {
  for (const w of app.wins.slice()) if (w !== app.nav && w !== app.puck && !(keepLayouts && w.kind === 'layouts')) { app.wins.splice(app.wins.indexOf(w), 1); w.dispose(); }
  app.selected = null;
  app.cursor.win = null;
  app.grab = null;
}

function pickFirstActive() {
  const w = app.wins.find((x) => x.kind === 'drawings' && x.mode === 'sheet' && !x.min);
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

function serializeWins() {
  return app.wins
    .filter((w) => w !== app.nav && w !== app.puck && w.kind !== 'photo' && w.kind !== 'layouts')
    .map((w) => {
      const sh = SHEETS[w.sheetIdx];
      return {
        kind: w.kind, mode: w.mode, sheetIdx: w.sheetIdx, sheetId: sh ? sh.id : null, sheetNumber: sh ? sh.number : null,
        width: w.width, follow: w.follow, floating: w.floating, label: w.label, box: w.box, min: !!w.min,
        pos: w.group.position.toArray(), quat: w.group.quaternion.toArray(),
        off: w.followOffset.toArray(), fq: w.followQuat.toArray(),
      };
    });
}

function sheetIndexFor(d) {
  if (d.sheetId != null) { const i = SHEETS.findIndex((x) => x.id === d.sheetId); if (i >= 0) return i; }
  if (d.sheetNumber) { const i = SHEETS.findIndex((x) => x.number === d.sheetNumber); if (i >= 0) return i; }
  return d.sheetIdx || 0;
}

function buildWins(data) {
  for (const d of data) {
    if (!DIMS[d.kind] || d.kind === 'nav' || d.kind === 'puck' || d.kind === 'layouts' || d.kind === 'photo') continue;
    const w = addWin(d.kind, { width: d.width });
    w.mode = d.mode;
    w.sheetIdx = sheetIndexFor(d);
    if (d.floating && d.box) { w.floating = true; w.label = d.label || 'detail'; w.box = d.box; w.gotoBox = d.box; }
    w.follow = !!d.follow;
    w.group.position.fromArray(d.pos);
    w.group.quaternion.fromArray(d.quat);
    w.followOffset.fromArray(d.off);
    w.followQuat.fromArray(d.fq);
    if (d.min) minimizeWin(w, true);
  }
  pickFirstActive();
}

function saveLayout() {
  const data = serializeWins();
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(data));
    setStatus(`Saved ${data.length} windows (they come back next time you open the room).`);
  } catch (e) {
    setStatus('Could not save (storage blocked).');
  }
}

function loadLayout() {
  let data;
  try { data = JSON.parse(localStorage.getItem(LAYOUT_KEY)); } catch (e) { data = null; }
  if (!Array.isArray(data) || !data.length) return false;
  buildWins(data);
  return true;
}

// ---------- named layouts ("loadouts") ----------
function readLayouts() {
  try { const o = JSON.parse(localStorage.getItem(LAYOUTS_KEY)); return o && typeof o === 'object' ? o : {}; } catch (e) { return {}; }
}

function writeLayouts(o) {
  try { localStorage.setItem(LAYOUTS_KEY, JSON.stringify(o)); return true; } catch (e) { setStatus('Could not save (storage blocked).'); return false; }
}

function saveNamedLayout(w) {
  const name = String(w.layoutName || '').trim().slice(0, 40);
  if (!name) { setStatus('Type a name for the layout first (click the box, then type on the PC keyboard).'); return; }
  const all = readLayouts();
  const data = serializeWins();
  const again = !!all[name];
  all[name] = { saved: Date.now(), wins: data };
  if (writeLayouts(all)) { setStatus(`${again ? 'Updated' : 'Saved'} layout "${name}" (${data.length} windows).`); w.layoutName = ''; w.dirty = true; }
}

function loadNamedLayout(name) {
  const all = readLayouts();
  const l = all[name];
  if (!l || !Array.isArray(l.wins)) { setStatus('That layout is gone.'); return; }
  clearWins(true);
  app.minStack = [];
  app.barNav = null;
  buildWins(l.wins);
  markAll();
  setStatus(`Loaded layout "${name}" (${l.wins.length} windows).`);
}

function deleteNamedLayout(name) {
  const all = readLayouts();
  delete all[name];
  if (writeLayouts(all)) setStatus(`Deleted layout "${name}".`);
}

function openLayoutsWin() {
  const ex = app.wins.find((x) => x.kind === 'layouts');
  if (ex) { if (ex.min) restoreWin(ex); select(ex); return ex; }
  return newWin('layouts');
}

function drawLayouts(w, g) {
  drawTitle(w, g, 'Layouts');
  const all = readLayouts();
  const names = Object.keys(all).sort((a, b) => a.localeCompare(b));
  let y = TB + 24;
  txt(g, 'Save the windows you have open as a named layout', 30, y + 40, 34, '#c9ced8');
  field(w, g, 'layoutName', 24, y + 64, w.cw - 48 - 330, 92, 'Name, e.g. Finishes', 42);
  btn(w, g, w.cw - 24 - 310, y + 64, 310, 92, 'Save', () => saveNamedLayout(w), { size: 42, active: true });
  y += 190;
  const mins = app.wins.filter((x) => x.min);
  txt(g, mins.length ? `Hidden windows (${mins.length})` : 'No hidden windows. The Min button on a window hides it.', 30, y + 40, 34, '#c9ced8');
  if (mins.length > 1) btn(w, g, w.cw - 24 - 360, y, 360, 66, 'Restore all', () => { for (const m of mins.slice()) restoreWin(m, true); setStatus('Restored all windows.'); }, { size: 32 });
  y += 64;
  for (const m of mins.slice(0, 4)) {
    txt(g, describe(m), 40, y + 62, 38, '#fff');
    btn(w, g, w.cw - 24 - 300, y + 8, 300, 80, 'Restore', () => restoreWin(m), { size: 38, active: true });
    y += 96;
  }
  y = Math.max(y + 24, TB + 190 + 64 + 4 * 96 + 24);
  g.fillStyle = '#2f3644';
  g.fillRect(24, y - 12, w.cw - 48, 4);
  txt(g, names.length ? 'Saved layouts' : 'No saved layouts yet. Arrange your windows, type a name above, click Save.', 30, y + 44, 36, '#c9ced8');
  const rowH = 118;
  const room = Math.floor((w.ch - (y + 70) - 20) / rowH);
  w.scroll = Math.max(0, Math.min(w.scroll || 0, Math.max(0, (names.length - room) * 2)));
  const first = Math.round(w.scroll / 2);
  names.slice(first, first + room).forEach((name, i) => {
    const ry = y + 70 + i * rowH;
    const n = (all[name].wins || []).length;
    g.fillStyle = '#20252f';
    rrect(g, 24, ry, w.cw - 48, rowH - 10, 16);
    g.fill();
    txt(g, name.slice(0, 22), 46, ry + 52, 40, '#fff', true);
    txt(g, `${n} window${n === 1 ? '' : 's'}`, 46, ry + 92, 28, '#9fd0ff');
    btn(w, g, w.cw - 48 - 270 - 250 - 12, ry + 10, 250, rowH - 30, 'Load', () => loadNamedLayout(name), { size: 38, active: true });
    const sure = w.delSure === name;
    btn(w, g, w.cw - 48 - 270, ry + 10, 270, rowH - 30, sure ? 'Really?' : 'Delete', () => { if (sure) { w.delSure = null; deleteNamedLayout(name); } else { w.delSure = name; } w.dirty = true; }, { size: 36, active: sure, color: sure ? '#fff' : '#ff9a9a' });
  });
  if (names.length > room) txt(g, `Scroll for more (${names.length} layouts)`, w.cw / 2, w.ch - 24, 28, '#7d8596', false, 'center');
}

// ---------- hide (minimize) and restore windows ----------
function minimizeWin(w, quiet) {
  if (!w || w === app.nav || w === app.puck || w.min) return;
  w.min = true;
  w.group.visible = false;
  if (!quiet) (app.minStack = app.minStack || []).push(w);
  if (app.selected === w) app.selected = null;
  if (app.grab && app.grab.win === w) app.grab = null;
  if (app.cursor.win === w) app.cursor.win = null;
  if (app.textFocus && app.textFocus.win === w) app.textFocus = null;
  if (app.barNav && app.barNav.win === w) app.barNav = null;
  if (w.id === app.activeSheetWinId) pickFirstActive();
  if (!quiet) setStatus(`Hid ${describe(w)}. Restore on the nav bar brings it back where it was.`);
  markAll();
}

function restoreWin(w, quiet) {
  if (!w || !w.min) return;
  w.min = false;
  w.group.visible = true;
  w.dirty = true;
  app.minStack = (app.minStack || []).filter((x) => x !== w);
  if (w.kind === 'drawings' && w.mode === 'sheet' && !app.wins.some((x) => x.id === app.activeSheetWinId && !x.min)) app.activeSheetWinId = w.id;
  if (!quiet) { select(w); setStatus(`Brought back ${describe(w)}.`); }
  markAll();
}

function restoreLast() {
  const st = (app.minStack || []).filter((x) => x.min && app.wins.includes(x));
  const w = st.length ? st[st.length - 1] : app.wins.find((x) => x.min);
  if (!w) { setStatus('No hidden windows.'); return; }
  restoreWin(w);
}

// ---------- Space: pick bottom-bar buttons with the arrow keys ----------
function barItems(w) {
  return w.regions.filter((r) => r.fn && !r.pane && !r.grab && !r.key.startsWith('pcvid') && !(w.kind === 'screen' && r.key === 'pcvid'));
}

function barRows(items) {
  const rows = [];
  for (const r of items.slice().sort((a, b) => a.y - b.y || a.x - b.x)) {
    const row = rows.find((q) => Math.abs(q.y - r.y) < 24);
    if (row) row.items.push(r); else rows.push({ y: r.y, items: [r] });
  }
  for (const row of rows) row.items.sort((a, b) => a.x - b.x);
  return rows;
}

function barTargetWin() {
  const a = activeWin();
  if (a && !a.min) return a;
  const sel = app.selected;
  if (sel && !sel.min && sel.kind !== 'nav') return sel;
  return app.navHidden ? null : app.nav;
}

function barSet(w, r) {
  const old = app.barNav ? app.barNav.win : null;
  app.barNav = { win: w, key: r.key, cx: r.x + r.w / 2, cy: r.y + r.h / 2 };
  if (old && old !== w) old.dirty = true;
  w.dirty = true;
}

function barStart() {
  const w = barTargetWin();
  if (!w) { setStatus('Nothing to pick buttons on.'); return; }
  const rows = barRows(barItems(w));
  if (!rows.length) { setStatus('No buttons on that window.'); return; }
  const row = w.kind === 'drawings' ? rows.find((q) => q.y >= BAR_Y - 4) || rows[rows.length - 1] : rows[0];
  barSet(w, row.items[0]);
  setStatus('Pick a button: arrow keys move, Enter presses, Space or Esc leaves.');
}

function barStop() {
  if (!app.barNav) return;
  const w = app.barNav.win;
  app.barNav = null;
  if (w) w.dirty = true;
}

// Returns true when the key was used.
function barKey(e) {
  const bn = app.barNav;
  if (!bn) return false;
  const w = bn.win;
  if (!app.wins.includes(w) || w.min) { app.barNav = null; return false; }
  if (e.ctrlKey || e.altKey || e.metaKey) return false;
  if (e.key === ' ' || e.key === 'Escape') { barStop(); setStatus('Left button picking.'); return true; }
  const nav = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];
  if (!nav.includes(e.key) && e.key !== 'Enter') return false;
  const rows = barRows(barItems(w));
  if (!rows.length) { barStop(); return true; }
  let ri = rows.findIndex((q) => q.items.some((r) => r.key === bn.key));
  let ci = ri >= 0 ? rows[ri].items.findIndex((r) => r.key === bn.key) : -1;
  if (ri < 0) { // the button changed under us: nearest one to where it was
    let best = Infinity;
    rows.forEach((q, i) => q.items.forEach((r, j) => { const d = Math.hypot(r.x + r.w / 2 - bn.cx, r.y + r.h / 2 - bn.cy); if (d < best) { best = d; ri = i; ci = j; } }));
  }
  if (e.key === 'Enter') {
    const r = rows[ri].items[ci];
    select(w);
    if (r.fn) r.fn(0.5, 0.5);
    return true;
  }
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    const items = rows[ri].items;
    const nx = (ci + (e.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length;
    barSet(w, items[nx]);
    return true;
  }
  const dir = e.key === 'ArrowDown' ? 1 : -1;
  const cx = rows[ri].items[ci].x + rows[ri].items[ci].w / 2;
  const nr = ri + dir;
  const pickIn = (q) => q.items.reduce((b, r) => (Math.abs(r.x + r.w / 2 - cx) < Math.abs(b.x + b.w / 2 - cx) ? r : b), q.items[0]);
  if (nr >= 0 && nr < rows.length) { barSet(w, pickIn(rows[nr])); return true; }
  // past the last row of a drawings window: onto the nav bar, and back
  const other = dir > 0 && w !== app.nav && !app.navHidden ? app.nav : dir < 0 && w === app.nav ? (activeWin() || app.selected) : null;
  if (other && !other.min && other.kind !== 'puck') {
    const orows = barRows(barItems(other));
    if (orows.length) { barSet(other, pickIn(dir > 0 ? orows[0] : orows[orows.length - 1])); return true; }
  }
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
  c.paneMode = false;
  if (c.win) {
    const r = regionAt(c.win, c.u, c.v);
    setHover(c.win, r ? r.key : null);
    c.paneMode = !!(r && r.pane && !app.mods.alt);
    // keep the rubber band following the cursor while tracing
    if (c.win.kind === 'drawings' && (app.lens || app.tk.boxStart || (app.tk.armedId && (app.tk.snap || (app.tk.draft.length && app.tk.draftWin === c.win))))) c.win.overDirty = true;
  }
}

function onMouseDelta(dx, dy) {
  const c = app.cursor;
  c.src = 'mouse';
  if (app.grab && app.grab.src === 'drag') {
    app.grab.yaw += dx * 0.0016;
    app.grab.pitch = THREE.MathUtils.clamp(app.grab.pitch - dy * 0.0016, -1.2, 1.2);
    return;
  }
  const g = app.gaze;
  // Gaze warp: if you are looking at a different window than the cursor is on,
  // the first mouse movement throws the cursor over to where you are looking.
  if (app.pan) { c.win = app.pan.win; } // dragging a drawing: stay on it
  else if (g.hit && (!c.win || (g.hit.win !== c.win && g.dwell > 0.15))) {
    c.win = g.hit.win; c.u = g.hit.u; c.v = g.hit.v;
    return;
  }
  if (!c.win) return;
  const k = app.precision ? PRECISION : 1;
  c.u = THREE.MathUtils.clamp(c.u + (dx * SENS * k) / c.win.cw, 0, 1);
  c.v = THREE.MathUtils.clamp(c.v - (dy * SENS * k) / c.win.ch, 0, 1);
}

function click(src, ctrl, button = 0) {
  const c = app.cursor;
  if (!c.win) return;
  if (app.barNav) barStop();
  select(c.win);
  const r = regionAt(c.win, c.u, c.v);
  if (app.textFocus && !(r && r.field)) { app.textFocus.win.dirty = true; app.textFocus = null; }
  if (!r) return;
  const grabSrc = src === 'ctrl' ? 'ctrl' : isGaze() ? (src === 'mouse' ? 'drag' : 'gaze') : 'mouse';
  // Inside the drawing the mouse steers the drawing (pan, zoom, place points).
  // Everywhere else, or with Alt held, it steers the window itself.
  if (r.pane && !(app.mods.alt && src !== 'ctrl')) {
    if (button === 1 && (app.tk.armedId || app.tk.boxTool) && src !== 'ctrl' && isGaze()) { app.precision = true; setStatus('Precision cursor: slow while the middle button is held.'); }
    else if (button === 1 || button === 2) { startPan(c.win, src, false); if (button === 2 && app.pan && (app.tk.armedId || app.tk.boxTool)) { const q = uvToPane(c.win, c.u, c.v); app.pan.rc = { px: q.px, py: q.py }; } }
    else if (app.tk.armedId || app.tk.boxTool) paneClick(c.win);
    else if (app.mods.ctrl && src !== 'ctrl') selectAt(c.win);
    else startPan(c.win, src, true); // a click without a drag selects the shape under the cursor
    return;
  }
  if (button !== 0) return;
  if (r.grab || r.pane) startGrab(c.win, grabSrc, ctrl);
  else if (r.fn) r.fn(c.u, c.v);
}

function startGrab(w, src, ctrl) {
  const o = src === 'ctrl' ? ctrlRay(ctrl).o : src === 'mouse' ? mouseRay().o : camera.getWorldPosition(new THREE.Vector3());
  const dist = Math.max(0.5, o.distanceTo(w.group.position));
  // Remember where on the ray the window sits, so it doesn't snap its centre to the ray.
  const d = src === 'ctrl' ? ctrlRay(ctrl).d : src === 'mouse' ? mouseRay().d : camera.getWorldDirection(new THREE.Vector3());
  const offset = w.group.position.clone().sub(o.clone().addScaledVector(d, dist));
  app.grab = { win: w, src, ctrl, dist, offset };
  if (src === 'drag') {
    // The mouse swings the window around you (at the same distance); the wheel moves it in and out.
    const v = w.group.position.clone().sub(camera.getWorldPosition(new THREE.Vector3()));
    app.grab.dist = Math.max(0.5, v.length());
    app.grab.yaw = Math.atan2(v.x, -v.z);
    app.grab.pitch = Math.asin(THREE.MathUtils.clamp(v.y / app.grab.dist, -1, 1));
  }
  w.follow = false;
  w.dirty = true;
}

function endGrab() {
  if (!app.grab) return;
  const w = app.grab.win;
  app.grab = null;
  if (w === app.nav) dropNav();
  w.dirty = true;
  markAll();
}

function updateGrab(dt) {
  const gr = app.grab;
  if (!gr) return;
  let o; let d;
  if (gr.src === 'ctrl') ({ o, d } = ctrlRay(gr.ctrl));
  else if (gr.src === 'mouse') ({ o, d } = mouseRay());
  else if (gr.src === 'drag') { o = camera.getWorldPosition(new THREE.Vector3()); d = new THREE.Vector3(Math.sin(gr.yaw) * Math.cos(gr.pitch), Math.sin(gr.pitch), -Math.cos(gr.yaw) * Math.cos(gr.pitch)); gr.offset.set(0, 0, 0); }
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
    if (w === app.nav) { off = tmpV.copy(app.navOff); q = tmpQ.setFromAxisAngle(X_AXIS, NAV_TILT); }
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
const cross = new THREE.Group();
for (const [sx, sy] of [[2.6, 0.12], [0.12, 2.6]]) {
  cross.add(new THREE.Mesh(new THREE.PlaneGeometry(sx, sy), new THREE.MeshBasicMaterial({ color: 0x66ff88, depthTest: false, transparent: true })));
}
cursorMesh.add(cross);
cursorMesh.children.forEach((m) => { m.renderOrder = 999; });
cross.children.forEach((m) => { m.renderOrder = 999; });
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
  const pane = !!c.paneMode;
  cross.visible = false;
  for (const w of app.wins) {
    if (!w.cross) continue;
    const on = pane && c.win === w && w.pane && w.pane.visible;
    w.cross.visible = !!on;
    if (on) {
      w.cross.material.uniforms.uCur.value.set(c.u, 1 - ((1 - c.v) * w.ch - PANE_Y) / PANE_H);
      w.cross.material.uniforms.uPx.value.set(w.cw, PANE_H);
      w.cross.material.uniforms.uColor.value.setHex(app.precision ? 0xffb000 : 0xff2d2d);
    }
  }
  cursorMesh.children[0].visible = !pane;
  cursorMesh.children[1].visible = !pane;
  cursorMesh.visible = !pane;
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
  if (e.button === 0 || e.button === 1) {
    if (e.button === 1) e.preventDefault();
    if (!isGaze()) {
      app.mouse.x = (e.clientX / window.innerWidth) * 2 - 1;
      app.mouse.y = -(e.clientY / window.innerHeight) * 2 + 1;
      app.mouse.have = true;
      app.cursor.src = 'mouse';
      updateCursor();
    }
    click('mouse', null, e.button);
  }
});
window.addEventListener('pointerup', (e) => {
  if (e.button === 2) lookDrag = false;
  if (e.button === 0 && app.grab && app.grab.src !== 'ctrl') endGrab();
  if (e.button === 1) app.precision = false;
  if (e.button === 0 || e.button === 1) endPan('mouse');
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
function wheelAction(deltaY, shift = app.mods.shift) {
  const k = deltaY > 0 ? 1 : -1;
  const w = app.cursor.win;
  const r = w ? regionAt(w, app.cursor.u, app.cursor.v) : null;
  if (app.grab) { // moving a window: wheel = nearer / farther, Shift + wheel = smaller / bigger
    if (shift) resizeWin(app.grab.win, k > 0 ? 0.96 : 1.04);
    else app.grab.dist = THREE.MathUtils.clamp(app.grab.dist * (k > 0 ? 1.06 : 0.94), 0.4, 10);
  }
  else if (w && r && r.pane && !app.mods.alt) zoomAt(w, k > 0 ? 1 / 1.15 : 1.15); // over the drawing: zoom the drawing
  else if (w && (w.kind === 'takeoffs' || w.kind === 'layouts') && !app.mods.alt) { w.scroll += k > 0 ? 2 : -2; w.dirty = true; }
  else if (w && w !== app.nav && w !== app.puck) resizeWin(w, k > 0 ? 0.95 : 1.05); // title bar, frame or Alt: resize the window
}
window.addEventListener('wheel', (e) => wheelAction(e.deltaY, e.shiftKey), { passive: true });

// Typing into a focused text box. Returns true if the key was used up by it.
function typeKey(e) {
  const f = app.textFocus;
  if (!f) return false;
  const w = f.win;
  const fld = f.field;
  if (e.key === 'Backspace') w[fld] = w[fld].slice(0, -1);
  else if (e.key === 'Enter' || e.key === 'Escape') { app.textFocus = null; setStatus('Done typing.'); }
  else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && w[fld].length < 120) w[fld] += e.key;
  w.dirty = true;
  return true;
}

window.addEventListener('keydown', (e) => {
  app.mods = { shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey };
  if (typeKey(e)) { e.preventDefault(); return; }
  if (barKey(e)) { e.preventDefault(); return; }
  if (e.key === ' ' && !e.ctrlKey && !e.altKey && !e.metaKey) { e.preventDefault(); barStart(); return; }
  if (takeoffKey(e)) { e.preventDefault(); return; }
  keys.add(e.key);
  if (e.key === 'h' || e.key === 'H') setNavHidden(!app.navHidden);
  else if ((e.key === 'm' || e.key === 'M') && !e.ctrlKey) { if (!app.lens) { app.lens = true; markOverlays(); } }
  else if (e.key === 'g' || e.key === 'G') { app.gazeMode = !app.gazeMode; setStatus(app.gazeMode ? 'Gaze-warp mouse mode ON (look with arrows).' : 'Desktop pointing mode.'); }
  else if (e.key === 'n' || e.key === 'N') newWin('drawings');
  else if (e.key === 'p' || e.key === 'P') setPassthrough(!app.passthrough);
  else if (e.key === 'Delete' && app.selected) closeWin(app.selected);
  else if (e.key === 'Escape') { if (app.grab) endGrab(); }
  else if (e.key === 'Tab') {
    e.preventDefault();
    const list = app.wins.filter((w) => w !== app.nav && w !== app.puck && !w.min);
    if (list.length) select(list[(list.indexOf(app.selected) + 1) % list.length]);
  }
});
window.addEventListener('blur', () => { if (app.lens) { app.lens = false; markOverlays(); } });
window.addEventListener('keyup', (e) => { if ((e.key === 'm' || e.key === 'M') && app.lens) { app.lens = false; markOverlays(); } keys.delete(e.key); app.mods = { shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey }; });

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

// ---------- PC screen window: the PC's screen streamed over WebRTC (signaling rides the relay) ----------
const screenState = { video: null, tex: null, pc: null, live: false, w: 0, h: 0, paired: false, remoteOn: false, code: '', heldKeys: new Set(), heldBtns: new Set(), pairMsg: '' };
app.screen = screenState;

function relaySend(obj) {
  if (app.ws && app.ws.readyState === 1) app.ws.send(JSON.stringify(obj));
}

function ensureScreenVideo() {
  if (screenState.video) return;
  const v = document.createElement('video');
  v.muted = true;
  v.autoplay = true;
  v.playsInline = true;
  v.setAttribute('playsinline', '');
  v.style.display = 'none';
  document.body.appendChild(v);
  v.addEventListener('resize', () => { screenState.w = v.videoWidth; screenState.h = v.videoHeight; markAll(); });
  screenState.video = v;
  screenState.tex = new THREE.VideoTexture(v);
  screenState.tex.colorSpace = THREE.SRGBColorSpace;
  screenState.tex.minFilter = THREE.LinearFilter;
  screenState.tex.generateMipmaps = false;
}

function setScreenLive(on) {
  if (screenState.live === on) return;
  screenState.live = on;
  markAll();
  setStatus(on ? 'PC screen connected.' : 'PC screen stopped.');
}

function closeScreenPc() {
  if (screenState.pc) { try { screenState.pc.close(); } catch (e) { /* already closed */ } screenState.pc = null; }
  if (screenState.video) screenState.video.srcObject = null;
  setScreenLive(false);
}

async function handleRtc(m) {
  if (m.k === 'offer' && typeof m.sdp === 'string') {
    ensureScreenVideo();
    closeScreenPc();
    const pc = new RTCPeerConnection({ iceServers: [] });
    screenState.pc = pc;
    pc.ontrack = (e) => {
      screenState.video.srcObject = e.streams[0] || new MediaStream([e.track]);
      const p = screenState.video.play();
      if (p && p.catch) p.catch(() => {});
      setScreenLive(true);
    };
    pc.onconnectionstatechange = () => {
      if (screenState.pc === pc && (pc.connectionState === 'failed' || pc.connectionState === 'closed' || pc.connectionState === 'disconnected')) setScreenLive(false);
    };
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      await new Promise((res) => {
        if (pc.iceGatheringState === 'complete') return res();
        const t = setTimeout(res, 2500);
        pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(); } });
      });
      relaySend({ t: 'rtc', k: 'answer', id: m.id, sdp: pc.localDescription.sdp });
    } catch (e) {
      setStatus('PC screen: could not connect.');
    }
  } else if (m.k === 'stop') {
    closeScreenPc();
  }
}

function openScreenWin() {
  const ex = app.wins.find((x) => x.kind === 'screen');
  if (ex) { select(ex); setStatus('The PC screen window is already open.'); return ex; }
  return newWin('screen');
}

// ---- remote control of the PC (needs pc-control.js, the pairing code, and the whole screen shared) ----
function pcIn(e) { relaySend({ t: 'pcc', k: 'in', code: screenState.code, ...e }); }

// Where on the shared screen the cursor is (0..1 both ways), or null when it is not over the PC screen.
function pcRemoteMap() {
  if (!screenState.remoteOn || screenState.surface === 'window') return null;
  const c = app.cursor, w = c.win;
  if (!w || w.kind !== 'screen' || !w.vid || !w.vid.visible) return null;
  const r = regionAt(w, c.u, c.v);
  if (!r || r.key !== 'pcvid') return null;
  const lx = (c.u - 0.5) * w.width - w.vid.position.x;
  const ly = (c.v - 0.5) * w.height - w.vid.position.y;
  const fx = lx / w.vid.scale.x + 0.5;
  const fy = 0.5 - ly / w.vid.scale.y;
  if (fx < 0 || fx > 1 || fy < 0 || fy > 1) return null;
  return { x: fx, y: fy };
}

function pcRemoteSet(on) {
  if (!app.pcc) { setStatus('Start pc-control.bat on the PC first.'); return; }
  if (!screenState.paired) { setStatus('Type the pairing code from the pc-control window first.'); return; }
  relaySend({ t: 'pcc', k: 'mode', m: on ? 'remote' : 'pc', code: screenState.code });
}
function pcPair(w) {
  const code = String(w.pcCode || '').replace(/\D/g, '');
  if (code.length !== 6) { setStatus('The pairing code is 6 digits (shown in the pc-control window).'); return; }
  screenState.code = code;
  relaySend({ t: 'pcc', k: 'pair', code });
}
function remoteReset() {
  screenState.remoteOn = false;
  screenState.heldKeys.clear();
  screenState.heldBtns.clear();
}
setInterval(() => { if (screenState.remoteOn) relaySend({ t: 'pcc', k: 'hb', code: screenState.code }); }, 1000);

// Clicking the PC screen hands the physical mouse and keyboard to the PC (needs pc-control.js running).
function pcTake(w, u, v) {
  if (!app.pcc) { setStatus('Start pc-control.bat on the PC first, then click the PC screen again.'); return; }
  if (!w.vid || !w.vid.visible) return;
  const lx = (u - 0.5) * w.width - w.vid.position.x;
  const ly = (v - 0.5) * w.height - w.vid.position.y;
  const fx = lx / w.vid.scale.x + 0.5;
  const fy = 0.5 - ly / w.vid.scale.y;
  const inside = fx >= 0 && fx <= 1 && fy >= 0 && fy <= 1;
  relaySend({ t: 'pcc', k: 'take', x: fx, y: fy, pos: inside && screenState.surface !== 'window' });
  setStatus('Mouse and keyboard handed to the PC. Press Ctrl+Alt+P to bring them back to the room.');
}

// A point-and-click number pad for the pairing code (no keyboard needed).
function drawKeypad(w, g) {
  const code = String(w.pcCode || '');
  const y0 = TB + STRIP;
  txt(g, 'Pairing code (shown in the pc-control window on the PC)', w.cw / 2, y0 + 110, 56, '#e8ebf0', true, 'center');
  let shown = '';
  for (let i = 0; i < 6; i++) shown += (i < code.length ? code[i] : '_') + ' ';
  txt(g, shown.trim(), w.cw / 2, y0 + 270, 150, '#ffd166', true, 'center');
  if (screenState.pairMsg) txt(g, screenState.pairMsg, w.cw / 2, y0 + 360, 52, '#ff8a65', false, 'center');
  const bw = 400, bh = 260, gap = 30;
  const x0 = w.cw / 2 - (3 * bw + 2 * gap) / 2;
  const by = y0 + 420;
  const press = (d) => { if (code.length < 6) w.pcCode = code + d; screenState.pairMsg = ''; if (w.pcCode.length === 6) pcPair(w); w.dirty = true; };
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'Clear', '0', 'Back'];
  keys.forEach((k, i) => {
    const x = x0 + (i % 3) * (bw + gap), y = by + Math.floor(i / 3) * (bh + gap);
    btn(w, g, x, y, bw, bh, k, () => { if (k === 'Clear') { w.pcCode = ''; screenState.pairMsg = ''; w.dirty = true; } else if (k === 'Back') { w.pcCode = code.slice(0, -1); w.dirty = true; } else press(k); }, { size: k.length > 1 ? 70 : 110 });
  });
}

function drawScreen(w, g) {
  const mode = !app.pcc ? '' : screenState.remoteOn ? '  |  REMOTE CONTROL ON' : screenState.padLocked === false ? '  |  mouse: PC (Ctrl+Alt+P = back to room)' : '  |  mouse: room (click the screen = PC)';
  drawTitle(w, g, 'PC screen' + mode);
  g.fillStyle = '#20242d';
  g.fillRect(0, TB, w.cw, STRIP);
  if (!app.pcc) txt(g, 'PC control: run pc-control.bat on the PC to let this window control it.', 30, TB + 64, 34, '#7d8596');
  else if (!screenState.paired) {
    txt(g, 'PC control needs the pairing code from the pc-control window.', 30, TB + 64, 32, '#c9ced8');
    btn(w, g, w.cw - 24 - 460, TB + 12, 460, STRIP - 24, w.keypad ? 'Close keypad' : 'Enter code...', () => { w.keypad = !w.keypad; w.pcCode = ''; w.dirty = true; }, { size: 38, active: !!w.keypad });
    if (screenState.pairMsg) txt(g, screenState.pairMsg, w.cw - 24 - 500, TB + 64, 32, '#ff8a65', false, 'right');
  } else {
    btn(w, g, 24, TB + 12, 760, STRIP - 24, screenState.remoteOn ? 'Remote control ON (click to stop)' : 'Turn on remote control', () => pcRemoteSet(!screenState.remoteOn), { size: 36, active: screenState.remoteOn });
    txt(g, screenState.remoteOn ? 'Cursor on the screen below = you are using the PC. Ctrl+Alt+K = emergency stop.' : 'Paired. Share the whole screen, then turn it on.', 810, TB + 64, 30, screenState.remoteOn ? '#7fe08a' : '#9aa3b5');
  }
  g.fillStyle = '#0b0d11';
  g.fillRect(0, TB + STRIP, w.cw, w.ch - TB - STRIP);
  if (w.keypad && app.pcc && !screenState.paired) { drawKeypad(w, g); return; }
  if (screenState.live) w.regions.push({ x: 0, y: TB + STRIP, w: w.cw, h: w.ch - TB - STRIP, key: 'pcvid', fn: (u, v) => pcTake(w, u, v) });
  if (!screenState.live) {
    if (screenState.padSharing) {
      txt(g, 'The PC is sharing, waiting for the video...', w.cw / 2, TB + 700, 70, '#e8ebf0', true, 'center');
      txt(g, `connection: ${screenState.padState || 'starting'}`, w.cw / 2, TB + 800, 48, '#ffd166', false, 'center');
      btn(w, g, w.cw / 2 - 250, TB + 850, 500, 110, 'Reconnect', () => { relaySend({ t: 'rtc', k: 'hello' }); setStatus('Asked the PC to send the screen again.'); }, { size: 46 });
    } else {
      txt(g, 'No PC screen yet', w.cw / 2, TB + 700, 90, '#e8ebf0', true, 'center');
      txt(g, 'On the PC, open  https://localhost:8443/pad.html  and click the big box', w.cw / 2, TB + 820, 48, '#9fd0ff', false, 'center');
      txt(g, '(it shares the screen and sends the mouse in one go).', w.cw / 2, TB + 885, 48, '#9fd0ff', false, 'center');
    }
    txt(g, app.pads > 0 ? 'The PC page is connected.' : 'The PC page is not connected yet.', w.cw / 2, TB + 1010, 44, app.pads > 0 ? '#7fe08a' : '#7d8596', false, 'center');
  }
}

function updateScreenWin(w) {
  const show = w.kind === 'screen' && screenState.live && screenState.tex && !(w.keypad && app.pcc && !screenState.paired);
  if (!w.vid) {
    if (!show) return;
    w.vid = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: screenState.tex, toneMapped: false }));
    w.vid.position.z = 0.004;
    w.group.add(w.vid);
  }
  w.vid.visible = !!show;
  if (!show) return;
  // fit the stream inside the area under the title bar, keeping its shape
  const areaH = ((w.ch - TB - STRIP) / w.ch) * w.height;
  const areaC = w.height / 2 - ((TB + STRIP + (w.ch - TB - STRIP) / 2) / w.ch) * w.height;
  const aspect = screenState.w && screenState.h ? screenState.w / screenState.h : 16 / 9;
  let sw = w.width;
  let sh = sw / aspect;
  if (sh > areaH) { sh = areaH; sw = sh * aspect; }
  w.vid.scale.set(sw, sh, 1);
  w.vid.position.y = areaC;
}

// ---------- input relay: the PC's mouse and keyboard, via /pad.html ----------
function relayMsg(m) {
  if (!m || typeof m !== 'object') return;
  if (m.t === 'peers') {
    const c = m.control || 0;
    if (c !== app.pcc) { app.pcc = c; markAll(); }
    const n = m.pads || 0;
    if (n !== app.pads) {
      app.pads = n;
      setStatus(n ? 'PC mouse/keyboard connected.' : 'PC mouse/keyboard disconnected.');
    }
  } else if (m.t === 'rtc') {
    handleRtc(m);
  } else if (m.t === 'pcc') {
    if (m.k === 'paired') { screenState.paired = !!m.ok; screenState.pairMsg = m.ok ? '' : (m.locked ? 'Too many wrong codes: restart pc-control.bat.' : 'Wrong code.'); if (m.ok) { setStatus('Paired with the PC helper.'); for (const sw of app.wins) if (sw.kind === 'screen') { sw.keypad = false; sw.pcCode = ''; } } else setStatus(screenState.pairMsg); markAll(); }
    else if (m.k === 'remote') {
      if (!m.on) { if (screenState.remoteOn) setStatus('Remote control off: the PC has its mouse and keyboard back.'); remoteReset(); if (m.err) setStatus(m.err); }
      else { screenState.remoteOn = true; setStatus('Remote control ON: put the cursor on the PC screen window to use the PC. Ctrl+Alt+K stops it.'); }
      markAll();
    }
    else if (m.k === 'lock') { screenState.padLocked = !!m.v; markAll(); }
    else if (m.k === 'sharing') { screenState.padSharing = !!m.v; screenState.padState = String(m.state || ''); markAll(); }
    else if (m.k === 'surface') { screenState.surface = m.surface === 'window' ? 'window' : 'monitor'; markAll(); }
  } else if (m.t === 'move' && Number.isFinite(m.dx) && Number.isFinite(m.dy)) {
    onMouseDelta(m.dx, m.dy);
    if (screenState.remoteOn) { const r = pcRemoteMap(); if (r) pcIn({ e: 'mv', x: r.x, y: r.y }); }
  } else if (m.t === 'mods') {
    app.mods = { shift: !!m.shift, ctrl: !!m.ctrl, alt: !!m.alt };
  } else if (m.t === 'down' && Number.isInteger(m.b)) {
    if (screenState.remoteOn) { const r = pcRemoteMap(); if (r) { pcIn({ e: 'mv', x: r.x, y: r.y }); pcIn({ e: 'b', b: m.b, d: 1 }); screenState.heldBtns.add(m.b); return; } }
    app.cursor.src = 'mouse';
    click('mouse', null, m.b);
  } else if (m.t === 'up' && Number.isInteger(m.b)) {
    if (screenState.heldBtns.has(m.b)) { pcIn({ e: 'b', b: m.b, d: 0 }); screenState.heldBtns.delete(m.b); return; }
    if (m.b === 1) app.precision = false;
    if (m.b === 0 && app.grab && app.grab.src !== 'ctrl') endGrab();
    endPan('mouse');
  } else if (m.t === 'wheel' && Number.isFinite(m.dy)) {
    if (screenState.remoteOn && pcRemoteMap()) { pcIn({ e: 'w', d: -m.dy }); return; }
    wheelAction(m.dy);
  } else if ((m.t === 'key' || m.t === 'mkey') && Number.isInteger(m.vk) && screenState.remoteOn && (m.down ? pcRemoteMap() : screenState.heldKeys.has(m.vk))) {
    if (m.down) screenState.heldKeys.add(m.vk); else screenState.heldKeys.delete(m.vk);
    pcIn({ e: 'k', vk: m.vk, sc: m.sc, ext: m.ext, d: m.down ? 1 : 0 });
  } else if (m.t === 'mkey') {
    // a modifier or an unnamed key while the cursor is not on the PC screen: nothing to do in the room
  } else if (m.t === 'key' && typeof m.key === 'string') {
    window.dispatchEvent(new KeyboardEvent(m.down ? 'keydown' : 'keyup', { key: m.key.slice(0, 20), shiftKey: !!m.shift, ctrlKey: !!m.ctrl, altKey: !!m.alt }));
  }
}

function connectRelay() {
  let ws;
  try { ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/relay?role=headset`); } catch (e) { return; }
  ws.onopen = () => { app.relayOpen = true; app.ws = ws; relaySend({ t: 'rtc', k: 'hello' }); };
  ws.onmessage = (e) => { try { relayMsg(JSON.parse(e.data)); } catch (err) { /* ignore bad message */ } };
  ws.onclose = () => {
    app.relayOpen = false;
    app.ws = null;
    remoteReset();
    if (app.pads) { app.pads = 0; app.nav.dirty = true; }
    setTimeout(connectRelay, 3000);
  };
  ws.onerror = () => {};
}
connectRelay();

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
  c.addEventListener('selectend', () => { if (app.grab && app.grab.ctrl === c) endGrab(); endPan('ctrl'); });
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
  if (!session) return;
  if (!app.grab) {
    // Pointing at a drawing: left stick pans it, right stick up/down zooms it.
    const cw = app.cursor.win;
    const r = cw ? regionAt(cw, app.cursor.u, app.cursor.v) : null;
    if (!cw || !r || !r.pane || !cw.view || app.cursor.src !== 'ctrl') return;
    for (const src of session.inputSources) {
      const a = src.gamepad && src.gamepad.axes;
      if (!a || a.length < 4) continue;
      if (src.handedness === 'left') {
        if (Math.abs(a[2]) > 0.15) cw.view.cx += (a[2] * dt * 900) / cw.view.zoom;
        if (Math.abs(a[3]) > 0.15) cw.view.cy += (a[3] * dt * 900) / cw.view.zoom;
      } else if (Math.abs(a[3]) > 0.15) {
        const k = Math.exp(-a[3] * dt * 1.6);
        zoomAt(cw, k);
      }
      clampView(cw, winSD(cw));
    }
    return;
  }
  for (const src of session.inputSources) {
    const a = src.gamepad && src.gamepad.axes;
    if (!a || a.length < 4) continue;
    if (Math.abs(a[3]) > 0.15) app.grab.dist = THREE.MathUtils.clamp(app.grab.dist + a[3] * dt * 1.2, 0.4, 10);
    if (Math.abs(a[2]) > 0.15) resizeWin(app.grab.win, 1 + a[2] * dt * 0.8);
  }
  // Left controller X/Y button toggles the nav bar (best-effort: button 4 or 5).
}

// ---------- real HammGrid data ----------
async function loadHammGrid() {
  try {
    const st = await (await fetch('/hg-status')).json();
    if (!st.configured) { setStatus('Sample data. Run "node setup-hammgrid.js" in the vr folder to link HammGrid.'); return; }
    const pr = await fetch('/hg/projects');
    if (!pr.ok) throw new Error(`projects ${pr.status}`);
    const project = (await pr.json()).projects[0];
    if (!project) { setStatus('HammGrid has no projects yet. Showing sample data.'); return; }
    const sr = await fetch(`/hg/projects/${project.id}/sheets`);
    if (!sr.ok) throw new Error(`sheets ${sr.status}`);
    const sheets = (await sr.json()).sheets.map((s) => ({
      id: s.id, number: s.sheet_number, title: s.current_title || '', versionId: s.current_version_id, discipline: s.discipline,
    }));
    if (!sheets.length) { setStatus(`Project ${project.name} has no sheets yet. Showing sample data.`); return; }
    useRealSheets(project, sheets);
    loadItems().catch((err) => setStatus(`Could not load take-off items: ${err.message}`));
    loadFlags();
    loadDocs();
    for (const w of app.wins) { if (w.kind === 'drawings') { w.mode = 'list'; w.sheetIdx = 0; } }
    pickFirstActive();
    markAll();
    setStatus(`Loaded ${sheets.length} sheets from ${project.name}.`);
  } catch (err) {
    setStatus(`Could not reach HammGrid (${err.message}). Showing sample data.`);
  }
}

// ---------- start up ----------
app.nav = addWin('nav');
app.puck = addWin('puck');
app.puck.group.visible = false;
loadNav();
app.loadedFromSave = loadLayout();
if (!app.loadedFromSave) preset('desk');
select(app.wins.find((w) => w !== app.nav && w !== app.puck));
setStatus(app.loadedFromSave ? 'Loaded your saved layout.' : 'Loaded the starter desk layout.');
// Start the nav bar in its place immediately.
{
  const f = headFrame();
  app.nav.group.position.copy(app.navOff.clone().applyAxisAngle(UP, f.yaw).add(f.pos));
  app.nav.group.quaternion.setFromAxisAngle(UP, f.yaw).multiply(new THREE.Quaternion().setFromAxisAngle(X_AXIS, NAV_TILT));
  app.puck.group.position.copy(app.nav.group.position);
}

// When a headset session starts, re-centre the starter layout around where you sit.
renderer.xr.addEventListener('sessionstart', () => {
  if (!app.loadedFromSave) setTimeout(() => preset('desk'), 700);
});

app.fn = {
    openScreenWin, minimizeWin, restoreWin, restoreLast, openLayoutsWin, saveNamedLayout, loadNamedLayout, barStart, barKey, serializeWins, pcRemoteMap, pcPair, pcRemoteSet, openDocument, closeDocView, docPage, setMarkupDoc, loadDocs, openLinkedDoc, startPin, savePin, peekPin, unpin, confirmPin, armMarkup, stopMarkup, markupClick, openLink, linkReturn, saveLink, deleteLink, hitLink, reloadLinks, startMarkupDrag, applyMarkupDrag, finishMarkupDrag, patchMarkupStyle, setMarkupText, multiAct, mkHandles, hitMarkup, openPhotoViewer, deleteMarkup, setMarkupVisibility, reloadMarkups, armAssembly, stopAssembly, placeAssembly, openAsmForm, saveAsm, deleteAsm, openAsmTemplates, openTplForm, saveTpl, deleteTpl, pickAsmTemplate, openFolderForm, saveFolder, deleteFolder, folderOrder, cycleFolder, loadItems, boxClick, setBoxTool, popOut, createFlag, loadFlags, gotoFlag, openFlagForm, saveFlag, deleteFlag, findFlagsWin, submitItem, openForm, selectAt, startContinue, startSubtract, deleteSel, undoLast, redoLast, parseLen, spacedPoints, fmtItemQty, takeoffKey, armItem, paneClick, finishDraft, startArc, undoStep, setSheetScale, winSD, zoomAt, startPan, endPan, updatePan, uvToPane, paneToSheet, loadItems }; // for debugging in the console
setImageLoadedHandler(markAll);
loadHammGrid();

let last = 0;
let perfN = 0, perfT = 0, perfWorst = 0;
renderer.setAnimationLoop((time) => {
  const dt = Math.min((time - last) / 1000, 0.1);
  if (last) { perfN++; perfWorst = Math.max(perfWorst, time - last); }
  last = time;
  if (!perfT) perfT = time;
  if (time - perfT >= 1000) {
    if (app.perf) {
      const mem = performance.memory ? `  heap ${Math.round(performance.memory.usedJSHeapSize / 1048576)}MB` : '';
      app.perfText = `${Math.round((perfN * 1000) / (time - perfT))} fps  worst ${Math.round(perfWorst)}ms  tex ${renderer.info.memory.textures}${mem}`;
      app.nav.dirty = true;
    }
    perfN = 0; perfWorst = 0; perfT = time;
  }
  if (!renderer.xr.isPresenting) {
    const r = 1.4 * dt;
    if (keys.has('ArrowLeft')) yaw += r;
    if (keys.has('ArrowRight')) yaw -= r;
    if (app.grab) {
      // While a window is held, Up/Down resize it instead of tilting the view.
      if (keys.has('ArrowUp')) resizeWin(app.grab.win, 1 + 0.6 * dt);
      if (keys.has('ArrowDown')) resizeWin(app.grab.win, 1 - 0.6 * dt);
    } else {
      if (keys.has('ArrowUp')) pitch = Math.min(1.3, pitch + r);
      if (keys.has('ArrowDown')) pitch = Math.max(-1.3, pitch - r);
    }
    applyLook();
  } else readSticks(dt);

  updateFollow(dt);
  updateGrab(dt);
  updatePan();
  updateGaze(dt);
  updateCursor();

  for (const w of app.wins) {
    if (w.kind === 'drawings') {
      const m = app.cursor.win === w ? (app.cursor.paneMode ? 'pane' : 'window') : null;
      if (w.ctrlMode !== m) { w.ctrlMode = m; w.dirty = true; }
    }
    if (w.min) continue;
    updatePane(w, time);
    if (w.kind === 'screen' || w.vid) updateScreenWin(w);
    if (w.dirty) { w.dirty = false; drawWin(w); w.tex.needsUpdate = true; }
    const active = w.id === app.activeSheetWinId && w.kind === 'drawings';
    w.frame.material.color.setHex(w === app.cursor.win && app.cursor.paneMode ? 0x43a047 : w === app.cursor.win && app.mods.alt && w.kind === 'drawings' ? 0xff9800 : w === app.selected ? 0x2f8fff : active ? 0xf0a030 : w.kind === 'nav' || w.kind === 'puck' ? 0x3a4050 : 0x2b303b);
  }
  updateCursorMesh();
  renderer.render(scene, camera);
});
