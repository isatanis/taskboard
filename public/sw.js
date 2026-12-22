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

// The shell and the bundles it references are replaced together: a failed
// download keeps the previous pair usable offline. sw.js is identical between
// deploys, so this is also the only place old bundles get pruned.
async function cacheShell(cache, shell) {
  const html = await shell.clone().text();
  const assets = Array.from(html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g), (found) => found[1]);
  const missing = [];
  for (const asset of assets) {
    if (!(await cache.match(asset))) missing.push(asset);
  }
  await cache.addAll(missing);
  await cache.put('/index.html', shell);
  for (const request of await cache.keys()) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith('/assets/') && !assets.includes(pathname)) await cache.delete(request);
  }
}

// The first page load happens before the worker controls it, so the bundles
// have to be fetched here or offline is blank.
async function precache() {
  const cache = await caches.open(CACHE);
  await cache.addAll(PRECACHE);
  const shell = await cache.match('/index.html');
  if (shell) await cacheShell(cache, shell);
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

async function networkFirst(request, key) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request);
    if (response.ok) {
      await store(cache, key, response);
    }
    return response;
  } catch (error) {
    const cached = await cache.match(key);
    if (cached) return cached;
    throw error;
  }
}

async function offlineShell(error) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match('/index.html');
  if (cached) return cached;
  throw error;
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
    const network = fetch(request);
    // Address-bar visits to /sw.js or /manifest.webmanifest are also
    // navigations; caching those as /index.html would poison the offline shell.
    // Cloned before the page consumes the body.
    const shell = network.then((response) =>
      response.ok && isHtmlResponse(response) ? response.clone() : null,
    );
    event.respondWith(shell.then(() => network).catch(offlineShell));
    event.waitUntil(
      shell
        .then(async (copy) => {
          if (copy) await cacheShell(await caches.open(CACHE), copy);
        })
        .catch(() => {}),
    );
    return;
  }

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(cacheFirst(request));
    return;
  }

  // Manifest and icons keep their names across deploys, so cache-first would
  // pin the first version forever.
  if (PRECACHE.includes(url.pathname)) {
    event.respondWith(networkFirst(request, url.pathname));
  }
});

// A browser that receives a push must show something, so a payload this
// version cannot read still produces a generic notification.
function readPush(data) {
  let payload = null;
  try {
    payload = data ? data.json() : null;
  } catch {
    payload = null;
  }
  const text = (value) => (typeof value === 'string' && value !== '' ? value : null);
  return {
    title: text(payload?.title) || 'Taskboard',
    body: text(payload?.body) || 'Something needs your attention',
    path: text(payload?.path) || '/work',
    tag: text(payload?.tag) || 'taskboard',
  };
}

function sameOriginUrl(path) {
  const home = new URL('/work', self.location.origin);
  if (typeof path !== 'string' || !path.startsWith('/')) return home.href;
  const url = new URL(path, self.location.origin);
  return url.origin === self.location.origin ? url.href : home.href;
}

// Only a tab already on the target is reused: navigating another one away
// could discard what the owner is typing there.
async function openPath(url) {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const existing = windows.find((client) => client.url === url);
  if (existing) return existing.focus();
  return self.clients.openWindow(url);
}

self.addEventListener('push', (event) => {
  const { title, body, path, tag } = readPush(event.data);
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      renotify: true,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      data: { path },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(openPath(sameOriginUrl(event.notification.data?.path)));
});
