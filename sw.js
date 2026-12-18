const CACHE = 'caddie-v14';
// Core shell + Maungakiekie (default) precached; Titoki course.json/dem.bin and courses.json are cached on first
// successful fetch (runtime cache below) so install stays fast. Titoki is also pre-warmed after install, best-effort.
const ASSETS = ['./', 'index.html', 'style.css', 'app.js', 'manifest.json', 'data/courses.json', 'data/course.json', 'data/dem.bin',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'];
const LATER = ['data/whangamata-titoki/course.json', 'data/whangamata-titoki/dem.bin'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS).then(() => { c.addAll(LATER).catch(() => {}); })).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || u.origin !== location.origin) return; // weather API etc: straight to network (app caches in localStorage)
  e.respondWith(fetch(r).then(res => {
    if (res.ok) { const cp = res.clone(); caches.open(CACHE).then(c => c.put(r, cp)); }
    return res;
  }).catch(() => caches.match(r, { ignoreSearch: true }).then(m => m || caches.match('index.html'))));
});
