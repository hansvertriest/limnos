/**
 * @mechanic offline-shell
 * @responsibility Let the Limnos UI install as an app and open offline: precache the app shell (the page, its bundle, the manifest and the icons), serve it network-first, and leave everything else to the network.
 * @hides The cache name and its version, the shell list, network-first with the cache as fallback, and which requests are never touched: anything not GET, other origins, `/api/*`, event streams (`text/event-stream`), dyffle's pages and every other path outside the shell.
 * @interface served from `/sw.js` (root scope) by StaticFiles; registered by `main.tsx` in a secure context.
 * @rejected Workbox or a build-generated precache manifest: the shell is a handful of fixed paths.
 * @rejected Cache-first: a rebuilt bundle would only show after a second reload.
 * @invariant `/api/*` and event streams always go to the network, never to the cache.
 */

// Bump the version when the shell list changes: activate deletes every older limnos-shell cache.
const CACHE = 'limnos-shell-v3';
const CACHE_PREFIX = 'limnos-shell-';

/** The app shell, by path. The page is kept under `/index.html`, whichever path loaded it. */
const SHELL = [
  '/index.html',
  '/assets/main.js',
  '/assets/main.css',
  '/manifest.webmanifest',
  '/icons/favicon.svg',
  '/icons/icon-32.png',
  '/icons/apple-touch-icon.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
];

/** The cache key of a request the worker answers, or undefined when it leaves it to the network. */
function shellKey(request) {
  if (request.method !== 'GET') {
    return undefined;
  }
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) {
    return undefined;
  }
  if ((request.headers.get('accept') ?? '').includes('text/event-stream')) {
    return undefined;
  }
  // The app routes by hash, so its page is only ever `/` (or `/index.html`).
  if (url.pathname === '/' || url.pathname === '/index.html') {
    return request.mode === 'navigate' ? '/index.html' : undefined;
  }
  return SHELL.includes(url.pathname) ? url.pathname : undefined;
}

/** Network first, so a rebuilt bundle shows on reload; the cached copy when the server is gone. */
async function networkFirst(request, key) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request);
    if (response.ok) {
      await cache.put(key, response.clone());
    }
    return response;
  } catch (error) {
    const cached = await cache.match(key);
    if (cached !== undefined) {
      return cached;
    }
    throw error;
  }
}

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => name.startsWith(CACHE_PREFIX) && name !== CACHE).map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const key = shellKey(event.request);
  if (key !== undefined) {
    event.respondWith(networkFirst(event.request, key));
  }
});
