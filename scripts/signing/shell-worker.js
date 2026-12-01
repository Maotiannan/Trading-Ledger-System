const stem = '__STEM__';
const cacheName = 'ledger-signing:' + stem;
const assets = ['.html', '.css', '.js'].map(ext => stem + ext);
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await cache.addAll(assets.map(url => new Request(url, {credentials:'omit', cache:'reload'})));
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name.startsWith('ledger-signing:') && name !== cacheName) await caches.delete(name);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', event => {
  const req = event.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (assets.includes(url.pathname) && !url.search) {
    event.respondWith(caches.open(cacheName).then(c => c.match(url.pathname)).then(r => r || fetch(req)));
  } else if (req.mode === 'navigate' && /^\/receipt-generator\/[\w-]+\/?$/.test(url.pathname)) {
    // The generic shell works online too: it fetches current permissions and the
    // ticket itself. Never depend on a navigation network timeout to boot it.
    event.respondWith(caches.open(cacheName).then(c => c.match(stem + '.html')).then(r => r || fetch(req)));
  }
});
