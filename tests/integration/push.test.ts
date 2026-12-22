import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '../../src/server/app.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import {
  agents,
  apiTokens,
  issueQuestions,
  projects,
  pushEvents,
  pushSubscriptions,
  pushVapidKeys,
  workOrders,
} from '../../src/server/db/schema.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import type { PushSender, PushTarget } from '../../src/server/services/push.js';
import { createPushWatcher } from '../../src/server/services/pushWatcher.js';
import { closeTestDb, setupTestDb, testDb, truncateAll } from '../setup/testDb.js';

const url = process.env.TEST_DATABASE_URL;
const MINUTE = 60_000;

type App = ReturnType<typeof createApp>;
let app: App;
let session: { cookie: string; csrf: string };
let projectId: number;
let clock: Date;

interface Sent {
  endpoint: string;
  message: { title: string; body: string; path: string; tag: string };
}
let sent: Sent[];
let failures: Map<string, number>;
let privateKeys: string[];

const sender: PushSender = {
  async send(target: PushTarget, payload, vapid) {
    privateKeys.push(vapid.privateKey);
    const status = failures.get(target.endpoint);
    if (status !== undefined) {
      throw Object.assign(new Error(`refused ${target.endpoint}`), {
        statusCode: status,
        endpoint: target.endpoint,
      });
    }
    sent.push({ endpoint: target.endpoint, message: JSON.parse(payload) });
  },
};

const watcher = () => createPushWatcher(testDb, { sender, now: () => clock });
const advance = (minutes: number) => {
  clock = new Date(clock.getTime() + minutes * MINUTE);
};

/** A tick that first sees the current state, then one past the delay. */
async function settle(minutes = 2): Promise<void> {
  await watcher().tick();
  advance(minutes);
  await watcher().tick();
}

function endpointOf(name: string): string {
  return `https://fcm.googleapis.com/fcm/send/${name}`;
}

async function request(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = { cookie: session.cookie, 'x-csrf-token': session.csrf },
) {
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, text };
}

const subscriptionBody = (name: string) => ({
  endpoint: endpointOf(name),
  keys: { p256dh: 'B'.padEnd(87, 'a'), auth: 'a'.repeat(22) },
  label: `Device ${name}`,
});

async function subscribe(name = 'phone') {
  const res = await request('POST', '/api/v1/push/devices', subscriptionBody(name));
  expect(res.status).toBe(201);
  return res.body as { id: number };
}

async function createIssue(title: string) {
  return createIssuesService(testDb).createIssue({ projectId, title });
}

async function ask(issueId: number): Promise<void> {
  await testDb
    .insert(issueQuestions)
    .values({ issueId, authorKind: 'agent', questionMd: 'Which one?' });
}

async function answer(issueId: number): Promise<void> {
  await testDb
    .update(issueQuestions)
    .set({ status: 'answered', answerMd: 'This one', answeredAt: clock })
    .where(eq(issueQuestions.issueId, issueId));
}

async function setOrderState(issueId: number, state: 'held' | 'queued'): Promise<void> {
  await testDb
    .update(workOrders)
    .set({ state, holdReason: state === 'held' ? 'stopped' : null })
    .where(eq(workOrders.issueId, issueId));
}

async function seedRunner(lastUsedMinutesAgo: number | null, enabled = true) {
  const [token] = await testDb
    .insert(apiTokens)
    .values({
      name: `runner-${randomUUID()}`,
      tokenHash: hashToken(`tb_${randomUUID()}`),
      lastUsedAt:
        lastUsedMinutesAgo === null
          ? null
          : new Date(clock.getTime() - lastUsedMinutesAgo * MINUTE),
    })
    .returning();
  const agent = await createAgentsService(testDb).registerAgent({
    tokenId: token!.id,
    displayName: 'Laptop',
    kind: 'runner',
    capacity: 1,
    allowedProjectIds: [projectId],
    allowedRepositoryIds: [],
    capabilityLabels: [],
  });
  if (!enabled) await testDb.update(agents).set({ enabled }).where(eq(agents.id, agent.id));
  return token!;
}

