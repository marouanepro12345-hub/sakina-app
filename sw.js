// Sakina service worker: keeps the app shell available offline.
// API calls always go to the network; the app stores its own data in IndexedDB.
const CACHE = 'sakina-shell-v4';
// Where Sakina lives: "/" from its own server, a folder such as "/sakina-app/" on a web host.
const BASE = new URL('./', self.location).pathname;
const STATIC = ['manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png'].map((f) => BASE + f);

// The built files (assets/…) that a copy of index.html points to, written "/assets/…" or "./assets/…".
const assetsIn = (html) => [...new Set([...html.matchAll(/(?:src|href)="(?:\.?\/)?(assets\/[^"]+)"/g)].map((m) => BASE + m[1]))];

/** Stores index.html and every file it needs, and forgets files from older builds. */
async function storeShell(response) {
  const html = await response.clone().text();
  const assets = assetsIn(html);
  const cache = await caches.open(CACHE);
  const missing = [];
  for (const url of assets) if (!(await cache.match(url))) missing.push(url);
  await cache.addAll(missing);
  await cache.put(BASE, response);
  for (const request of await cache.keys()) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith(BASE + 'assets/') && !assets.includes(pathname)) await cache.delete(request);
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await cache.addAll(STATIC);
      const response = await fetch(BASE, { cache: 'no-store' });
      if (response.ok) await storeShell(response);
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

/**
 * The page from the server, or the stored app when the server cannot answer it: offline, an error
 * from a proxy in front of Sakina (it is not running), or no answer within a few seconds (on a
 * phone, the computer that runs Sakina may be off, and the network can wait a long time).
 */
async function pageOrShell(network) {
  const shell = await caches.match(BASE);
  if (!shell) return network; // first visit: only the server can answer
  const answer = network.then((response) => (response.status >= 500 ? shell : response)).catch(() => shell);
  const slow = new Promise((resolve) => setTimeout(resolve, 3000, shell));
  return Promise.race([answer, slow]);
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith(BASE + 'api/')) return;

  // Pages: network first, the stored app shell when offline or slow.
  if (request.mode === 'navigate') {
    // no-store skips the browser's own cache, which would hold this request behind an earlier one
    // for the same page that never got an answer (sent while the computer was off).
    const signal = AbortSignal.timeout ? AbortSignal.timeout(30_000) : undefined;
    const network = fetch(request.url, { cache: 'no-store', credentials: 'same-origin', signal });
    // Keep the stored app up to date with every page the server sends (clone before anyone reads it).
    event.waitUntil(
      network
        .then((response) => {
          if (response.ok && (response.headers.get('content-type') || '').includes('text/html')) return storeShell(response.clone());
        })
        .catch(() => {}),
    );
    event.respondWith(pageOrShell(network));
    return;
  }

  // Built files have hashed names, so a stored copy is always right.
  event.respondWith(
    caches.match(request).then(
      (cached) =>
        cached ||
        fetch(request).then((response) => {
          if (response.ok && url.pathname.startsWith(BASE + 'assets/')) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(request, copy));
          }
          return response;
        }),
    ),
  );
});
