const CACHE_NAME = 'swadzy-customer-v4.0.3-pwa';
const PRECACHE_ASSETS = [
  '/offline.html',
  '/manifest.webmanifest',
  '/assets/logo/icon-192.png',
  '/assets/logo/favicon.png'
];
const PARTNER_PATH_RE = /^\/(Restaurant|Kitchen|Rider|Admin|restaurant\.html|kitchen\.html|rider\.html|admin\.html)(\/|$)/i;
const EXTERNAL_BYPASS_RE = /googleapis|firebaseio|gstatic|cloudfunctions|razorpay|openstreetmap|project-osrm|unpkg\.com|jsdelivr/;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE_NAME).then((c) => c.addAll(PRECACHE_ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((ks) => Promise.all(
        ks.filter((k) => k.startsWith('swadzy-customer-') || k.startsWith('swadzy-static-'))
          .filter((k) => k !== CACHE_NAME)
          .map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const u = new URL(e.request.url);
  if (u.origin !== self.location.origin) return;
  if (u.pathname.startsWith('/api/')) return;
  // Never intercept partner panel routes or partner service workers
  if (PARTNER_PATH_RE.test(u.pathname)) return;
  if (EXTERNAL_BYPASS_RE.test(u.hostname)) return;

  if (e.request.mode === 'navigate' || /\.(js|css|html)$/i.test(u.pathname)) {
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
