// Tiny standalone static server for the VR prototype. It does not touch the
// HammGrid server, database or data/ folder. The only dependency is `ws`, for the
// input relay: /pad.html on the PC sends its mouse and keyboard to the headset.
//
//   node server.js                       -> http://localhost:8443  (fine for a desktop browser)
//   VR_TLS_KEY=key.pem VR_TLS_CERT=cert.pem node server.js -> https on all interfaces
//
// WebXR needs a "secure context": https, or http://localhost. See README.md
// for ways to get a headset onto one of those.
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocketServer } = require('ws');
const { spawn } = require('child_process');

const PORT = Number(process.env.VR_PORT) || 8443;
const PUBLIC_DIR = path.join(__dirname, 'public');
const THREE_DIR = path.join(__dirname, 'node_modules', 'three');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

function mapToFile(urlPath) {
  let rel;
  let base;
  if (urlPath.startsWith('/vendor/three/')) {
    base = THREE_DIR;
    rel = urlPath.slice('/vendor/three/'.length);
  } else if (urlPath === '/vendor/takeoffFormulaCore.js') {
    // HammGrid's own formula engine, so quantities match the PC exactly.
    base = path.join(__dirname, '..', 'public', 'js');
    rel = 'takeoffFormulaCore.js';
  } else if (urlPath === '/vendor/takeoffOmit.js') {
    base = path.join(__dirname, '..', 'public', 'js');
    rel = 'takeoffOmit.js';
  } else if (urlPath === '/vendor/polygon-clipping.js') {
    base = path.join(__dirname, '..', 'public', 'vendor', 'polygon-clipping');
    rel = 'polygon-clipping.umd.min.js';
  } else {
    base = PUBLIC_DIR;
    rel = urlPath === '/' ? 'index.html' : urlPath.slice(1);
  }
  const full = path.normalize(path.join(base, rel));
  // Never serve anything outside the two allowed folders.
  if (full !== base && !full.startsWith(base + path.sep)) return null;
  return full;
}

// ---- HammGrid link: /hg/* is proxied to HammGrid's /api/* with the account saved by
// setup-hammgrid.js, so the headset never deals with logins or certificates. Only
// the paths below are reachable. Like the input relay, this lets anyone who can
// open the VR page use that account, so only run it on a network you trust.
const HG_FILE = process.env.VR_HG_CONFIG || path.join(__dirname, 'hammgrid.local.json');
const HG_ALLOWED = /^\/(projects|sheet-versions|sheets|take-off-items|take-off-instances|take-off-templates|take-off-folders|take-off-assembly-templates|flags|markups|documents|document-versions)(\/|\?|$)/;
let hgCfg = null;
try { hgCfg = JSON.parse(fs.readFileSync(HG_FILE, 'utf8')); } catch { hgCfg = null; }
let hgCookie = null;

function hgRaw(method, apiPath, headers, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(hgCfg.url + apiPath);
    const lib = u.protocol === 'https:' ? https : http;
    const r = lib.request({
      method, hostname: u.hostname, port: u.port, path: u.pathname + u.search,
      headers, rejectUnauthorized: false, // HammGrid on this PC uses a self-signed certificate
    }, resolve);
    r.on('error', reject);
    if (body && body.length) r.write(body);
    r.end();
  });
}

async function hgLogin() {
  const body = Buffer.from(JSON.stringify({ username: hgCfg.username, password: hgCfg.password }));
  const res = await hgRaw('POST', '/api/auth/login', { 'Content-Type': 'application/json', 'Content-Length': body.length }, body);
  res.resume();
  if (res.statusCode !== 200) { hgCookie = null; throw new Error(`HammGrid login failed (${res.statusCode})`); }
  const sc = res.headers['set-cookie'] || [];
  hgCookie = sc.map((c) => c.split(';')[0]).join('; ');
}

