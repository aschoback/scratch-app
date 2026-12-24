// Offline support. App files: network first, cache as fallback (so updates show up).
// Pinned CDN files (the editor library): cache first, since versioned URLs never change.
// GitHub API calls are never cached.
const CACHE = 'scratch-v41';
const SHELL = ['./', './index.html', './app.js', './store.js', './github.js', './styles.css', './vendor/crepe-common.css',
  './manifest.webmanifest', './fonts/PaperMono.woff2', './fonts/EBGaramond-latin.woff2',
  './fonts/EBGaramond-Italic-latin.woff2', './fonts/SlopSans.woff2', './icons/icon.svg', './icons/icon-192.png', './icons/icon-512.png'];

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

  if (url.hostname === 'esm.sh' || url.hostname === 'cdn.jsdelivr.net') {
    e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => {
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
    }).catch(() => caches.match(req, { ignoreSearch: true }).then(hit => hit || caches.match('./index.html'))));
  }
});
