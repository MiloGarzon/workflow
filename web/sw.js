// Service worker: abre el app shell sin conexión.
const CACHE = 'ff-v25';
const SHELL = [
  './', 'index.html', 'manifest.json', 'brand-icon.png', 'apple-touch-icon.png',
  'doc.css?v=25', 'app.css?v=25',
  'config.js?v=25', 'sync-plan.js?v=25', 'drive.js?v=25', 'auth.js?v=25',
  'sync.js?v=25', 'team.js?v=25', 'account.js?v=25', 'cameras.js?v=25', 'defaults.js?v=25',
  'web.js?v=25', 'renderer.js?v=25', 'app.js?v=25'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      // cache: 'reload' salta la caché HTTP: una versión nueva nunca precachea archivos viejos
      .then((c) => c.addAll(SHELL.map((p) => new Request(new URL(p, self.registration.scope).href, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // googleapis, accounts.google.com, etc.

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const isNav = req.mode === 'navigate';
    const key = isNav ? new URL('index.html', self.registration.scope).href : req;
    const cached = await cache.match(key, isNav ? undefined : { ignoreSearch: false });
    const refresh = fetch(req).then((res) => {
      if (res && res.ok && res.type === 'basic') cache.put(key, res.clone());
      return res;
    });
    if (cached) { refresh.catch(() => {}); return cached; }
    try { return await refresh; }
    catch (e) {
      if (isNav) { const fallback = await cache.match(key); if (fallback) return fallback; }
      throw e;
    }
  })());
});
