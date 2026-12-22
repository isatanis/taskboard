import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app.js';

const INDEX_HTML = '<!doctype html><html><body>taskboard-spa-marker</body></html>';
const SECRET = 'top-secret-outside-webroot';

let tempRoot: string;
let webRoot: string;

beforeAll(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'taskboard-static-'));
  webRoot = join(tempRoot, 'web');
  await mkdir(join(webRoot, 'assets'), { recursive: true });
  await writeFile(join(webRoot, 'index.html'), INDEX_HTML);
  await writeFile(join(webRoot, 'assets', 'app.js'), 'console.log("app");\n');
  await writeFile(join(webRoot, 'manifest.webmanifest'), '{"name":"Taskboard"}\n');
  await writeFile(join(webRoot, 'sw.js'), 'self.addEventListener("fetch", () => {});\n');
  await mkdir(join(webRoot, 'icons'), { recursive: true });
  await writeFile(join(webRoot, 'icons', 'icon-192.png'), 'png-bytes');
  await writeFile(join(tempRoot, 'secret.txt'), SECRET);
});

afterAll(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

function appWithWebRoot() {
  return createApp({ db: undefined as never, webRoot });
}

describe('SPA static serving', () => {
  it('GET / serves index.html', async () => {
    const res = await appWithWebRoot().request('/');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(await res.text()).toContain('taskboard-spa-marker');
  });

  it('GET /issues deep-link falls back to index.html', async () => {
    const res = await appWithWebRoot().request('/issues/42');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(await res.text()).toContain('taskboard-spa-marker');
  });

  it('GET /assets/app.js serves the static file', async () => {
    const res = await appWithWebRoot().request('/assets/app.js');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('console.log("app")');
  });

  it('GET /manifest.webmanifest serves the web app manifest', async () => {
    const res = await appWithWebRoot().request('/manifest.webmanifest');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/manifest+json');
    expect(await res.json()).toEqual({ name: 'Taskboard' });
  });

  it('GET /sw.js serves the service worker and disables caching', async () => {
    const res = await appWithWebRoot().request('/sw.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('javascript');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(await res.text()).toContain('addEventListener("fetch"');
  });

  it('GET /icons/icon-192.png serves the install icon', async () => {
    const res = await appWithWebRoot().request('/icons/icon-192.png');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('png-bytes');
  });

  it.each(['/', '/index.html', '/issues', '/projects/1'])(
    'GET %s revalidates the HTML shell',
    async (path) => {
      const res = await appWithWebRoot().request(path);
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(res.headers.get('cache-control')).toBe('no-cache');
    },
  );

  it('leaves hashed assets and non-page responses without the shell cache header', async () => {
    for (const path of ['/assets/app.js', '/healthz']) {
      const res = await appWithWebRoot().request(path);
      expect(res.headers.get('cache-control')).toBeNull();
    }
  });

  it.each(['/assets/missing.js', '/api/v1/unknown', '/webhooks/unknown'])(
    'GET %s returns a 404 that no cache may store',
    async (path) => {
      const res = await appWithWebRoot().request(path);
      expect(res.status).toBe(404);
      expect(res.headers.get('cache-control')).toBe('no-store');
    },
  );

  it('HEAD / returns headers without a body', async () => {
    const res = await appWithWebRoot().request('/', { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
  });

  it('GET /api/v1/unknown returns JSON 404, not index.html', async () => {
    const res = await appWithWebRoot().request('/api/v1/unknown');
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('GET /healthz is unaffected by static serving', async () => {
    const res = await appWithWebRoot().request('/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', commit: null });
  });

  it('GET /healthz subpath returns JSON 404, not index.html', async () => {
    const res = await appWithWebRoot().request('/healthz/extra');
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('GET missing asset returns JSON 404, not index.html', async () => {
    const res = await appWithWebRoot().request('/assets/missing.js');
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('GET /mcp without a token is not answered with index.html', async () => {
    const res = await appWithWebRoot().request('/mcp');
    expect(res.status).not.toBe(200);
    expect(await res.text()).not.toContain('taskboard-spa-marker');
  });

  it('unknown /webhooks path returns JSON 404', async () => {
    const res = await appWithWebRoot().request('/webhooks/unknown');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('POST to a page route returns JSON 404 (fallback is GET/HEAD only)', async () => {
    const res = await appWithWebRoot().request('/issues', { method: 'POST' });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it.each(['/../secret.txt', '/..%2fsecret.txt', '/%2e%2e%2fsecret.txt', '/assets/../../secret.txt'])(
    'traversal %s never escapes the web root',
    async (path) => {
      const res = await appWithWebRoot().request(path);
      const body = await res.text();
      expect(body).not.toContain(SECRET);
    },
  );

  it('encoded traversal returns JSON 404', async () => {
    const res = await appWithWebRoot().request('/..%2fsecret.txt');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });

  it('without webRoot, page routes are not served (JSON 404)', async () => {
    const res = await createApp({ db: undefined as never }).request('/');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
  });
});
