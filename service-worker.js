// Fetch current application files; retain a fallback for offline use.
const APP_CACHE = 'centauri-dashboard-v4';
const APP_FILES = ['/', '/dashboard.html', '/dashboard.css', '/dashboard.js', '/cc2.js', '/replay.js', '/layout.js', '/vendor/mqtt.min.js', '/manifest.json'];
self.addEventListener('install', event => {
    event.waitUntil(caches.open(APP_CACHE).then(async cache => {
        await Promise.allSettled(APP_FILES.map(url => cache.add(new Request(url, { cache: 'reload' }))));
        await self.skipWaiting();
    }));
});
self.addEventListener('activate', event => {
    event.waitUntil((async () => {
        await caches.delete('pwa-cache');
        await self.clients.claim();
    })());
});
self.addEventListener('fetch', event => {
    const url = new URL(event.request.url);
    if (event.request.method !== 'GET' || url.origin !== self.location.origin || !APP_FILES.includes(url.pathname)) return;
    event.respondWith((async () => {
        const cache = await caches.open(APP_CACHE);
        try {
            const response = await fetch(event.request, { cache: 'no-cache' });
            // A full cache must not replace a fresh response with a stale one.
            if (response.ok) await cache.put(event.request, response.clone()).catch(() => { });
            return response;
        } catch (error) {
            // Both view loads dashboard.html with a query string.
            const cached = await cache.match(event.request) || await cache.match(event.request, { ignoreSearch: true });
            if (cached) return cached;
            throw error;
        }
    })());
});
