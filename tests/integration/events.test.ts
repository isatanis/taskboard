import { serve } from '@hono/node-server';
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { createDb } from '../../src/server/db/client.js';
import { apiTokens, issues, sessions } from '../../src/server/db/schema.js';
import { stopAllChangeHubs } from '../../src/server/services/changeHints.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createProjectsService } from '../../src/server/services/projects.js';
import { createRepositoriesService } from '../../src/server/services/repositories.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';
import { closeTestDb, setupTestDb, testDb, truncateAll } from '../setup/testDb.js';

const url = process.env.TEST_DATABASE_URL;
const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery staple';
const WEBHOOK_SECRET = 'events-webhook-secret';
const PR_OPENED_RAW = readFileSync(
  new URL('../fixtures/github/pr-opened.json', import.meta.url),
  'utf8',
);

type App = ReturnType<typeof createApp>;

interface Listening {
  app: App;
  port: number;
  server: Server;
  close: () => Promise<void>;
}

const listening: Listening[] = [];

function cookieMap(res: Response): Map<string, string> {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  const lines =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')!]
        : [];
  const map = new Map<string, string>();
  for (const line of lines) {
    const [pair] = line.split(';');
    const eqIdx = pair.indexOf('=');
    if (eqIdx > 0) map.set(pair.slice(0, eqIdx).trim(), pair.slice(eqIdx + 1).trim());
  }
  return map;
}

async function listen(app: App, poolEnd: () => Promise<void>): Promise<Listening> {
  const server = await new Promise<Server>((resolve) => {
    const started = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () =>
      resolve(started as Server),
    );
  });
  const item: Listening = {
    app,
    port: (server.address() as AddressInfo).port,
    server,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await poolEnd();
    },
  };
  listening.push(item);
  return item;
}

