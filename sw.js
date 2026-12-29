// Sert l'application depuis le cache (hors ligne) et la met à jour en arrière-plan :
// une nouvelle version publiée apparaît au lancement suivant.
const CACHE = 'podcasts-v1';
const FILES = ['./', 'style.css', 'app.js', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const key = e.request.mode === 'navigate' ? './' : e.request;
    const hit = await cache.match(key);
    const update = fetch(e.request, { cache: 'no-cache' }).then(async r => {
      if (r.ok) await cache.put(key, r.clone());
      return r;
    });
    if (!hit) return update;
    e.waitUntil(update.catch(() => {}));
    return hit;
  })());
});
