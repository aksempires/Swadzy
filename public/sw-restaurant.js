const CACHE_NAME = 'swadzy-restaurant-v4.1.2';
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
      .then((ks) => Promise.all(ks.filter((k) => k !== CACHE_NAME && k.startsWith('swadzy-restaurant-')).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('push', (e) => {
  let payload = {};
  try {
    payload = e.data ? e.data.json() : {};
  } catch (_) {
    payload = { notification: { title: 'Swadzy Update', body: e.data ? e.data.text() : '' } };
  }
  const notif = payload.notification || {};
  const data = payload.data || {};
  const title = notif.title || data.title || 'Swadzy – Food Delivery';
  const body = notif.body || data.body || 'You have a new order update.';
  const targetUrl = data.url || (payload.fcmOptions && payload.fcmOptions.link) || '/restaurant.html';
  const tag = notif.tag || data.tag || 'swadzy-push';

  e.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: notif.icon || '/assets/logo/icon-192.png',
      badge: '/assets/logo/favicon.png',
      tag,
      renotify: true,
      data: { url: targetUrl, orderId: data.orderId || null, type: data.type || 'order' }
    })
  );
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const targetUrl = (e.notification.data && e.notification.data.url) || '/restaurant.html';
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url.includes(targetUrl) && 'focus' in client) return client.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
    })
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