async function setupSession(port: number): Promise<{ cookie: string; csrf: string }> {
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/auth/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  expect(res.status).toBe(201);
  const cookies = cookieMap(res);
  return {
    cookie: [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
    csrf: cookies.get('tb_csrf')!,
  };
}

async function openStream(
  port: number,
  cookie: string,
): Promise<{ reader: ReadableStreamDefaultReader<Uint8Array>; abort: () => void }> {
  const abort = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/events`, {
    headers: { cookie, accept: 'text/event-stream' },
    signal: abort.signal,
  });
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  const reader = res.body!.getReader();
  return { reader, abort: () => abort.abort() };
}

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  pattern: RegExp,
  ms: number,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const chunk = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>((resolve) =>
        setTimeout(() => resolve({ done: true, value: undefined }), remaining),
      ),
    ]);
    if (chunk.value) text += decoder.decode(chunk.value, { stream: true });
    if (pattern.test(text)) return text;
    if (chunk.done) break;
  }
  throw new Error(`timed out waiting for ${pattern}: ${text}`);
}

async function expectNoHint(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  ms: number,
): Promise<void> {
  const decoder = new TextDecoder();
  let text = '';
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const chunk = await Promise.race([
      reader.read(),
      new Promise<{ done: false; value: undefined }>((resolve) =>
        setTimeout(() => resolve({ done: false, value: undefined }), remaining),
      ),
    ]);
    if (chunk.value) text += decoder.decode(chunk.value, { stream: true });
    if (text.includes('data: changed')) {
      throw new Error(`unexpected change hint: ${text}`);
    }
    if (chunk.done && chunk.value === undefined && Date.now() >= deadline) break;
  }
}

describe.skipIf(!url)('change event stream', () => {
  beforeAll(setupTestDb);
  afterAll(async () => {
    await stopAllChangeHubs();
    await closeTestDb();
  });
  beforeEach(async () => {
    await truncateAll(testDb);
  });
  afterEach(async () => {
    for (const item of listening.splice(0)) await item.close();
    await stopAllChangeHubs();
  });

  async function startApp(databaseUrl = url!): Promise<Listening> {
    const created = createDb(databaseUrl);
    const app = createApp({
      db: created.db,
      databaseUrl,
      githubWebhookSecret: WEBHOOK_SECRET,
    });
    return listen(app, () => created.pool.end());
  }

  it('rejects a missing session and an API token', async () => {
    const srv = await startApp();
    const bare = await fetch(`http://127.0.0.1:${srv.port}/api/v1/events`, {
      headers: { accept: 'text/event-stream' },
    });
    expect(bare.status).toBe(401);

    await setupSession(srv.port);
    const raw = `tb_${randomUUID()}`;
    await testDb.insert(apiTokens).values({ name: 'events', tokenHash: hashToken(raw) });
    const tokened = await fetch(`http://127.0.0.1:${srv.port}/api/v1/events`, {
      headers: { accept: 'text/event-stream', authorization: `Bearer ${raw}` },
    });
    expect(tokened.status).toBe(401);
  });

  it('sends a hint after a REST commit and none after rollback', async () => {
    const srv = await startApp();
    const session = await setupSession(srv.port);
    const project = await createProjectsService(testDb).createProject({
      name: 'Infra',
      slug: 'infra',
      keyPrefix: 'IS',
    });
    const stream = await openStream(srv.port, session.cookie);
    await readUntil(stream.reader, /data: ready/, 2000);

    const created = await fetch(`http://127.0.0.1:${srv.port}/api/v1/issues`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: session.cookie,
        'x-csrf-token': session.csrf,
      },
      body: JSON.stringify({ projectId: project.id, title: 'Live one' }),
    });
    expect(created.status).toBe(201);
    await readUntil(stream.reader, /data: changed/, 2000);

    await testDb
      .transaction(async (tx) => {
        await tx.insert(issues).values({
          projectId: project.id,
          key: 'IS-ROLLBACK',
          title: 'rolled back',
        });
        throw new Error('rollback');
      })
      .catch(() => undefined);
    await expectNoHint(stream.reader, 600);
    stream.abort();
  });

  it('sends a hint after an MCP write and a webhook write', async () => {
    const srv = await startApp();
    const session = await setupSession(srv.port);
    const project = await createProjectsService(testDb).createProject({
      name: 'Infra',
      slug: 'infra',
      keyPrefix: 'IS',
    });
    await createRepositoriesService(testDb).createRepository({
      name: 'api',
      slug: 'api',
      githubRepoId: 424242,
      githubFullName: 'acme/api',
    });
    for (let i = 1; i <= 15; i += 1) {
      await insertUnqueuedIssue(testDb, { projectId: project.id, title: `Issue ${i}` });
    }
    const raw = `tb_${randomUUID()}`;
    await testDb.insert(apiTokens).values({ name: 'mcp', tokenHash: hashToken(raw) });

    const stream = await openStream(srv.port, session.cookie);
    await readUntil(stream.reader, /data: ready/, 2000);

    const mcp = await fetch(`http://127.0.0.1:${srv.port}/mcp`, {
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
          name: 'create_issue',
          arguments: { project_key: 'IS', title: 'From MCP' },
        },
      }),
    });
    expect(mcp.status).toBe(200);
    await readUntil(stream.reader, /data: changed/, 2000);

    const signature =
      'sha256=' + createHmac('sha256', WEBHOOK_SECRET).update(PR_OPENED_RAW).digest('hex');
    const webhook = await fetch(`http://127.0.0.1:${srv.port}/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-hub-signature-256': signature,
      },
      body: PR_OPENED_RAW,
    });
    expect(webhook.status).toBe(200);
    await readUntil(stream.reader, /data: changed/, 2000);
    stream.abort();
  });

  it('delivers a hint from a second app instance on the same database', async () => {
    const first = await startApp();
    const session = await setupSession(first.port);
    const project = await createProjectsService(testDb).createProject({
      name: 'Infra',
      slug: 'infra',
      keyPrefix: 'IS',
    });
    const stream = await openStream(first.port, session.cookie);
    await readUntil(stream.reader, /data: ready/, 2000);

    const second = await startApp();
    const created = await fetch(`http://127.0.0.1:${second.port}/api/v1/issues`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: session.cookie,
        'x-csrf-token': session.csrf,
      },
      body: JSON.stringify({ projectId: project.id, title: 'Other process' }),
    });
    expect(created.status).toBe(201);
    await readUntil(stream.reader, /data: changed/, 2000);
    stream.abort();
  });

  it('does not hint on a run heartbeat and closes after logout or revocation', async () => {
    const srv = await startApp();
    const session = await setupSession(srv.port);
    const project = await createProjectsService(testDb).createProject({
      name: 'Infra',
      slug: 'infra',
      keyPrefix: 'IS',
    });
    const createdIssue = await fetch(`http://127.0.0.1:${srv.port}/api/v1/issues`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: session.cookie,
        'x-csrf-token': session.csrf,
      },
      body: JSON.stringify({ projectId: project.id, title: 'Heartbeat' }),
    });
    expect(createdIssue.status).toBe(201);
    const issue = (await createdIssue.json()) as { key: string };
    const raw = `tb_${randomUUID()}`;
    const [token] = await testDb
      .insert(apiTokens)
      .values({ name: 'runner', tokenHash: hashToken(raw) })
      .returning();
    const agent = await createAgentsService(testDb).registerAgent({
      tokenId: token!.id,
      displayName: 'Runner',
      kind: 'runner',
      capacity: 1,
      allowedProjectIds: [project.id],
      allowedRepositoryIds: [],
      capabilityLabels: [],
    });

    const started = await fetch(`http://127.0.0.1:${srv.port}/mcp`, {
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
          name: 'start_work',
          arguments: {
            issue_key: issue.key,
            agent_id: agent.id,
            request_id: randomUUID(),
          },
        },
      }),
    });
    expect(started.status).toBe(200);
    const startedText = await started.text();
    const runMatch = /"runId":\s*(\d+)/.exec(startedText);
    expect(runMatch).toBeTruthy();
    const runId = Number(runMatch![1]);

    const stream = await openStream(srv.port, session.cookie);
    await readUntil(stream.reader, /data: ready/, 2000);

    const heartbeat = await fetch(`http://127.0.0.1:${srv.port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${raw}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'heartbeat_run',
          arguments: { run_id: runId, request_id: randomUUID() },
        },
      }),
    });
    expect(heartbeat.status).toBe(200);
    await expectNoHint(stream.reader, 700);

    const logout = await fetch(`http://127.0.0.1:${srv.port}/api/v1/auth/logout`, {
      method: 'POST',
      headers: { cookie: session.cookie, 'x-csrf-token': session.csrf },
    });
    expect(logout.status).toBe(200);
    const closed = await Promise.race([
      stream.reader.read().then(() => 'closed-or-chunk'),
      new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 2500)),
    ]);
    expect(closed).not.toBe('timeout');

    const login = await fetch(`http://127.0.0.1:${srv.port}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    });
    expect(login.status).toBe(200);
    const cookies = cookieMap(login);
    const nextCookie = [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    const nextStream = await openStream(srv.port, nextCookie);
    await readUntil(nextStream.reader, /data: ready/, 2000);
    await testDb.delete(sessions);
    const revoked = await Promise.race([
      nextStream.reader.read().then(() => 'closed-or-chunk'),
      new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 2500)),
    ]);
    expect(revoked).not.toBe('timeout');
  });
});