async function hgProxy(req, res, rest) {
  if (!hgCfg) { res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"error":"not configured"}'); return; }
  if (!HG_ALLOWED.test(rest)) { res.writeHead(403).end('Forbidden'); return; }
  const chunks = [];
  let size = 0;
  for await (const c of req) { size += c.length; if (size > 5e6) { res.writeHead(413).end(); return; } chunks.push(c); }
  const body = Buffer.concat(chunks);
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!hgCookie) await hgLogin();
      const headers = { Cookie: hgCookie };
      if (body.length) { headers['Content-Type'] = req.headers['content-type'] || 'application/json'; headers['Content-Length'] = body.length; }
      const up = await hgRaw(req.method, `/api${rest}`, headers, body);
      if (up.statusCode === 401 && attempt === 0) { up.resume(); hgCookie = null; continue; }
      const out = { 'Content-Type': up.headers['content-type'] || 'application/octet-stream', 'Cache-Control': up.headers['cache-control'] || 'no-cache' };
      res.writeHead(up.statusCode, out);
      up.pipe(res);
      return;
    }
  } catch (err) {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: String(err.message || err) }));
  }
}

// Page size (in PDF points) of a sheet version, read from its PDF with PyMuPDF. Take-off
// coordinates are stored relative to it, so VR needs it to match the PC viewer.
const pageSizeCache = new Map();

async function hgGetBuffer(apiPath) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!hgCookie) await hgLogin();
    const up = await hgRaw('GET', `/api${apiPath}`, { Cookie: hgCookie });
    if (up.statusCode === 401 && attempt === 0) { up.resume(); hgCookie = null; continue; }
    const chunks = [];
    for await (const c of up) chunks.push(c);
    return { status: up.statusCode, buf: Buffer.concat(chunks), type: String(up.headers['content-type'] || '') };
  }
  return { status: 401, buf: Buffer.alloc(0) };
}

function pdfPageSize(buf) {
  return new Promise((resolve, reject) => {
    const py = spawn(process.env.PYTHON_PATH || 'python', ['-I', '-c',
      'import sys,fitz\nfitz.TOOLS.mupdf_display_errors(False)\nd=fitz.open(stream=sys.stdin.buffer.read(),filetype="pdf")\nr=d[0].rect\nprint(r.width,r.height)']);
    let out = '';
    py.stdout.on('data', (d) => { out += d; });
    py.on('error', reject);
    py.on('close', (code) => {
      const [w, h] = out.trim().split(/\s+/).map(Number);
      if (code === 0 && w > 0 && h > 0) resolve({ w, h }); else reject(new Error('could not read page size'));
    });
    py.stdin.on('error', () => {});
    py.stdin.end(buf);
  });
}

async function pageSizeHandler(res, versionId) {
  try {
    if (!hgCfg) { res.writeHead(503).end('{}'); return; }
    if (!pageSizeCache.has(versionId)) {
      const r = await hgGetBuffer(`/sheet-versions/${versionId}/pdf`);
      if (r.status !== 200) { res.writeHead(r.status).end('{}'); return; }
      pageSizeCache.set(versionId, await pdfPageSize(r.buf));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(pageSizeCache.get(versionId)));
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: String(err.message || err) }));
  }
}


