import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import http from 'node:http';
import net from 'node:net';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  installGracefulShutdown,
  SHUTDOWN_TIMEOUT_MS,
  type GracefulShutdownHandle,
} from '../../src/server/shutdown.js';

interface Listening {
  port: number;
  server: Server;
  handle: GracefulShutdownHandle;
  exitCode: Promise<number>;
}

const listening: Listening[] = [];

/** Lets a test hold a handler open and know that it got there. */
function gate() {
  let entered: () => void = () => undefined;
  let release: () => void = () => undefined;
  const inside = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { entered, release, inside, released };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function listen(options: {
  fetch: (request: Request) => Response | Promise<Response>;
  timeoutMs?: number;
  closePool?: () => Promise<void>;
  waitForBackground?: () => Promise<void>;
  onDrainStart?: () => void | Promise<void>;
}): Promise<Listening> {
  let resolveExit: (code: number) => void = () => undefined;
  const exitCode = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });
  const server = await new Promise<Server>((resolve) => {
    const started = serve(
      { fetch: options.fetch, port: 0, hostname: '127.0.0.1' },
      () => resolve(started as Server),
    );
  });
  const handle = installGracefulShutdown({
    server,
    timeoutMs: options.timeoutMs,
    onDrainStart: options.onDrainStart,
    waitForBackground: options.waitForBackground,
    closePool: options.closePool ?? (async () => undefined),
    listenSignals: false,
    exit: (code) => resolveExit(code),
  });
  const entry = {
    port: (server.address() as AddressInfo).port,
    server,
    handle,
    exitCode,
  };
  listening.push(entry);
  return entry;
}

afterEach(() => {
  for (const entry of listening.splice(0)) {
    entry.handle.dispose();
    entry.server.closeAllConnections?.();
    entry.server.close();
  }
});

