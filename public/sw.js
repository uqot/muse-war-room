/* Muse Amigos Service Worker — Phase 1 (PWA foundation).
 *
 * Strategy:
 * - HTML navigations: network-first, cache fallback (offline shell).
 * - Versioned static assets (?v=...): cache-first (immutable per version).
 * - Other same-origin static files (icons, manifest): stale-while-revalidate.
 * - /api/* and WebSocket upgrades: NEVER cached, straight to network.
 *
 * Updates: a new SW waits; the page shows an update prompt and only
 * posts SKIP_WAITING when the user accepts — never force-refresh.
 * Bump CACHE_VERSION together with the asset ?v= version on each deploy.
 */
const CACHE_VERSION = '20261222id';
const CACHE_NAME = `muse-amigos-v${CACHE_VERSION}`;
const CORE_ASSETS = [
  '/',
  `/styles.css?v=${CACHE_VERSION}`,
  `/i18n.js?v=${CACHE_VERSION}`,
  `/app.js?v=${CACHE_VERSION}`,
  `/qr.js?v=${CACHE_VERSION}`,
  '/manifest.json',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png',
  '/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(CORE_ASSETS))
      .catch(() => {
        /* A single missing asset must not block SW installation. */
      })
  );
  // No skipWaiting here: updates wait for the user's tap in the page.
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => name.startsWith('muse-amigos-') && name !== CACHE_NAME)
          .map((name) => caches.delete(name))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // API + realtime traffic: always live, never cached.
  if (url.pathname.startsWith('/api/')) return;
  if (request.headers.get('upgrade') === 'websocket') return;

  // Only handle same-origin; cross-origin (fonts etc.) goes to network.
  if (url.origin !== self.location.origin) return;

  // HTML navigations: network-first so a fresh deploy is seen at once.
  if (request.mode === 'navigate' || url.pathname === '/' || url.pathname.endsWith('.html')) {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(request);
          const cache = await caches.open(CACHE_NAME);
          cache.put('/', fresh.clone());
          return fresh;
        } catch {
          const cached = await caches.match('/');
          if (cached) return cached;
          throw new Error('offline and no cached shell');
        }
      })()
    );
    return;
  }

  // Versioned assets are immutable: cache-first.
  if (url.searchParams.has('v')) {
    event.respondWith(
      (async () => {
        const cached = await caches.match(request);
        if (cached) return cached;
        const fresh = await fetch(request);
        if (fresh.ok) {
          const cache = await caches.open(CACHE_NAME);
          cache.put(request, fresh.clone());
        }
        return fresh;
      })()
    );
    return;
  }

  // Everything else same-origin (icons, manifest): stale-while-revalidate.
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(request);
      const network = fetch(request)
        .then((fresh) => {
          if (fresh.ok) cache.put(request, fresh.clone());
          return fresh;
        })
        .catch(() => cached);
      return cached || network;
    })()
  );
});

/* Web Push: payload carries generic copy only (no message content). */
self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  const title = data.title || 'Muse Amigos';
  const options = {
    body: data.body || '',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: data.tag || 'muse-amigos',
    renotify: true,
    data: { url: data.url || '/' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = new URL(
    (event.notification.data && event.notification.data.url) || '/',
    self.location.origin
  ).href;
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });
      for (const client of clients) {
        if (new URL(client.url).origin === self.location.origin) {
          await client.focus();
          if ('navigate' in client) {
            try {
              await client.navigate(targetUrl);
            } catch {
              /* focus alone is fine */
            }
          }
          return;
        }
      }
      await self.clients.openWindow(targetUrl);
    })()
  );
});
