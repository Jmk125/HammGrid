// Step 1 of the VR take-off room: one sheet floating in front of you, with a
// built-in test chart so you can judge whether drawing text is readable.
import * as THREE from 'three';
import { VRButton } from 'three/addons/webxr/VRButton.js';

// Headset sharpness near the centre of view, in pixels per degree. Approximate:
// Quest 2 is around 20, Quest 3 around 25. Used only for the readout.
const HEADSET_PPD = 20;

const state = {
  distance: 1.5, // metres from the eyes to the sheet
  width: 1.8,    // metres, sheet width
  aspect: 3 / 2, // width / height (a 36x24 in sheet)
  texWidth: 4096,
};

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.xr.enabled = true;
renderer.xr.setReferenceSpaceType('local-floor');
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x15171c);
const camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.05, 50);
camera.position.set(0, 1.3, 0);

const grid = new THREE.GridHelper(12, 24, 0x3a4050, 0x262a33);
scene.add(grid);

// The sheet: a flat plane, bright and unlit so the white paper stays white.
const sheetMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
const sheet = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), sheetMat);
const frame = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: 0x2b303b }));
scene.add(frame, sheet);

// A small label under the sheet so the numbers show inside the headset too.
const labelCanvas = document.createElement('canvas');
labelCanvas.width = 1024;
labelCanvas.height = 128;
const labelTex = new THREE.CanvasTexture(labelCanvas);
labelTex.colorSpace = THREE.SRGBColorSpace;
const label = new THREE.Mesh(new THREE.PlaneGeometry(0.8, 0.1), new THREE.MeshBasicMaterial({ map: labelTex, transparent: true }));
scene.add(label);

function setTexture(tex, aspect, texWidth) {
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  if (sheetMat.map) sheetMat.map.dispose();
  sheetMat.map = tex;
  sheetMat.color.set(0xffffff);
  sheetMat.needsUpdate = true;
  state.aspect = aspect;
  state.texWidth = texWidth;
  layout();
}

// Test chart: lines of text at known pixel heights, plus a rough plan with
// dimension strings, so you can see what size of text is comfortable to read.
function makeTestChart() {
  const W = 4096;
  const H = 2731;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, W, H);
  g.strokeStyle = '#000';
  g.lineWidth = 6;
  g.strokeRect(60, 60, W - 120, H - 120);

  // Title block, bottom right.
  g.strokeRect(W - 700, H - 420, 580, 300);
  g.fillStyle = '#000';
  g.font = 'bold 44px Arial';
  g.fillText('A101  FIRST FLOOR PLAN', W - 680, H - 340);
  g.font = '28px Arial';
  g.fillText('Lincoln Elementary - sample sheet', W - 680, H - 290);
  g.fillText('36 x 24 in at 4096 px wide', W - 680, H - 250);

  // Text ladder.
  const sizes = [60, 44, 32, 24, 18, 14, 11, 9];
  g.fillStyle = '#000';
  let y = 160;
  for (const px of sizes) {
    g.font = `${px}px Arial`;
    g.fillText(`${px} px: DOOR 104  3'-0" x 7'-0"  HM FRAME, 20 GA   CMU 8"  GWB 5/8" TYPE X  SEE A-501`, 140, y);
    y += px * 1.9 + 14;
  }

  // Rough floor plan with dimensions.
  g.lineWidth = 10;
  g.strokeRect(1500, 220, 1700, 1300);
  g.lineWidth = 6;
  g.beginPath();
  g.moveTo(2300, 220); g.lineTo(2300, 1100);
  g.moveTo(1500, 900); g.lineTo(2300, 900);
  g.moveTo(2300, 1100); g.lineTo(3200, 1100);
  g.stroke();
  g.lineWidth = 3;
  g.font = '22px Arial';
  const dims = [["24'-6\"", 1900, 200], ["28'-0\"", 2750, 200], ["19'-4\"", 1470, 560], ["14'-2\"", 3230, 1300]];
  for (const [t, x, yy] of dims) g.fillText(t, x, yy);
  g.font = '16px Arial';
  g.fillText('CLASSROOM 104', 1620, 520);
  g.fillText('CORRIDOR', 2600, 700);
  g.fillText('STOR. 105', 1620, 1200);
  g.font = '12px Arial';
  g.fillText('1/8" = 1\'-0"   NOTE: VERIFY ALL DIMENSIONS IN FIELD', 1500, 1580);
  g.font = '10px Arial';
  g.fillText('GENERAL NOTE 4: PROVIDE FIRE-RATED CAULK AT ALL RATED PARTITION HEAD-OF-WALL JOINTS', 1500, 1620);

  // Alignment ticks along the edges help show distortion.
  g.lineWidth = 2;
  for (let x = 200; x < W - 200; x += 200) { g.beginPath(); g.moveTo(x, 100); g.lineTo(x, 130); g.stroke(); }
  return new THREE.CanvasTexture(c);
}

function layout() {
  const w = state.width;
  const h = w / state.aspect;
  const eye = 1.3;
  sheet.scale.set(w, h, 1);
  sheet.position.set(0, eye, -state.distance);
  frame.scale.set(w + 0.06, h + 0.06, 1);
  frame.position.set(0, eye, -state.distance - 0.002);
  label.position.set(0, eye - h / 2 - 0.12, -state.distance);
  updateReadout();
}

