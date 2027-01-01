const CACHE_NAME = 'aks-minimart-v4';
const STATIC_ASSETS = [
  '/manifest.json',
  '/js/map-engine.js?v=1',
  '/lib/leaflet/leaflet.css',
  '/lib/leaflet/leaflet.js',
  '/lib/maplibre/maplibre-gl.css',
  '/lib/maplibre/maplibre-gl.js',
  '/lib/maplibre-leaflet/leaflet-maplibre-gl.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = event.request.url;
  if (event.request.method !== 'GET' || url.includes('/api/')) {
    return;
  }
  // Never intercept or scrape external map tile providers; let browser HTTP cache respect provider headers
  if (!url.startsWith(self.location.origin)) {
    return;
  }
  // Cache-first for immutable /lib/ static map bundles
  if (url.includes('/lib/')) {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        if (cached) return cached;
        return fetch(event.request).then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(event.request, copy)).catch(() => {});
          }
          return res;
        });
      })
    );
    return;
  }
  event.respondWith(
    fetch(event.request).catch(() => caches.match(event.request))
  );
});
