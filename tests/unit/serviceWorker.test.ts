import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import vm from 'node:vm';

const SW_SOURCE = readFileSync(resolve(import.meta.dirname, '../../public/sw.js'), 'utf8');

const SHELL_HTML =
  '<script type="module" src="/assets/index-abc.js"></script><link href="/assets/index-abc.css">';

type Listener = (event: {
  request: { method: string; url: string; mode?: string };
  waitUntil?: (value: Promise<unknown>) => void;
  respondWith?: (value: Promise<unknown>) => void;
}) => void;

function loadWorker(fetchImpl: typeof fetch) {
  const listeners = new Map<string, Listener>();
  const cacheStore = new Map<string, Response>();
  const cache = {
    addAll: vi.fn(async (urls: string[]) => {
      for (const url of urls) {
        const body = url === '/index.html' ? SHELL_HTML : `precached:${url}`;
        cacheStore.set(url, new Response(body));
      }
    }),
    match: vi.fn(async (request: RequestInfo) => {
      const key = typeof request === 'string' ? request : new URL(request.url).pathname;
      return cacheStore.get(key);
    }),
    keys: vi.fn(async () =>
      [...cacheStore.keys()].map((path) => ({ url: `https://taskboard.test${path}` })),
    ),
    delete: vi.fn(async (request: { url: string }) => cacheStore.delete(new URL(request.url).pathname)),
    put: vi.fn(async (request: RequestInfo, response: Response) => {
      const key = typeof request === 'string' ? request : new URL((request as Request).url).pathname;
      cacheStore.set(key, response);
    }),
  };
  const caches = {
    open: vi.fn(async () => cache),
    keys: vi.fn(async () => ['taskboard-shell-v1', 'stale-cache']),
    delete: vi.fn(async () => true),
    match: vi.fn(async (request: RequestInfo) => cache.match(request)),
  };
  const self = {
    location: { origin: 'https://taskboard.test' },
    addEventListener: (type: string, listener: Listener) => {
      listeners.set(type, listener);
    },
    skipWaiting: vi.fn(async () => undefined),
    clients: { claim: vi.fn(async () => undefined) },
  };

  vm.runInNewContext(SW_SOURCE, {
    self,
    caches,
    fetch: fetchImpl,
    URL,
    Response,
    Promise,
    Error,
  });

  return { listeners, cache, caches, cacheStore, self };
}

async function dispatch(
  listeners: Map<string, Listener>,
  type: string,
  event: Parameters<Listener>[0],
) {
  const pending: Promise<unknown>[] = [];
  listeners.get(type)?.({
    ...event,
    waitUntil: (value) => {
      pending.push(value);
    },
    respondWith: (value) => {
      pending.push(value);
    },
  });
  return Promise.all(pending);
}

