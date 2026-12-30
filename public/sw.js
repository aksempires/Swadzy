const CACHE_NAME = 'swadzy-static-v3.5.1';
const STATIC_ASSETS = [
  '/', '/index.html', '/offline.html', '/manifest.webmanifest',
  '/css/tokens.css', '/css/base.css', '/css/portals.css',
  '/assets/logo/swadzy-logo.png', '/assets/logo/icon-192.png', '/assets/logo/icon-512.png', '/assets/logo/favicon.png'
];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE_NAME).then((c) => c.addAll(STATIC_ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const u = new URL(e.request.url);
  if (/googleapis|firebaseio|cloudfunctions|razorpay/.test(u.hostname)) return;
  if (e.request.mode === 'navigate') {
    e.respondWith(fetch(e.request).catch(() => caches.match(e.request).then((r) => r || caches.match('/offline.html'))));
    return;
  }
  e.respondWith(caches.match(e.request).then((c) => c || fetch(e.request).then((r) => {
    if (r && r.status === 200 && r.type === 'basic') { const cp = r.clone(); caches.open(CACHE_NAME).then((ca) => ca.put(e.request, cp)); }
    return r;
  }).catch(() => c)));
});
