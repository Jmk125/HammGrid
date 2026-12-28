// App-shell cache only (HTML/CSS/JS/vendor). Sheet/thumbnail/markup data is
// deliberately NOT handled here - it lives in IndexedDB/OPFS (see
// js/offline-store.js) so it can be queried structurally and isn't subject
// to the opaque HTTP cache eviction CLAUDE.md warns about. This worker's job
// is only "make the app itself installable and load with no network."

// Bump this on every deploy that changes any precached file. It's the only
// thing that forces already-visited browsers to drop a stale cache - see
// the fetch handler below for why that alone used to not be enough. Also
// note install() below fails closed: cache.addAll() rejects the whole
// install if ANY url here 404s (e.g. a renamed/deleted page), so keep this
// list in sync with public/ or the service worker stops updating entirely.
const CACHE_NAME = 'app-shell-v86';

const PRECACHE_URLS = [
  '/',
  '/login.html',
  '/dashboard.html',
  '/viewer.html',
  '/sheet.html',
  '/documents.html',
  '/shares.html',
  '/activity.html',
  '/project-settings.html',
  '/document-view.html',
  '/flags.html',
  '/css/style.css',
  '/js/api.js',
  '/js/login.js',
  '/js/dashboard.js',
  '/js/shell.js',
  '/js/viewer.js',
  '/js/sheet.js',
  '/js/markups.js',
  '/js/documents.js',
  '/js/offline-store.js',
  '/js/pwa.js',
  '/js/shares.js',
  '/js/activity.js',
  '/js/project-settings.js',
  '/js/document-view.js',
  '/js/pinToDrawing.js',
  '/js/flags.js',
  // Imported (not <script>-tagged) modules the sheet viewer needs offline -
  // without these precached, a device that hadn't happened to fetch one
  // yet would fail the whole module graph offline, not just that feature.
  '/js/photoOutbox.js',
  '/js/photoPinDefaultFolder.js',
  '/js/docPicker.js',
  '/js/textbox.js',
  '/js/zoomPan.js',
  '/js/pinnedDetails.js',
  '/js/fragmentPicker.js',
  '/js/paneOrder.js',
  '/js/earthwork.js',
  '/js/earthworkCalc.js',
  '/js/takeoffAdvancedFields.js',
  '/js/takeoffColorRuleCore.js',
  '/js/takeoffColorRuleUI.js',
  '/js/takeoffDefaultFolder.js',
  '/js/takeoffFormula.js',
  '/js/takeoffFormulaCore.js',
  '/js/draggable.js',
  '/js/scalePrompt.js',
  '/js/tips.js',
  '/js/tipsData.js',
  '/help.html',
  '/js/help.js',
  '/js/takeoffOmit.js',
  '/js/takeoffHistory.js',
  '/js/sheetFind.js',
  '/js/schedule.js',
  '/js/takeoffAlternates.js',
  '/js/takeoffAlternatesCore.js',
  '/js/scheduleModel.js',
  '/css/schedule.css',
  '/vendor/polygon-clipping/polygon-clipping.umd.min.js',
  '/vendor/delaunator/delaunator.min.js',
  '/vendor/pdfjs/pdf.min.mjs',
  '/vendor/pdfjs/pdf.worker.min.mjs',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((n) => n !== CACHE_NAME).map((n) => caches.delete(n))))
      .then(() => self.clients.claim())
  );
});

// Network-first, cache as the offline fallback - NOT cache-first. This is an
// actively-developed app; cache-first silently froze already-visited
// browsers on whatever HTML/JS existed at first-visit time, since nothing
// here has content-hashed filenames to bust on change. Every successful
// online fetch refreshes the cache, so the offline fallback still stays
// reasonably current.
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.pathname.startsWith('/api/')) {
    return; // let the browser handle it normally
  }

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return response;
      })
      // ignoreSearch matters a lot here: this app has no client-side
      // router, so navigating to a *different* sheet/document/project is a
      // real page load of e.g. /sheet.html?projectId=11&sheetId=819 - the
      // precached entry is the bare '/sheet.html' with no query string.
      // Cache.match()'s default (ignoreSearch: false) treats those as
      // different cache keys, so this returned undefined for every
      // navigation whose URL had params - i.e. every one except whichever
      // exact page happened to already be open - and
      // event.respondWith(undefined) is exactly what Safari surfaced as
      // "Returned response is null." The sheet itself opening fine while
      // online (a live fetch, unrelated to this) made it look like the
      // drawing data just hadn't synced, when actually the app shell for
      // that page could never even load offline in the first place.
      .catch(() => caches.match(event.request, { ignoreSearch: true }))
  );
});