describe('service worker', () => {
  it('precaches the app shell on install', async () => {
    const { listeners, cache, self } = loadWorker(vi.fn());
    await dispatch(listeners, 'install', { request: { method: 'GET', url: 'https://taskboard.test/' } });
    expect(cache.addAll).toHaveBeenCalledWith(
      expect.arrayContaining(['/index.html', '/manifest.webmanifest']),
    );
    expect(cache.addAll).toHaveBeenCalledWith(['/assets/index-abc.js', '/assets/index-abc.css']);
    expect(self.skipWaiting).toHaveBeenCalled();
  });

  it('drops stale caches on activate', async () => {
    const { listeners, caches, self } = loadWorker(vi.fn());
    await dispatch(listeners, 'activate', { request: { method: 'GET', url: 'https://taskboard.test/' } });
    expect(caches.delete).toHaveBeenCalledWith('stale-cache');
    expect(self.clients.claim).toHaveBeenCalled();
  });

  it('does not intercept API, MCP, webhook, or health requests', async () => {
    const fetchImpl = vi.fn();
    const { listeners } = loadWorker(fetchImpl);
    for (const path of ['/api/v1/issues', '/mcp', '/webhooks/github', '/healthz']) {
      const pending = await dispatch(listeners, 'fetch', {
        request: { method: 'GET', url: `https://taskboard.test${path}` },
      });
      expect(pending).toEqual([]);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('falls back to the cached shell when a navigation is offline', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('offline');
    });
    const { listeners, cacheStore } = loadWorker(fetchImpl);
    cacheStore.set('/index.html', new Response('cached-shell'));

    const [response] = (await dispatch(listeners, 'fetch', {
      request: {
        method: 'GET',
        url: 'https://taskboard.test/issues',
        mode: 'navigate',
      },
    })) as Response[];

    expect(await response.text()).toBe('cached-shell');
  });

  it('does not replace the cached shell when a file URL is opened as a navigation', async () => {
    const fetchImpl = vi.fn(async () => new Response('{"name":"Taskboard"}', {
      status: 200,
      headers: { 'content-type': 'application/manifest+json' },
    }));
    const { listeners, cacheStore } = loadWorker(fetchImpl);
    cacheStore.set('/index.html', new Response('cached-shell', {
      headers: { 'content-type': 'text/html' },
    }));

    await dispatch(listeners, 'fetch', {
      request: {
        method: 'GET',
        url: 'https://taskboard.test/manifest.webmanifest',
        mode: 'navigate',
      },
    });

    expect(await cacheStore.get('/index.html')!.text()).toBe('cached-shell');
  });

  it('picks up a changed manifest or icon after a deploy', async () => {
    const fetchImpl = vi.fn(async () => new Response('new-icon'));
    const { listeners, cacheStore } = loadWorker(fetchImpl);
    cacheStore.set('/icons/icon-192.png', new Response('old-icon'));

    const [response] = (await dispatch(listeners, 'fetch', {
      request: { method: 'GET', url: 'https://taskboard.test/icons/icon-192.png' },
    })) as Response[];

    expect(await response.text()).toBe('new-icon');
    expect(await cacheStore.get('/icons/icon-192.png')!.text()).toBe('new-icon');
  });

  it('serves hashed assets from the cache without refetching', async () => {
    const fetchImpl = vi.fn();
    const { listeners, cacheStore } = loadWorker(fetchImpl);
    cacheStore.set('/assets/index-abc.js', new Response('bundle'));

    const [response] = (await dispatch(listeners, 'fetch', {
      request: { method: 'GET', url: 'https://taskboard.test/assets/index-abc.js' },
    })) as Response[];

    expect(await response.text()).toBe('bundle');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('serves the latest shell, not the install-time copy, when / is offline', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('offline');
    });
    const { listeners, cacheStore } = loadWorker(fetchImpl);
    cacheStore.set('/', new Response('old-shell'));
    cacheStore.set('/index.html', new Response('latest-shell'));

    const [response] = (await dispatch(listeners, 'fetch', {
      request: { method: 'GET', url: 'https://taskboard.test/', mode: 'navigate' },
    })) as Response[];

    expect(await response.text()).toBe('latest-shell');
  });

  it('leaves other same-origin files to the browser', async () => {
    const { listeners } = loadWorker(vi.fn());
    const pending = await dispatch(listeners, 'fetch', {
      request: { method: 'GET', url: 'https://taskboard.test/sw.js', mode: 'navigate' },
    });
    expect(pending).toEqual([]);
  });

  async function navigateTo(worker: ReturnType<typeof loadWorker>) {
    const [response] = (await dispatch(worker.listeners, 'fetch', {
      request: { method: 'GET', url: 'https://taskboard.test/issues', mode: 'navigate' },
    })) as Response[];
    return response;
  }

  const newShell = () =>
    new Response('<script src="/assets/index-new.js"></script>', {
      headers: { 'content-type': 'text/html' },
    });

  it('prunes bundles the new shell no longer references', async () => {
    const worker = loadWorker(vi.fn(async () => newShell()));
    worker.cacheStore.set('/assets/index-old.js', new Response('old'));
    worker.cacheStore.set('/icons/icon-192.png', new Response('icon'));

    const response = await navigateTo(worker);

    expect(await response.text()).toContain('index-new.js');
    expect(worker.cacheStore.has('/assets/index-old.js')).toBe(false);
    expect(worker.cacheStore.has('/assets/index-new.js')).toBe(true);
    expect(worker.cacheStore.has('/icons/icon-192.png')).toBe(true);
    expect(await worker.cacheStore.get('/index.html')!.text()).toContain('index-new.js');
  });

  it('keeps the previous shell and bundles when the new bundles fail to download', async () => {
    const worker = loadWorker(vi.fn(async () => newShell()));
    worker.cache.addAll.mockRejectedValue(new Error('network'));
    worker.cacheStore.set('/index.html', new Response('old-shell'));
    worker.cacheStore.set('/assets/index-old.js', new Response('old'));

    await navigateTo(worker);

    expect(await worker.cacheStore.get('/index.html')!.text()).toBe('old-shell');
    expect(worker.cacheStore.has('/assets/index-old.js')).toBe(true);
  });
});

