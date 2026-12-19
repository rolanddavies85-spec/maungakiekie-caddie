/* Kaddify service worker.
   Three independent caches so an app update never forces a re-download of course maps or imagery:
     SHELL  caddie-vN        app code (index.html, app.js, auth.js, style.css, icons). Bump N whenever the app code changes.
     MAPS   kaddify-maps-v1  Course Map Packs (courses.json, <id>/course.json, dem.bin, greens_hd.bin, trees.json), one copy per '?v=<rev>' version
     TILES  kaddify-tiles-v1 LINZ (NZ) + USGS NAIP (US) aerial tiles (cache-first, capped) */
const CACHE = 'caddie-v59';
const MAPS = 'kaddify-maps-v1', TILES = 'kaddify-tiles-v1', MAX_TILES = 1500;
const ASSETS = ['./', 'index.html', 'style.css?v=59', 'view3d.js?v=59', 'app.js?v=59', 'auth.js?v=59', 'manifest.json?v=59', 'manifest.json', 'icon-192.png?v=59', 'icon-512.png?v=59', 'icon-1024.png?v=59', 'apple-touch-icon.png?v=59', 'favicon.png?v=59'];
const PACK = /\/(courses\.json|course\.json|dem\.bin|greens_hd\.bin|trees\.json)$/;   // v47: + 0.5 m green micro-DEM

self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting())); });
// v47: the page posts {type:'SKIP_WAITING'} to a waiting worker so an update applies straight away (install already calls skipWaiting; this covers a worker parked in 'waiting')
self.addEventListener('message', e => { if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => ![CACHE, MAPS, TILES].includes(k)).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

// LINZ tiles are <img> (no-cors) requests. Re-fetch them with CORS (LINZ sends Access-Control-Allow-Origin: *) so the cache holds real, size-accountable
// responses instead of opaque ones. Keyed without the ?api= query so rotating the API key does not orphan the cache.
async function tileFetch(req) {
  const u = new URL(req.url), us = u.hostname === 'imagery.nationalmap.gov', key = u.origin + u.pathname + (us ? u.search : ''), c = await caches.open(TILES), hit = await c.match(key);   // USGS NAIP tiles are addressed by ?bbox=, so the query is part of the key
  if (hit) return hit;
  try {
    const res = await fetch(us ? key : key + u.search, { mode: 'cors', credentials: 'omit' });
    if (res.ok) { await c.put(key, res.clone()); const ks = await c.keys(); if (ks.length > MAX_TILES) await Promise.all(ks.slice(0, ks.length - MAX_TILES).map(k => c.delete(k))); }
    return res;
  } catch (err) { return Response.error(); }
}

// Map packs: the app requests <pack>?v=<rev>. A cached copy of that exact URL is final (cache-first); a new rev is fetched once and older revs of the same file are dropped.
// The courses.json index is network-first so new/updated courses show up as soon as the device is online.
async function packFetch(req) {
  const u = new URL(req.url), c = await caches.open(MAPS), isIndex = /courses\.json$/.test(u.pathname);
  const stale = () => c.match(req, { ignoreSearch: true });
  if (!isIndex) { const hit = await c.match(req); if (hit) return hit; }
  try {
    const res = await fetch(req);
    if (res.ok) {
      const old = (await c.keys()).filter(k => { const q = new URL(k.url); return q.origin === u.origin && q.pathname === u.pathname && q.search !== u.search; });
      await c.put(req, res.clone()); await Promise.all(old.map(k => c.delete(k)));
    }
    return res;
  } catch (err) { const m = await stale(); return m || Response.error(); }
}

self.addEventListener('fetch', e => {
  const r = e.request; if (r.method !== 'GET') return;
  const u = new URL(r.url);
  if (u.hostname === 'basemaps.linz.govt.nz' || u.hostname === 'imagery.nationalmap.gov') return e.respondWith(tileFetch(r));
  if (PACK.test(u.pathname)) return e.respondWith(packFetch(r));
  if (u.origin !== location.origin) return; // weather / Supabase / CDN: straight to the network (the app caches what it needs in localStorage)
  e.respondWith(fetch(r, { cache: 'no-cache' }).then(res => {
    if (res.ok) { const cp = res.clone(); caches.open(CACHE).then(c => c.put(r, cp)); }
    return res;
  }).catch(() => caches.match(r, { ignoreSearch: true }).then(m => m || caches.match('index.html'))));
});
