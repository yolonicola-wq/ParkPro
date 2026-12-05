// Service Worker: ParkPro funktioniert auch ohne Empfang (Tiefgarage, Tunnel).
// - App-Dateien und eigene Daten: zuerst Netz, sonst Cache
// - Kartenbibliothek, Kartenstile, Schriften: einmal laden, im Hintergrund auffrischen
// - Kartenkacheln (Karte + Satellit): aus dem Cache, sobald einmal gesehen (begrenzte Anzahl)
// - Live-Daten (Belegung, Routing, Suche): nur online – veraltete Live-Daten wären irreführend
const CACHE = 'parkpro-v29';
const EXT = 'parkpro-ext-v1';
const TILES = 'parkpro-tiles-v1';
const MAX_TILES = 4000; // ca. 60–120 MB, ältere werden verdrängt
const SHELL = ['./', 'index.html', 'css/app.css', 'js/app.js', 'js/data.js', 'js/geo.js', 'js/planner.js', 'js/streets.js', 'js/conditional.js', 'js/learn.js', 'js/nav.js', 'js/icons.js', 'js/car.js', 'icons/icon-180.png', 'icon.svg', 'manifest.webmanifest'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  const keep = new Set([CACHE, EXT, TILES]);
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => !keep.has(k)).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

const isTile = (u) => (u.hostname === 'tiles.openfreemap.org' && /\.pbf$/.test(u.pathname) && !u.pathname.startsWith('/fonts/'))
  || (u.hostname === 'wmts.geo.admin.ch' && /swissimage/.test(u.pathname));
const isStatic = (u) => u.hostname === 'unpkg.com'
  || (u.hostname === 'tiles.openfreemap.org' && !isTile(u)); // Stile, TileJSON, Schriften, Sprites

async function cacheFirst(req, name) {
  const c = await caches.open(name);
  const hit = await c.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) {
    c.put(req, res.clone());
    trimTiles(c);
  }
  return res;
}
async function staleWhileRevalidate(req, name) {
  const c = await caches.open(name);
  const hit = await c.match(req);
  const net = fetch(req).then(res => { if (res.ok) c.put(req, res.clone()); return res; }).catch(() => hit);
  return hit || net;
}
let trimming = false;
async function trimTiles(c) {
  if (trimming || Math.random() > 0.02) return; // nur gelegentlich prüfen
  trimming = true;
  try {
    const keys = await c.keys();
    for (let i = 0; i < keys.length - MAX_TILES; i++) await c.delete(keys[i]); // älteste zuerst
  } finally { trimming = false; }
}

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin === location.origin) {
    // Immer beim Server nachfragen (304 ist billig) – sonst mischt der Browser-Cache neue HTML mit alter CSS
    const req = e.request.mode === 'navigate' ? new Request(e.request.url, { cache: 'no-cache' }) : new Request(e.request, { cache: 'no-cache' });
    e.respondWith(
      fetch(req).then(res => {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy));
        return res;
      }).catch(() => caches.match(e.request))
    );
  } else if (isTile(url)) {
    e.respondWith(cacheFirst(e.request, TILES));
  } else if (isStatic(url)) {
    e.respondWith(staleWhileRevalidate(e.request, EXT));
  }
  // alles andere (Live-Daten, Routing, Suche): normal übers Netz
});
