// Offline support. App files (the editor included, in vendor/): network first, cache as fallback, so
// updates show up. Pinned stylesheets on jsDelivr: cache first, since versioned URLs never change.
// Everything is looked up in this version's cache only, never in a leftover older one.
// GitHub API calls are never cached.
const CACHE = 'scratch-v56';
const SHELL = ['./', './index.html', './app.js', './store.js', './github.js', './styles.css', './vendor/crepe-common.css', './vendor/crepe.js',
  './manifest.webmanifest', './fonts/PaperMono.woff2', './fonts/EBGaramond-latin.woff2',
  './fonts/EBGaramond-Italic-latin.woff2', './icons/icon.svg', './icons/icon-192.png', './icons/icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'no-cache' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.hostname === 'api.github.com') return;

  if (url.hostname === 'cdn.jsdelivr.net') {
    e.respondWith(caches.open(CACHE).then(c => c.match(req)).then(hit => hit || fetch(req).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return res;
    })));
    return;
  }

  if (url.origin === location.origin) {
    // no-cache: always check with the server (a cheap "not modified" when nothing changed), so a new
    // version isn't held back by the browser's own 10-minute cache of GitHub Pages files.
    e.respondWith(fetch(req, { cache: 'no-cache' }).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return res;
    }).catch(() => caches.open(CACHE).then(c => c.match(req, { ignoreSearch: true }).then(hit => hit || c.match('./index.html')))));
  }
});