// Sharp tile of a sheet: renders just the visible fraction of the PDF at high resolution
// (PyMuPDF), so deep zoom stays crisp instead of stretching the 4000px preview.
const pdfCache = new Map();
async function pdfBuffer(versionId) {
  if (pdfCache.has(versionId)) { const b = pdfCache.get(versionId); pdfCache.delete(versionId); pdfCache.set(versionId, b); return b; }
  const r = await hgGetBuffer(`/sheet-versions/${versionId}/pdf`);
  if (r.status !== 200) return null;
  pdfCache.set(versionId, r.buf);
  if (pdfCache.size > 6) pdfCache.delete(pdfCache.keys().next().value);
  return r.buf;
}
// Documents (RFIs, submittals, specs...): any page of a document version, whole or as a sharp tile.
const docCache = new Map();
async function docBuffer(versionId) {
  if (docCache.has(versionId)) { const b = docCache.get(versionId); docCache.delete(versionId); docCache.set(versionId, b); return b; }
  const r = await hgGetBuffer(`/document-versions/${versionId}/pdf`);
  if (r.status !== 200) return null;
  const t = r.type.toLowerCase();
  const ft = t.includes('pdf') ? 'pdf' : t.includes('png') ? 'png' : t.includes('webp') ? 'webp' : t.includes('gif') ? 'gif' : t.includes('bmp') ? 'bmp' : t.includes('tif') ? 'tiff' : t.includes('jp') ? 'jpg' : 'pdf';
  const b = { buf: r.buf, ft };
  docCache.set(versionId, b);
  if (docCache.size > 4) docCache.delete(docCache.keys().next().value);
  return b;
}
function pyRun(code, args, input) {
  return new Promise((resolve, reject) => {
    const py = spawn(process.env.PYTHON_PATH || 'python', ['-I', '-c', code, ...args.map(String)]);
    const chunks = [];
    py.stdout.on('data', (d) => chunks.push(d));
    py.on('error', reject);
    py.on('close', (c) => { const out = Buffer.concat(chunks); if (c === 0 && out.length) resolve(out); else reject(new Error('render failed')); });
    py.stdin.on('error', () => {});
    py.stdin.end(input);
  });
}
const DOC_HEAD = 'import sys,fitz\nfitz.TOOLS.mupdf_display_errors(False)\nft=sys.argv[1]\npg=int(sys.argv[2])\nd=fitz.open(stream=sys.stdin.buffer.read(),filetype=ft)\npg=max(1,min(pg,len(d)))\np=d[pg-1]\nr=p.rect\n';
const DOC_INFO = DOC_HEAD + 'print(len(d),r.width,r.height)';
const DOC_TILE = DOC_HEAD + 'fx,fy,fw,fh,px=map(float,sys.argv[3:8])\nc=fitz.Rect(r.x0+fx*r.width,r.y0+fy*r.height,r.x0+(fx+fw)*r.width,r.y0+(fy+fh)*r.height)\nz=px/c.width\npm=p.get_pixmap(matrix=fitz.Matrix(z,z),clip=c,alpha=False)\nsys.stdout.buffer.write(pm.tobytes("png"))';
let docBusy = Promise.resolve();
function docJob(fn) { const run = docBusy.then(fn, fn); docBusy = run.catch(() => {}); return run; }
async function docHandler(res, kind, versionId, query) {
  try {
    if (!hgCfg) { res.writeHead(503).end(); return; }
    const q = new URLSearchParams(query);
    const page = Math.max(1, parseInt(q.get('page') || '1', 10) || 1);
    const doc = await docBuffer(versionId);
    if (!doc) { res.writeHead(404).end(); return; }
    if (kind === 'info') {
      const out = await docJob(() => pyRun(DOC_INFO, [doc.ft, page], doc.buf));
      const [pages, w, h] = String(out).trim().split(/\s+/).map(Number);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ pages, w, h }));
      return;
    }
    let [fx, fy, fw, fh, px] = kind === 'page' ? [0, 0, 1, 1, Number(q.get('px') || 3072)] : ['x', 'y', 'w', 'h', 'px'].map((k) => Number(q.get(k)));
    if (![fx, fy, fw, fh, px].every(Number.isFinite) || fw <= 0 || fh <= 0) { res.writeHead(400).end(); return; }
    fx = Math.max(0, Math.min(1, fx)); fy = Math.max(0, Math.min(1, fy));
    fw = Math.min(fw, 1 - fx); fh = Math.min(fh, 1 - fy);
    px = Math.max(256, Math.min(4096, Math.round(px)));
    const png = await docJob(() => pyRun(DOC_TILE, [doc.ft, page, fx, fy, fw, fh, px], doc.buf));
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-cache' }).end(png);
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: String(err.message || err) }));
  }
}

