// Offline shell for THE Travel Club. Caches the pages so that they load without a
// network. API answers are never cached here: prices and account data must be
// live, and the app itself keeps the trip briefings, with the date they were saved.
const CACHE = 'ttc-shell-v4';
const SHELL = ['/app', '/privacy', '/terms', '/manifest.webmanifest', '/icon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // Only handle same-origin GETs; never intercept cross-origin requests.
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;

  // Prices and account data must be live.
  if (url.pathname.startsWith('/v1/') || url.pathname === '/health' || url.pathname === '/ready' || url.pathname === '/metrics') return;

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        // An error page must not replace a page that worked.
        if (response.ok && !url.search) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy)).catch(() => {});
        }
        return response;
      })
      .catch(() => caches.match(event.request, { ignoreSearch: true }).then((cached) => cached || caches.match('/app')))
  );
});

// A watched price reached its target. The message arrives empty (see
// src/utils/webPush.js), so the text is fixed.
self.addEventListener('push', (event) => {
  event.waitUntil(self.registration.showNotification('A price you watch reached your target', {
    body: 'See it under Account, Price watches.',
    icon: '/icon.svg',
    tag: 'price-watch'
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window' }).then((windows) => (windows.length ? windows[0].focus() : self.clients.openWindow('/app#account')))
  );
});
