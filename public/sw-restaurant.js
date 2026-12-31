const CACHE_NAME = 'swadzy-restaurant-v4.0.4';
const PRECACHE_ASSETS = [
  '/offline.html',
  '/restaurant.html',
  '/manifest-restaurant.webmanifest',
  '/assets/logo/icon-192.png',
  '/assets/logo/favicon.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE_NAME).then((c) => c.addAll(PRECACHE_ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((ks) => Promise.all(ks.filter((k) => k !== CACHE_NAME && k.startsWith('swadzy-')).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const u = new URL(e.request.url);
  if (u.pathname.startsWith('/api/')) return;
  if (/googleapis|firebaseio|gstatic|cloudfunctions|razorpay|openstreetmap|jsdelivr|unpkg/.test(u.hostname)) return;

  if (e.request.mode === 'navigate' || /\.(js|css|html|webmanifest)$/i.test(u.pathname)) {
    e.respondWith(
      fetch(e.request)
        .then((r) => {
          if (r && r.status === 200 && r.type === 'basic') {
            const cp = r.clone();
            caches.open(CACHE_NAME).then((ca) => ca.put(e.request, cp));
          }
          return r;
        })
        .catch(() => caches.match(e.request).then((r) => r || (e.request.mode === 'navigate' ? caches.match('/offline.html') : undefined)))
    );
    return;
  }

  e.respondWith(
    caches.match(e.request).then((c) => c || fetch(e.request).then((r) => {
      if (r && r.status === 200 && r.type === 'basic') {
        const cp = r.clone();
        caches.open(CACHE_NAME).then((ca) => ca.put(e.request, cp));
      }
      return r;
    }).catch(() => c))
  );
});
