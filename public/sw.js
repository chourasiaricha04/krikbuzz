// Offline support: the app shell and the last scorecard stay available without a network.
const CACHE = 'krikbuzz-v1';

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['/', '/manifest.webmanifest', '/icon.svg', '/icon-192.png'])).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

const save = async (req, res) => { if (res.ok) (await caches.open(CACHE)).put(req, res.clone()); return res; };

self.addEventListener('fetch', (e) => {
  const { request: req } = e;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.startsWith('/assets/')) {
    e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((r) => save(req, r))));
  } else if (req.mode === 'navigate') {
    e.respondWith(fetch(req).then((r) => save('/', r)).catch(() => caches.match('/')));
  } else if (/^\/api\/matches(\/[^/]+)?$/.test(url.pathname)) {
    // Network first. The header lets the app say how old an offline scorecard is.
    e.respondWith(fetch(req).then((r) => save(req, r)).catch(async () => {
      const hit = await caches.match(req);
      if (!hit) return Response.error();
      const headers = new Headers(hit.headers);
      headers.set('x-offline-copy', '1');
      return new Response(hit.body, { status: 200, headers });
    }));
  }
});

self.addEventListener('push', (e) => {
  const d = e.data?.json() ?? {};
  e.waitUntil(self.registration.showNotification(d.title ?? 'Krikbuzz Live', { body: d.body, tag: d.tag, icon: '/icon-192.png', data: { url: d.url ?? '/' } }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then((cs) => (cs[0] ? cs[0].focus() : self.clients.openWindow(e.notification.data.url))));
});
