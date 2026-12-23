import { serve } from '@hono/node-server';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { createDb } from '../../src/server/db/client.js';
import { apiTokens, projects } from '../../src/server/db/schema.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import {
  resetFactoryMergeBackground,
  stopFactoryMergeBackground,
  waitForFactoryMergeIdle,
} from '../../src/server/services/factoryMerge.js';
import { startPushWatcher } from '../../src/server/services/pushWatcher.js';
import {
  releaseWaitForWorkWaits,
  resetWaitForWorkWaits,
} from '../../src/server/services/workQueue.js';
import {
  installGracefulShutdown,
  type GracefulShutdownHandle,
} from '../../src/server/shutdown.js';
import { closeTestDb, setupTestDb, testDb, truncateAll } from '../setup/testDb.js';

const url = process.env.TEST_DATABASE_URL;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function parseJsonRpc(res: Response): Promise<Record<string, any>> {
  const text = await res.text();
  const contentType = res.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    return JSON.parse(text) as Record<string, any>;
  }
  const messages: Record<string, any>[] = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice('data:'.length).trim();
    if (!payload || payload === '[DONE]') continue;
    messages.push(JSON.parse(payload) as Record<string, any>);
  }
  const match = messages[messages.length - 1];
  if (!match) throw new Error(`No JSON-RPC message in response body: ${text}`);
  return match;
}

async function waitForOutput(child: ChildProcess, pattern: RegExp, ms: number): Promise<string> {
  let output = '';
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`timed out waiting for ${pattern}: ${output}`));
    }, ms);
    const onData = (chunk: Buffer | string) => {
      output += chunk.toString();
      if (pattern.test(output)) {
        clearTimeout(timer);
        child.stdout?.off('data', onData);
        child.stderr?.off('data', onData);
        resolve(output);
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`process exited ${String(code)} before ${pattern}: ${output}`));
    });
  });
}

function waitForExit(child: ChildProcess, ms: number): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('process did not exit')), ms);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = http.createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

