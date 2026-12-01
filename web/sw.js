// Service worker: abre el app shell sin conexión.
const CACHE = 'ff-v22';
const SHELL = [
  './', 'index.html', 'manifest.json', 'brand-icon.png', 'apple-touch-icon.png',
  'doc.css?v=22', 'app.css?v=22',
  'config.js?v=22', 'sync-plan.js?v=22', 'drive.js?v=22', 'auth.js?v=22',
  'sync.js?v=22', 'team.js?v=22', 'account.js?v=22', 'cameras.js?v=22', 'defaults.js?v=22',
  'web.js?v=22', 'renderer.js?v=22', 'app.js?v=22'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(SHELL.map((p) => new URL(p, self.registration.scope).href)))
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
