/**
 * Kilo Remote service worker — a classic script at the scope `/` (registered by pwa.js).
 *
 * It makes the app installable and keeps the shell — the page, its scripts, styles, the manifest
 * and the icons — available when the bridge is not reachable. The bridge API is never touched:
 * `/api/*`, the event stream included, always goes to the network and nothing from the API is
 * cached; the shell is public anyway (the page asks for the PIN itself).
 *
 * Strategies: navigations, scripts and styles — network first (the bridge serves them with
 * `no-cache`); images, the manifest and the fonts — stale-while-revalidate.
 * The cache is filled when the worker is installed; a changed sw.js installs afresh and replaces it.
 */
const CACHE = 'kilo-remote-shell-v1';

/** The shell: every file of `public/` except this worker (test/sw.test.ts checks the list). */
const SHELL = [
  './',
  './app.js',
  './notify.js',
  './pwa.js',
  './style.css',
  './golos-latin.woff2',
  './golos-cyrillic.woff2',
  './golos-latin-ext.woff2',
  './manifest.webmanifest',
  './icon.svg',
  './icon-32.png',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-192.png',
  './icon-maskable-512.png',
  './apple-touch-icon.png',
];

/** Relative URLs of the worker resolve against its own address (`/sw.js`). */
const SHELL_URLS = SHELL.map((url) => new URL(url, self.location.href).href);
/** The page: every same-origin navigation is this one file (the routing lives in the hash). */
const PAGE_URL = SHELL_URLS[0];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL_URLS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith('kilo-remote-') && key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  // other origins and the bridge API (the event stream included) — the browser's own business
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(PAGE_URL, request).catch(offlinePage));
    return;
  }
  if (request.destination === 'image' || request.destination === 'manifest' || request.destination === 'font') {
    // the network request starts right here: `waitUntil` must be called while the event is dispatched
    const revalidating = revalidate(request);
    event.respondWith(cached(request.url, revalidating));
    event.waitUntil(revalidating);
    return;
  }
  event.respondWith(networkFirst(request.url, request).catch(unreachable));
});

/** A good answer from the network is cached under `key` and returned; without the network — the cached copy. */
async function networkFirst(key, request) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request);
    if (response.ok) await cache.put(key, response.clone());
    return response;
  } catch {
    const hit = await cache.match(key);
    if (hit) return hit;
    throw new Error(`Offline and not cached: ${key}`);
  }
}

/** Fetches and caches a fresh copy; never rejects — a failure simply leaves the cache as it is. */
async function revalidate(request) {
  try {
    const cache = await caches.open(CACHE);
    const response = await fetch(request);
    if (response.ok) await cache.put(request.url, response.clone());
    return response;
  } catch {
    return undefined;
  }
}

/** Stale-while-revalidate: the cached copy at once, `network` fills in when there is none. */
async function cached(url, network) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(url);
  return hit ?? (await network) ?? unreachable();
}

function offlinePage() {
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Kilo Remote — offline</title></head><body><h1>Kilo Remote</h1><p>The bridge is not reachable and the app is not cached yet. Start Kilo Remote (the VS Code extension or <code>npm start</code>) and reload the page.</p></body></html>';
  return new Response(html, {
    status: 503,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'" },
  });
}

function unreachable() {
  return new Response('', { status: 504 });
}