let tileBusy = Promise.resolve();
function renderTile(buf, fx, fy, fw, fh, px) {
  const job = () => new Promise((resolve, reject) => {
    const code = 'import sys,fitz\nfitz.TOOLS.mupdf_display_errors(False)\nfx,fy,fw,fh,px=map(float,sys.argv[1:6])\nd=fitz.open(stream=sys.stdin.buffer.read(),filetype="pdf")\np=d[0]\nr=p.rect\nc=fitz.Rect(r.x0+fx*r.width,r.y0+fy*r.height,r.x0+(fx+fw)*r.width,r.y0+(fy+fh)*r.height)\nz=px/c.width\npm=p.get_pixmap(matrix=fitz.Matrix(z,z),clip=c,alpha=False)\nsys.stdout.buffer.write(pm.tobytes("png"))';
    const py = spawn(process.env.PYTHON_PATH || 'python', ['-I', '-c', code, fx, fy, fw, fh, px].map(String));
    const chunks = [];
    py.stdout.on('data', (d) => chunks.push(d));
    py.on('error', reject);
    py.on('close', (c) => { const out = Buffer.concat(chunks); if (c === 0 && out.length) resolve(out); else reject(new Error('tile render failed')); });
    py.stdin.on('error', () => {});
    py.stdin.end(buf);
  });
  const run = tileBusy.then(job, job);   // one render at a time (RAM-friendly)
  tileBusy = run.catch(() => {});
  return run;
}
async function tileHandler(res, versionId, query) {
  try {
    if (!hgCfg) { res.writeHead(503).end(); return; }
    const q = new URLSearchParams(query);
    const num = (k) => Number(q.get(k));
    let [fx, fy, fw, fh, px] = ['x', 'y', 'w', 'h', 'px'].map(num);
    if (![fx, fy, fw, fh, px].every(Number.isFinite) || fw <= 0 || fh <= 0) { res.writeHead(400).end(); return; }
    fx = Math.max(0, Math.min(1, fx)); fy = Math.max(0, Math.min(1, fy));
    fw = Math.min(fw, 1 - fx); fh = Math.min(fh, 1 - fy);
    px = Math.max(256, Math.min(4096, Math.round(px)));
    const buf = await pdfBuffer(versionId);
    if (!buf) { res.writeHead(404).end(); return; }
    const png = await renderTile(buf, fx, fy, fw, fh, px);
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-cache' }).end(png);
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: String(err.message || err) }));
  }
}

function handler(req, res) {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    res.writeHead(400).end('Bad request');
    return;
  }
  if (urlPath === '/hg-status') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ configured: Boolean(hgCfg) }));
    return;
  }
  const dm = urlPath.match(/^\/vr\/doc\/(info|page|tile)\/(\d+)$/);
  if (dm) { docHandler(res, dm[1], dm[2], req.url.split('?')[1] || ''); return; }
  const tl = urlPath.match(/^\/vr\/tile\/(\d+)$/);
  if (tl) { tileHandler(res, tl[1], req.url.split('?')[1] || ''); return; }
  const ps = urlPath.match(/^\/vr\/page-size\/(\d+)$/);
  if (ps) { pageSizeHandler(res, ps[1]); return; }
  if (urlPath.startsWith('/hg/')) {
    const q = req.url.indexOf('?');
    hgProxy(req, res, urlPath.slice(3) + (q >= 0 ? req.url.slice(q) : ''));
    return;
  }
  const file = mapToFile(urlPath);
  if (!file) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404).end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
}

const keyPath = process.env.VR_TLS_KEY;
const certPath = process.env.VR_TLS_CERT;
const useTls = Boolean(keyPath && certPath);

const server = useTls
  ? https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, handler)
  : http.createServer(handler);

// ---- input relay: PC companion page (role=pad) -> headset page (role=headset) ----
// Anyone on the network who opens /pad.html can drive the headset. Fine for a
// prototype on a home network; do not leave it running on a shared one.
const wss = new WebSocketServer({ noServer: true, maxPayload: 65536 });
const pads = new Set();
const headsets = new Set();
const controls = new Set(); // pc-control.js helper(s): only ever from this PC (loopback)

function lanIp() {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return '127.0.0.1';
}

// The address a peer can be reached at: loopback means "this PC", so use its LAN address.
let headsetFacingIp = ''; // the PC address the headset itself used to reach this server (right network, not WSL/VPN)
function realIp(addr) {
  const ip = String(addr || '').replace(/^::ffff:/, '');
  return ip === '::1' || ip === '127.0.0.1' || !ip ? (headsetFacingIp || lanIp()) : ip;
}

