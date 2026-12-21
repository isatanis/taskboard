const CACHE = 'taskboard-shell-v1';
const PRECACHE = [
  '/index.html',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
  '/icons/favicon-32.png',
];

function isNetworkOnly(pathname) {
  return (
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    pathname === '/mcp' ||
    pathname.startsWith('/mcp/') ||
    pathname === '/webhooks' ||
    pathname.startsWith('/webhooks/') ||
    pathname === '/healthz' ||
    pathname.startsWith('/healthz/')
  );
}

function isDocumentNavigation(request, pathname) {
  if (request.mode !== 'navigate') return false;
  const lastSegment = pathname.split('/').pop() ?? '';
  return !lastSegment.includes('.');
}

function isHtmlResponse(response) {
  return (response.headers.get('content-type') || '').includes('text/html');
}

// The first page load happens before the worker controls it, so the hashed
// bundles the shell references have to be fetched here or offline is blank.
async function precache() {
  const cache = await caches.open(CACHE);
  await cache.addAll(PRECACHE);
  const shell = await cache.match('/index.html');
  const html = shell ? await shell.text() : '';
  await cache.addAll(Array.from(html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g), (found) => found[1]));
}

self.addEventListener('install', (event) => {
  event.waitUntil(precache().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

// A failed write (quota) must not turn a good network response into an error
// or a stale fallback.
async function store(cache, key, response) {
  try {
    await cache.put(key, response.clone());
  } catch {
    // The response is still served from the network.
  }
}

// `key` is fixed for navigations: every route shares the one /index.html shell.
async function networkFirst(request, key, accepts) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request);
    if (response.ok && accepts(response)) {
      await store(cache, key, response);
    }
    return response;
  } catch (error) {
    const cached = await cache.match(key);
    if (cached) return cached;
    throw error;
  }
}

// Only for /assets/: Vite content-hashes those names, so a copy cannot go stale.
async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok && !isHtmlResponse(response)) {
    await store(cache, request, response);
  }
  return response;
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isNetworkOnly(url.pathname)) return;

  if (isDocumentNavigation(request, url.pathname)) {
    // Address-bar visits to /sw.js or /manifest.webmanifest are also
    // navigations; caching those as /index.html would poison the offline shell.
    event.respondWith(networkFirst(request, '/index.html', isHtmlResponse));
    return;
  }

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(cacheFirst(request));
    return;
  }

  // Manifest and icons keep their names across deploys, so cache-first would
  // pin the first version forever.
  if (PRECACHE.includes(url.pathname)) {
    event.respondWith(networkFirst(request, url.pathname, () => true));
  }
});
