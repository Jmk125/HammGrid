// Tiny standalone static server for the VR prototype. No dependencies, and it
// does not touch the HammGrid server, database or data/ folder.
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
  } else {
    base = PUBLIC_DIR;
    rel = urlPath === '/' ? 'index.html' : urlPath.slice(1);
  }
  const full = path.normalize(path.join(base, rel));
  // Never serve anything outside the two allowed folders.
  if (full !== base && !full.startsWith(base + path.sep)) return null;
  return full;
}

function handler(req, res) {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    res.writeHead(400).end('Bad request');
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

server.listen(PORT, () => {
  const scheme = useTls ? 'https' : 'http';
  console.log(`HammGrid VR prototype (${useTls ? 'HTTPS' : 'plain HTTP - localhost only counts as secure'})`);
  console.log(`  ${scheme}://localhost:${PORT}`);
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) console.log(`  ${scheme}://${a.address}:${PORT}`);
    }
  }
});