describe.skipIf(!url)('web push', () => {
  beforeAll(async () => {
    await setupTestDb();
  });
  afterAll(async () => {
    await closeTestDb();
  });
  beforeEach(async () => {
    await truncateAll(testDb);
    sent = [];
    privateKeys = [];
    failures = new Map();
    clock = new Date();
    app = createApp({ db: testDb, pushSender: sender });
    const res = await app.request('/api/v1/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'owner@example.com', password: 'correct horse battery' }),
    });
    const cookies = res.headers.getSetCookie().map((line) => line.split(';')[0]!);
    session = {
      cookie: cookies.join('; '),
      csrf: cookies.find((c) => c.startsWith('tb_csrf='))!.slice('tb_csrf='.length),
    };
    const [project] = await testDb
      .insert(projects)
      .values({ name: 'Proj', slug: 'proj', keyPrefix: 'TB', executionMode: 'managed' })
      .returning();
    projectId = project!.id;
  });

  describe('API', () => {
    it('needs a session and the CSRF token, and ignores API tokens', async () => {
      const bearer = `tb_${randomUUID()}`;
      await testDb.insert(apiTokens).values({ name: 't', tokenHash: hashToken(bearer) });
      const routes: [string, string][] = [
        ['GET', '/api/v1/push/public-key'],
        ['GET', '/api/v1/push/devices'],
        ['POST', '/api/v1/push/devices'],
        ['DELETE', '/api/v1/push/devices/1'],
        ['POST', '/api/v1/push/test'],
      ];
      for (const [method, path] of routes) {
        const csrf = { cookie: 'tb_csrf=x', 'x-csrf-token': 'x' };
        expect((await request(method, path, undefined, csrf)).status).toBe(401);
        const withToken = { ...csrf, authorization: `Bearer ${bearer}` };
        expect((await request(method, path, undefined, withToken)).status).toBe(401);
        if (method !== 'GET') {
          const noCsrf = { cookie: session.cookie };
          expect((await request(method, path, undefined, noCsrf)).status).toBe(403);
        }
      }
    });

    it('creates one key pair, even under concurrency, and never exposes it', async () => {
      const keys = await Promise.all(
        [1, 2, 3, 4].map(() => request('GET', '/api/v1/push/public-key')),
      );
      expect(new Set(keys.map((res) => res.body.publicKey)).size).toBe(1);
      const rows = await testDb.select().from(pushVapidKeys);
      expect(rows).toHaveLength(1);
      const secret = rows[0]!.privateKey;

      await subscribe();
      const responses = [
        keys[0]!,
        await request('GET', '/api/v1/push/devices'),
        await request('POST', '/api/v1/push/devices', subscriptionBody('phone')),
        await request('POST', '/api/v1/push/test'),
      ];
      for (const res of responses) expect(res.text).not.toContain(secret);
      expect(privateKeys).toEqual([secret]);
    });

    it('lists devices without the endpoint or keys, upserts and removes', async () => {
      const { id } = await subscribe();
      await subscribe();
      const list = await request('GET', '/api/v1/push/devices');
      expect(list.body).toHaveLength(1);
      expect(Object.keys(list.body[0]).sort()).toEqual([
        'createdAt',
        'endpointHash',
        'id',
        'label',
        'lastSuccessAt',
      ]);
      expect(list.text).not.toContain('fcm.googleapis.com');
      expect((await request('DELETE', `/api/v1/push/devices/${id}`)).status).toBe(204);
      expect((await request('DELETE', `/api/v1/push/devices/${id}`)).status).toBe(404);
    });

    it('refuses an endpoint outside the push services', async () => {
      for (const endpoint of ['https://10.0.0.5/x', 'http://fcm.googleapis.com/x']) {
        const res = await request('POST', '/api/v1/push/devices', {
          ...subscriptionBody('x'),
          endpoint,
        });
        expect(res.status).toBe(400);
      }
      expect(await testDb.select().from(pushSubscriptions)).toHaveLength(0);
    });

    it('caps the number of devices', async () => {
      for (let i = 0; i < 10; i += 1) await subscribe(`d${i}`);
      const res = await request('POST', '/api/v1/push/devices', subscriptionBody('d10'));
      expect(res.status).toBe(409);
      await subscribe('d3');
    });

    it('does not let one failing device block another, and drops gone ones', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      for (const name of ['gone', 'missing', 'broken', 'fine']) await subscribe(name);
      failures.set(endpointOf('gone'), 410);
      failures.set(endpointOf('missing'), 404);
      failures.set(endpointOf('broken'), 500);

      const res = await request('POST', '/api/v1/push/test');

      expect(res.body).toEqual({ sent: 1, failed: 3 });
      const left = await testDb.select().from(pushSubscriptions);
      expect(left.map((row) => row.label).sort()).toEqual(['Device broken', 'Device fine']);
      expect(left.find((row) => row.label === 'Device fine')!.lastSuccessAt).not.toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls)).not.toContain('fcm.googleapis.com');
      warn.mockRestore();
    });
  });

  describe('watcher', () => {
    it('does nothing without a device', async () => {
      const issue = await createIssue('A');
      await ask(issue.id);
      await settle();
      expect(sent).toEqual([]);
      expect(await testDb.select().from(pushEvents)).toEqual([]);
    });

    it('announces a persisting problem once, across restarts', async () => {
      await subscribe();
      const issue = await createIssue('Choose a colour');
      await ask(issue.id);

      await watcher().tick();
      advance(1);
      await watcher().tick();
      expect(sent).toEqual([]);

      advance(1);
      await watcher().tick();
      advance(30);
      await watcher().tick();

      expect(sent.map((s) => s.message)).toEqual([
        {
          title: `${issue.key} needs an answer`,
          body: 'Choose a colour',
          path: `/issues/${issue.key}`,
          tag: `issue:${issue.key}`,
        },
      ]);
    });

    it('stays quiet about a problem that resolves itself', async () => {
      await subscribe();
      const issue = await createIssue('A');
      await ask(issue.id);
      await watcher().tick();
      await answer(issue.id);
      advance(5);
      await watcher().tick();
      expect(sent).toEqual([]);
    });

    it('announces again when the same problem returns', async () => {
      await subscribe();
      const issue = await createIssue('A');
      await setOrderState(issue.id, 'held');
      await settle();
      await setOrderState(issue.id, 'queued');
      await watcher().tick();
      await setOrderState(issue.id, 'held');
      await settle();
      expect(sent.map((s) => s.message.title)).toEqual([
        `${issue.key} is on hold`,
        `${issue.key} is on hold`,
      ]);
    });

    it('sends once when two watchers run together', async () => {
      await subscribe();
      const issue = await createIssue('A');
      await ask(issue.id);
      await watcher().tick();
      advance(2);
      await Promise.all([watcher().tick(), watcher().tick()]);
      await Promise.all([watcher().tick(), watcher().tick()]);
      expect(sent).toHaveLength(1);
    });

    it('does not announce what existed when the first device subscribed', async () => {
      const old = await createIssue('Old');
      await ask(old.id);
      await subscribe();
      await settle(20);
      expect(sent).toEqual([]);

      const fresh = await createIssue('Fresh');
      await ask(fresh.id);
      // A second device must not swallow what is pending.
      await watcher().tick();
      await subscribe('laptop');
      advance(2);
      await watcher().tick();
      expect(sent.map((s) => s.message.body)).toEqual(['Fresh', 'Fresh']);
    });

    it('baselines again after every device was removed', async () => {
      const { id } = await subscribe();
      await request('DELETE', `/api/v1/push/devices/${id}`);
      const issue = await createIssue('While away');
      await ask(issue.id);
      await subscribe();
      await settle(20);
      expect(sent).toEqual([]);
    });

    it('folds more than three new items into one summary, past the first page', async () => {
      await subscribe();
      for (let i = 0; i < 30; i += 1) await ask((await createIssue(`Issue ${i}`)).id);
      await settle();
      expect(sent).toHaveLength(1);
      expect(sent[0]!.message).toMatchObject({
        title: '30 items need your attention',
        path: '/work',
      });
    });

    it('sends up to three items separately', async () => {
      await subscribe();
      for (let i = 0; i < 3; i += 1) await ask((await createIssue(`Issue ${i}`)).id);
      await settle();
      expect(sent).toHaveLength(3);
    });
  });

  describe('runner offline', () => {
    it('announces one offline episode, and a later one again', async () => {
      await subscribe();
      const token = await seedRunner(16);
      await createIssue('Waiting work');

      await watcher().tick();
      await watcher().tick();
      expect(sent.map((s) => s.message.title)).toEqual(['Runner Laptop is offline']);

      // Back, then gone again.
      await testDb.update(apiTokens).set({ lastUsedAt: clock }).where(eq(apiTokens.id, token.id));
      await watcher().tick();
      advance(16);
      await watcher().tick();
      expect(sent).toHaveLength(2);
    });

    it('does not repeat when the waiting work comes and goes', async () => {
      await subscribe();
      await seedRunner(16);
      const issue = await createIssue('Waiting work');
      await watcher().tick();
      await setOrderState(issue.id, 'held');
      await watcher().tick();
      await setOrderState(issue.id, 'queued');
      await watcher().tick();
      expect(sent.filter((s) => s.message.tag.startsWith('runner:'))).toHaveLength(1);
    });

    it.each([
      ['there is no waiting work', 16, true, false],
      ['it polled recently', 14, true, true],
      ['it was never seen', null, true, true],
      ['it is disabled', 16, false, true],
    ])('stays quiet when %s', async (_name, minutes, enabled, hasWork) => {
      await subscribe();
      await seedRunner(minutes, enabled);
      if (hasWork) await createIssue('Waiting work');
      await watcher().tick();
      expect(sent).toEqual([]);
    });
  });
});