function isLoopback(addr) {
  const ip = String(addr || '').replace(/^::ffff:/, '');
  return ip === '::1' || ip === '127.0.0.1';
}

function sendJson(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function announce() {
  for (const p of pads) sendJson(p, { t: 'peers', headsets: headsets.size, control: controls.size });
  for (const h of headsets) sendJson(h, { t: 'peers', pads: pads.size, control: controls.size });
}

server.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname !== '/relay') { socket.destroy(); return; }
  const wanted = u.searchParams.get('role');
  const role = wanted === 'pad' ? 'pad' : wanted === 'control' ? 'control' : 'headset';
  // The PC-control helper can click and move the cursor on this PC, so it is only
  // accepted from this machine itself, never from the network.
  if (role === 'control' && !isLoopback(req.socket.remoteAddress)) { socket.destroy(); return; }
  const group = role === 'pad' ? pads : role === 'control' ? controls : headsets;
  wss.handleUpgrade(req, socket, head, (ws) => {
    group.add(ws);
    if (role === 'headset') { const li = String(req.socket.localAddress || '').replace(/^::ffff:/, ''); if (li && li !== '::1' && li !== '127.0.0.1') headsetFacingIp = li; }
    const remoteAddr = req.socket.remoteAddress;
    ws.on('message', (data) => {
      let text = data.toString();
      // WebRTC hides LAN addresses behind random ".local" names that the Quest may not be
      // able to resolve; swap them for the sender's real address.
      const peerIp = realIp(remoteAddr);
      if (text.includes('.local')) text = text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.local/g, peerIp);
      if (text.startsWith('{"t":"rtc"')) { // diagnostics for screen-share trouble (no pixels, just kinds and addresses)
        try {
          const cands = (text.match(/a=candidate:[^\\]*/g) || []).map((c) => c.split(' ').slice(4, 8).join(' '));
          fs.appendFileSync(path.join(os.tmpdir(), 'hammgrid-vr-relay.log'), `${new Date().toISOString()} ${role} from ${remoteAddr} rtc ${(text.match(/"k":"(\w+)"/) || [])[1]} headsetIp=${headsetFacingIp} cands=${cands.join(' | ')}\n`);
        } catch (e) { /* diagnostics only */ }
      }
      const isPcc = text.startsWith('{"t":"pcc"');
      if (role === 'control') { // the helper talks to the PC page and the headset
        if (isPcc) { for (const x of [...pads, ...headsets]) if (x.readyState === 1) x.send(text); }
        // in remote-control mode the helper carries the PC's mouse and keyboard to the headset, like the pad page does
        else if (/^\{"t":"(move|down|up|wheel|key|mkey|mods)"/.test(text)) { for (const x of headsets) if (x.readyState === 1) x.send(text); }
        return;
      }
      if (role === 'pad') {
        // screen-share signalling goes only to the newest headset page, so an old tab left open cannot answer instead of it
        const targets = text.startsWith('{"t":"rtc"') ? [[...headsets].pop()] : [...headsets];
        for (const h of targets) if (h && h.readyState === 1) h.send(text);
        if (isPcc) for (const c of controls) if (c.readyState === 1) c.send(text);
        return;
      }
      // the headset may only answer the PC page's screen sharing (rtc) or talk to the PC-control helper (pcc)
      if (text.startsWith('{"t":"rtc"')) {
        for (const p of pads) if (p.readyState === 1) p.send(text);
      } else if (isPcc) {
        for (const c of controls) if (c.readyState === 1) c.send(text);
      }
    });
    ws.on('close', () => { group.delete(ws); announce(); });
    ws.on('error', () => {});
    announce();
  });
});

server.listen(PORT, () => {
  const scheme = useTls ? 'https' : 'http';
  console.log(`HammGrid VR prototype (${useTls ? 'HTTPS' : 'plain HTTP - localhost only counts as secure'})`);
  console.log(`  ${scheme}://localhost:${PORT}`);
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) console.log(`  ${scheme}://${a.address}:${PORT}`);
    }
  }
  console.log(`  PC mouse/keyboard companion: ${scheme}://localhost:${PORT}/pad.html`);
});