function updateReadout() {
  // Angular height of text drawn at 10 px tall in the 4096 px texture.
  const textM = (10 / state.texWidth) * state.width;
  const deg = (2 * Math.atan(textM / (2 * state.distance)) * 180) / Math.PI;
  const headsetPx = deg * HEADSET_PPD;
  const widthDeg = (2 * Math.atan(state.width / (2 * state.distance)) * 180) / Math.PI;
  const text = `Sheet ${state.width.toFixed(2)} m wide at ${state.distance.toFixed(2)} m.`
    + ` Fills ${widthDeg.toFixed(0)} deg. 10 px text = ${deg.toFixed(2)} deg, about ${headsetPx.toFixed(0)} headset pixels tall.`;
  document.getElementById('readout').textContent = text;

  const g = labelCanvas.getContext('2d');
  g.clearRect(0, 0, labelCanvas.width, labelCanvas.height);
  g.fillStyle = 'rgba(15,17,22,.85)';
  g.fillRect(0, 0, labelCanvas.width, labelCanvas.height);
  g.fillStyle = '#9fd0ff';
  g.font = '34px Arial';
  g.fillText(`${state.width.toFixed(2)} m wide, ${state.distance.toFixed(2)} m away`, 24, 50);
  g.fillText(`10 px text = ${deg.toFixed(2)} deg (about ${headsetPx.toFixed(0)} headset px)`, 24, 100);
  labelTex.needsUpdate = true;
}

// Loading your own image (a rendered sheet preview, for example).
function loadImageUrl(url, name = '') {
  const status = document.getElementById('vrstatus');
  status.textContent = `Loading ${name || 'image'}...`;
  new THREE.TextureLoader().load(
    url,
    (tex) => {
      const img = tex.image;
      setTexture(tex, img.width / img.height, img.width);
      status.textContent = `Loaded ${name || 'image'}: ${img.width} x ${img.height} px.`;
    },
    undefined,
    () => { status.textContent = `Could not load ${name || 'that file'}. Images only (WebP, PNG, JPG), not PDF.`; },
  );
}
document.getElementById('file').addEventListener('change', (e) => {
  const f = e.target.files[0];
  if (f) loadImageUrl(URL.createObjectURL(f), f.name);
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  const f = e.dataTransfer.files[0];
  if (f) loadImageUrl(URL.createObjectURL(f), f.name);
});

// Desktop controls: drag to look, wheel for distance, shift+wheel for size.
let yaw = 0;
let pitch = 0;
let dragging = false;
renderer.domElement.addEventListener('pointerdown', () => { dragging = true; });
window.addEventListener('pointerup', () => { dragging = false; });
window.addEventListener('pointermove', (e) => {
  if (!dragging || renderer.xr.isPresenting) return;
  yaw -= e.movementX * 0.003;
  pitch = Math.max(-1.2, Math.min(1.2, pitch - e.movementY * 0.003));
  camera.rotation.set(pitch, yaw, 0, 'YXZ');
});
window.addEventListener('wheel', (e) => {
  const dir = Math.sign(e.deltaY);
  if (e.shiftKey) state.width = Math.max(0.3, Math.min(6, state.width * (dir > 0 ? 0.95 : 1.05)));
  else state.distance = Math.max(0.4, Math.min(8, state.distance * (dir > 0 ? 1.05 : 0.95)));
  layout();
}, { passive: true });

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// Headset: sticks adjust the sheet. Thumbstick axes are [2] (x) and [3] (y).
let lastTime = 0;
function readSticks(dt) {
  const session = renderer.xr.getSession();
  if (!session) return;
  let changed = false;
  for (const src of session.inputSources) {
    const axes = src.gamepad && src.gamepad.axes;
    if (!axes || axes.length < 4) continue;
    const x = Math.abs(axes[2]) > 0.15 ? axes[2] : 0;
    const y = Math.abs(axes[3]) > 0.15 ? axes[3] : 0;
    if (y) { state.distance = Math.max(0.4, Math.min(8, state.distance + y * dt * 1.0)); changed = true; }
    if (x) { state.width = Math.max(0.3, Math.min(6, state.width * (1 + x * dt * 0.8))); changed = true; }
  }
  if (changed) layout();
}

renderer.setAnimationLoop((time) => {
  const dt = Math.min((time - lastTime) / 1000, 0.1);
  lastTime = time;
  if (renderer.xr.isPresenting) readSticks(dt);
  renderer.render(scene, camera);
});

// Start with the built-in test chart, or an image from ?img=URL.
setTexture(makeTestChart(), 3 / 2, 4096);
const imgParam = new URLSearchParams(location.search).get('img');
if (imgParam) loadImageUrl(imgParam);

// Enter-VR button, and a plain-language note if the browser can't do VR here.
const vrbtn = document.getElementById('vrbtn');
vrbtn.appendChild(VRButton.createButton(renderer));
const status = document.getElementById('vrstatus');
if (!navigator.xr) {
  status.textContent = window.isSecureContext
    ? 'This browser has no WebXR, so VR is not available here.'
    : 'VR needs a secure connection (https, or localhost). See vr/README.md.';
}