describe('graceful shutdown', () => {
  it('uses a time limit below Docker’s default 10s stop timeout', () => {
    expect(SHUTDOWN_TIMEOUT_MS).toBeLessThan(10_000);
    expect(SHUTDOWN_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it('lets a slow request finish after shutdown starts', async () => {
    const app = new Hono();
    app.get('/slow', async (c) => {
      await delay(250);
      return c.text('done');
    });
    const srv = await listen({ fetch: app.fetch });
    const pending = fetch(`http://127.0.0.1:${srv.port}/slow`);
    await delay(40);
    srv.handle.shutdown();
    const res = await pending;
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('done');
    await expect(srv.exitCode).resolves.toBe(0);
  });

  it('serves a request that arrives while another is in flight, then refuses connections', async () => {
    const slow = gate();
    const app = new Hono();
    app.get('/healthz', (c) => c.text('ok'));
    app.get('/slow', async (c) => {
      slow.entered();
      await slow.released;
      return c.text('done');
    });
    const srv = await listen({ fetch: app.fetch });
    const url = `http://127.0.0.1:${srv.port}`;
    const pending = fetch(`${url}/slow`);
    await slow.inside;
    srv.handle.shutdown();

    const late = await fetch(`${url}/healthz`);
    expect(late.status).toBe(200);
    expect(late.headers.get('connection')).toBe('close');

    slow.release();
    const res = await pending;
    expect(res.headers.get('connection')).toBe('close');
    expect(await res.text()).toBe('done');
    await expect(srv.exitCode).resolves.toBe(0);
    await expect(fetch(`${url}/healthz`)).rejects.toThrow();
  });

  it('does not wait for a connection that never sent a request', async () => {
    const app = new Hono();
    const srv = await listen({ fetch: app.fetch, timeoutMs: 2_000 });
    const accepted = new Promise((resolve) => srv.server.once('connection', resolve));
    const socket = net.connect(srv.port, '127.0.0.1');
    socket.on('error', () => undefined);
    await accepted;
    srv.handle.shutdown();
    await expect(srv.exitCode).resolves.toBe(0);
    socket.destroy();
  });

  it('ends an open event stream instead of waiting for the client', async () => {
    const app = new Hono();
    app.get('/mcp', () => new Response(new ReadableStream(), {
      headers: { 'content-type': 'text/event-stream' },
    }));
    const srv = await listen({ fetch: app.fetch, timeoutMs: 2_000 });
    const res = await fetch(`http://127.0.0.1:${srv.port}/mcp`, {
      headers: { accept: 'text/event-stream' },
    });
    srv.handle.shutdown();
    await expect(res.text()).resolves.toBe('');
    await expect(srv.exitCode).resolves.toBe(0);
  });

  it('releases a long poll at once', async () => {
    const poll = gate();
    const app = new Hono();
    app.post('/poll', async (c) => {
      poll.entered();
      await poll.released;
      return c.json({ changed: false });
    });
    const srv = await listen({ fetch: app.fetch, timeoutMs: 2_000, onDrainStart: poll.release });
    const pending = fetch(`http://127.0.0.1:${srv.port}/poll`, { method: 'POST' });
    await poll.inside;
    srv.handle.shutdown();
    expect(await (await pending).json()).toEqual({ changed: false });
    await expect(srv.exitCode).resolves.toBe(0);
  });

  it('does not wait for an idle keep-alive connection', async () => {
    const app = new Hono();
    app.get('/healthz', (c) => c.text('ok'));
    const srv = await listen({ fetch: app.fetch });
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    await new Promise<void>((resolve, reject) => {
      const req = http.get(
        { host: '127.0.0.1', port: srv.port, path: '/healthz', agent },
        (res) => {
          res.resume();
          res.on('end', () => resolve());
        },
      );
      req.on('error', reject);
    });
    const started = Date.now();
    srv.handle.shutdown();
    await expect(srv.exitCode).resolves.toBe(0);
    expect(Date.now() - started).toBeLessThan(1_000);
    agent.destroy();
  });

  it('exits non-zero when a request never finishes before the time limit', async () => {
    const app = new Hono();
    app.get('/hang', () => new Promise(() => undefined));
    const srv = await listen({
      fetch: app.fetch,
      timeoutMs: 250,
    });
    const pending = fetch(`http://127.0.0.1:${srv.port}/hang`).catch(() => undefined);
    await delay(40);
    const started = Date.now();
    srv.handle.shutdown();
    await expect(srv.exitCode).resolves.toBe(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    await pending;
  });

  it('ends at once on a second signal', async () => {
    const hang = gate();
    const app = new Hono();
    app.get('/hang', () => {
      hang.entered();
      return new Promise<Response>(() => undefined);
    });
    const srv = await listen({ fetch: app.fetch });
    const pending = fetch(`http://127.0.0.1:${srv.port}/hang`).catch(() => undefined);
    await hang.inside;
    srv.handle.shutdown();
    srv.handle.shutdown();
    await expect(srv.exitCode).resolves.toBe(1);
    await pending;
  });

  it('closes the pool only after in-flight work and background work finish', async () => {
    let requestDoneAt: number | undefined;
    const app = new Hono();
    app.get('/slow', async (c) => {
      await delay(200);
      requestDoneAt = Date.now();
      return c.text('done');
    });
    let backgroundDoneAt: number | undefined;
    let poolClosedAt: number | undefined;
    let releaseBackground: () => void = () => undefined;
    const background = new Promise<void>((resolve) => {
      releaseBackground = resolve;
    });
    const srv = await listen({
      fetch: app.fetch,
      waitForBackground: async () => {
        await background;
        backgroundDoneAt = Date.now();
      },
      closePool: async () => {
        poolClosedAt = Date.now();
      },
    });
    const pending = fetch(`http://127.0.0.1:${srv.port}/slow`).then((res) => res.text());
    await delay(40);
    srv.handle.shutdown();
    await delay(80);
    expect(poolClosedAt).toBeUndefined();
    releaseBackground();
    expect(await pending).toBe('done');
    await expect(srv.exitCode).resolves.toBe(0);
    expect(poolClosedAt).toBeGreaterThanOrEqual(requestDoneAt!);
    expect(poolClosedAt).toBeGreaterThanOrEqual(backgroundDoneAt!);
  });
});