describe('service worker push', () => {
  function loadPushWorker(windows: { url: string; focus: () => unknown }[] = []) {
    const listeners = new Map<string, (event: any) => void>();
    const showNotification = vi.fn(async () => undefined);
    const openWindow = vi.fn(async () => undefined);
    const self = {
      location: { origin: 'https://taskboard.test' },
      addEventListener: (type: string, listener: (event: any) => void) => {
        listeners.set(type, listener);
      },
      registration: { showNotification },
      clients: { matchAll: vi.fn(async () => windows), openWindow },
    };
    vm.runInNewContext(SW_SOURCE, { self, URL, Promise });

    async function fire(type: string, event: object) {
      const pending: Promise<unknown>[] = [];
      listeners.get(type)!({ ...event, waitUntil: (value: Promise<unknown>) => pending.push(value) });
      await Promise.all(pending);
    }
    async function click(path: unknown) {
      const close = vi.fn();
      await fire('notificationclick', { notification: { close, data: { path } } });
      expect(close).toHaveBeenCalled();
    }
    return { fire, click, showNotification, openWindow };
  }

  it('shows the payload with the app icon and tag', async () => {
    const worker = loadPushWorker();
    await worker.fire('push', {
      data: { json: () => ({ title: 'T', body: 'B', path: '/issues/TB-1', tag: 'issue:TB-1' }) },
    });
    expect(worker.showNotification).toHaveBeenCalledWith(
      'T',
      expect.objectContaining({
        body: 'B',
        tag: 'issue:TB-1',
        icon: '/icons/icon-192.png',
        data: { path: '/issues/TB-1' },
      }),
    );
  });

  it.each([
    ['no data', null],
    [
      'unreadable data',
      {
        json: () => {
          throw new SyntaxError('bad');
        },
      },
    ],
    ['the wrong shape', { json: () => 42 }],
  ])('shows a generic notification for %s', async (_name, data) => {
    const worker = loadPushWorker();
    await worker.fire('push', { data });
    expect(worker.showNotification).toHaveBeenCalledWith(
      'Taskboard',
      expect.objectContaining({ body: 'Something needs your attention' }),
    );
  });

  it('focuses a tab already on the target', async () => {
    const focus = vi.fn();
    const worker = loadPushWorker([{ url: 'https://taskboard.test/issues/TB-1', focus }]);
    await worker.click('/issues/TB-1');
    expect(focus).toHaveBeenCalled();
    expect(worker.openWindow).not.toHaveBeenCalled();
  });

  it('opens the path when no tab is on it', async () => {
    const worker = loadPushWorker();
    await worker.click('/issues/TB-1');
    expect(worker.openWindow).toHaveBeenCalledWith('https://taskboard.test/issues/TB-1');
  });

  it.each([
    'https://evil.example/x',
    '//evil.example/x',
    '/\\evil.example/x',
    'javascript:alert(1)',
    undefined,
  ])('refuses to leave the origin for %s', async (path) => {
    const worker = loadPushWorker();
    await worker.click(path);
    expect(worker.openWindow).toHaveBeenCalledWith('https://taskboard.test/work');
  });
});