describe.skipIf(!url)('server shutdown', () => {
  const children: ChildProcess[] = [];
  const handles: GracefulShutdownHandle[] = [];
  const servers: Server[] = [];

  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    resetWaitForWorkWaits();
    resetFactoryMergeBackground();
  });
  afterEach(() => {
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    for (const handle of handles.splice(0)) handle.dispose();
    for (const server of servers.splice(0)) {
      server.closeAllConnections?.();
      server.close();
    }
    resetWaitForWorkWaits();
    resetFactoryMergeBackground();
  });

  async function listenApp(): Promise<{
    port: number;
    shutdown: () => void;
    exitCode: Promise<number>;
    poolEnded: () => boolean;
  }> {
    const { db, pool } = createDb(url!);
    const app = createApp({ db, waitForWorkEnabled: true });
    const server = await new Promise<Server>((resolve) => {
      const started = serve(
        { fetch: app.fetch, port: 0, hostname: '127.0.0.1' },
        () => resolve(started as Server),
      );
    });
    servers.push(server);
    let ended = false;
    let resolveExit: (code: number) => void = () => undefined;
    const exitCode = new Promise<number>((resolve) => {
      resolveExit = resolve;
    });
    const pushWatcher = startPushWatcher(db, {}, 60_000);
    let pushStopped: Promise<void> | undefined;
    const handle = installGracefulShutdown({
      server,
      listenSignals: false,
      onStopAccepting: () => {
        releaseWaitForWorkWaits();
        stopFactoryMergeBackground();
        pushStopped = pushWatcher.stop();
      },
      waitForBackground: async () => {
        await Promise.all([pushStopped ?? Promise.resolve(), waitForFactoryMergeIdle()]);
      },
      closePool: async () => {
        ended = true;
        await pool.end();
      },
      exit: (code) => resolveExit(code),
    });
    handles.push(handle);
    return {
      port: (server.address() as AddressInfo).port,
      shutdown: () => handle.shutdown(),
      exitCode,
      poolEnded: () => ended,
    };
  }

  it('returns a pending wait_for_work with changed:false when shutdown starts', async () => {
    const [project] = await testDb
      .insert(projects)
      .values({ name: 'Shutdown', slug: 'shutdown', keyPrefix: 'SD' })
      .returning();
    const raw = `tb_shutdown-${randomUUID()}`;
    const [token] = await testDb
      .insert(apiTokens)
      .values({ name: 'shutdown', tokenHash: hashToken(raw) })
      .returning();
    const agent = await createAgentsService(testDb).registerAgent({
      tokenId: token!.id,
      displayName: 'Waiter',
      kind: 'runner',
      capacity: 1,
      allowedProjectIds: [project!.id],
      allowedRepositoryIds: [],
      capabilityLabels: [],
    });

    const srv = await listenApp();
    const pending = fetch(`http://127.0.0.1:${srv.port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${raw}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'wait_for_work',
          arguments: { agent_id: agent.id, timeout_ms: 10_000 },
        },
      }),
    });
    await delay(200);
    const started = Date.now();
    srv.shutdown();
    const res = await pending;
    expect(res.status).toBe(200);
    const body = await parseJsonRpc(res);
    expect(body.result?.isError).not.toBe(true);
    expect(body.result?.structuredContent).toMatchObject({ changed: false });
    expect(Date.now() - started).toBeLessThan(1_000);
    await expect(srv.exitCode).resolves.toBe(0);
  });

  it('lets a running push watcher tick finish before closing the pool', async () => {
    const { db, pool } = createDb(url!);
    let releaseTick: () => void = () => undefined;
    const tickHold = new Promise<void>((resolve) => {
      releaseTick = resolve;
    });
    let tickEntered = false;
    let tickFinished = false;
    const gatedDb = Object.create(db) as typeof db;
    gatedDb.transaction = (async (...args: Parameters<typeof db.transaction>) => {
      tickEntered = true;
      await tickHold;
      const result = await db.transaction(...args);
      tickFinished = true;
      return result;
    }) as typeof db.transaction;

    const watcher = startPushWatcher(gatedDb, {}, 20);
    const app = createApp({ db });
    const server = await new Promise<Server>((resolve) => {
      const started = serve(
        { fetch: app.fetch, port: 0, hostname: '127.0.0.1' },
        () => resolve(started as Server),
      );
    });
    servers.push(server);

    const startedWait = Date.now();
    while (!tickEntered && Date.now() - startedWait < 1_000) await delay(10);
    expect(tickEntered).toBe(true);

    let poolClosedAt: number | undefined;
    let tickFinishedAt: number | undefined;
    let resolveExit: (code: number) => void = () => undefined;
    const exitCode = new Promise<number>((resolve) => {
      resolveExit = resolve;
    });
    let watcherStopped: Promise<void> | undefined;
    const handle = installGracefulShutdown({
      server,
      listenSignals: false,
      timeoutMs: 2_000,
      onStopAccepting: () => {
        watcherStopped = watcher.stop();
      },
      waitForBackground: async () => {
        await (watcherStopped ?? Promise.resolve());
        tickFinishedAt = Date.now();
      },
      closePool: async () => {
        poolClosedAt = Date.now();
        await pool.end();
      },
      exit: (code) => resolveExit(code),
    });
    handles.push(handle);

    handle.shutdown();
    await delay(80);
    expect(tickFinished).toBe(false);
    expect(poolClosedAt).toBeUndefined();
    releaseTick();
    await expect(exitCode).resolves.toBe(0);
    expect(tickFinished).toBe(true);
    expect(poolClosedAt).toBeGreaterThanOrEqual(tickFinishedAt!);
  });

  it('exits 0 when the real server process receives SIGTERM', { timeout: 20_000 }, async () => {
    const port = await freePort();
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DATABASE_URL: url,
        SESSION_SECRET: 'shutdown-test-secret',
        PORT: String(port),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    await waitForOutput(child, /taskboard listening/, 15_000);
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(health.status).toBe(200);
    child.kill('SIGTERM');
    await expect(waitForExit(child, 9_000)).resolves.toBe(0);
  });

  it('exits non-zero on a second signal while a request is stuck', { timeout: 15_000 }, async () => {
    const port = await freePort();
    const child = spawn(process.execPath, ['--import', 'tsx', 'tests/helpers/shutdownHarness.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(port),
        SHUTDOWN_HARNESS_TIMEOUT_MS: '5000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    await waitForOutput(child, /harness listening/, 10_000);
    const hanging = fetch(`http://127.0.0.1:${port}/hang`).catch(() => undefined);
    await delay(50);
    child.kill('SIGTERM');
    await delay(80);
    child.kill('SIGTERM');
    const code = await waitForExit(child, 3_000);
    expect(code).not.toBe(0);
    expect(code).not.toBeNull();
    await hanging;
  });

  it('exits non-zero when a stuck request hits the harness time limit', { timeout: 15_000 }, async () => {
    const port = await freePort();
    const child = spawn(process.execPath, ['--import', 'tsx', 'tests/helpers/shutdownHarness.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(port),
        SHUTDOWN_HARNESS_TIMEOUT_MS: '300',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    await waitForOutput(child, /harness listening/, 10_000);
    const hanging = fetch(`http://127.0.0.1:${port}/hang`).catch(() => undefined);
    await delay(50);
    const started = Date.now();
    child.kill('SIGTERM');
    const code = await waitForExit(child, 3_000);
    expect(code).not.toBe(0);
    expect(code).not.toBeNull();
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    await hanging;
  });
});
