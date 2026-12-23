import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { setupTestDb, testDb, truncateAll, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import {
  agentRuns,
  apiTokens,
  deliveries,
  issues as issuesTable,
  issueLinks,
  projects,
  users,
  workOrders,
  workReceipts,
} from '../../src/server/db/schema.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createDeliveriesService } from '../../src/server/services/deliveries.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';
import { createIssueLinksService } from '../../src/server/services/issueLinks.js';
import { createReconcileDeliveryService } from '../../src/server/services/reconcileDelivery.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { createWorkQueueService } from '../../src/server/services/workQueue.js';
import { ApiError } from '../../src/server/lib/errors.js';
import type { WorkOrderSnapshot } from '../../src/shared/contracts.js';

const url = process.env.TEST_DATABASE_URL;
const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery staple';
const BASE_MS = Date.parse('2026-01-01T00:00:00.000Z');
let nowMs = BASE_MS;
const now = () => new Date(nowMs);
function advance(ms: number) {
  nowMs += ms;
}
function resetClock() {
  nowMs = BASE_MS;
}

type App = ReturnType<typeof createApp>;
let app: App;
let session: { cookie: string; csrf: string };

function cookieMap(res: Response): Map<string, string> {
  const combined = res.headers.get('set-cookie') ?? '';
  const map = new Map<string, string>();
  for (const line of combined.split(/,(?=[^;]+?=)/)) {
    const [pair] = line.split(';');
    const idx = pair.indexOf('=');
    if (idx > 0) map.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
  }
  return map;
}

async function setupSession(): Promise<void> {
  const res = await app.request('/api/v1/auth/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  expect(res.status).toBe(201);
  const cookies = cookieMap(res);
  session = {
    cookie: `tb_session=${cookies.get('tb_session')}; tb_csrf=${cookies.get('tb_csrf')}`,
    csrf: cookies.get('tb_csrf')!,
  };
}

async function req(
  method: string,
  path: string,
  body?: unknown,
  opts: { csrf?: boolean; auth?: boolean } = {},
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.auth !== false) headers.cookie = session.cookie;
  if (opts.csrf !== false && method !== 'GET') headers['x-csrf-token'] = session.csrf;
  const res = await app.request(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function seedUser(email = 'owner@example.com') {
  const [user] = await testDb.insert(users).values({ email, passwordHash: 'hash' }).returning();
  return user!;
}

async function seedProject(mode: 'legacy' | 'managed' | 'paused' = 'managed', keyPrefix = 'EX') {
  const [project] = await testDb
    .insert(projects)
    .values({ name: `Project ${keyPrefix}`, slug: `${keyPrefix.toLowerCase()}-${randomUUID().slice(0, 8)}`, keyPrefix, executionMode: mode })
    .returning();
  return project!;
}

function researchSnapshot(overrides: Partial<WorkOrderSnapshot> = {}): WorkOrderSnapshot {
  return {
    objective: 'Investigate options',
    description: '',
    criteria: [{ id: 'c1', text: 'Report written' }],
    allowedRepositoryIds: [],
    requiredCapabilities: [],
    requiredArtifactRoles: [{ role: 'report', kind: 'report' }],
    requiresHumanReview: true,
    maxAttempts: 3,
    initialBaseCommits: [],
    ...overrides,
  };
}

async function expectApiError(promise: Promise<unknown>, status: number) {
  const err = await promise.catch((e) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).status).toBe(status);
  return err as ApiError;
}

async function issueRow(issueId: number) {
  const [row] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, issueId));
  return row!;
}

async function orderRow(orderId: number) {
  const [row] = await testDb.select().from(workOrders).where(eq(workOrders.id, orderId));
  return row!;
}

async function createIssue(projectId: number, title: string, extra: { parentId?: number } = {}) {
  return insertUnqueuedIssue(testDb, {
    projectId,
    title,
    repositoryIds: [],
    ...(extra.parentId !== undefined ? { parentId: extra.parentId } : {}),
  });
}

/** Approve at the issue's current scope version (links bump the dependent's). */
async function approveIssue(issueId: number, ownerUserId: number) {
  const row = await issueRow(issueId);
  return createWorkOrdersService(testDb, { now }).approve(
    issueId,
    row.scopeVersion,
    researchSnapshot(),
    `user:${ownerUserId}`,
    randomUUID(),
  );
}

async function seedAgent(projectIds: number[], capacity = 4) {
  const [token] = await testDb
    .insert(apiTokens)
    .values({ name: `tok-${randomUUID()}`, tokenHash: `hash-${randomUUID()}` })
    .returning();
  const agent = await createAgentsService(testDb).registerAgent({
    tokenId: token!.id,
    displayName: 'Runner',
    kind: 'interactive',
    capacity,
    allowedProjectIds: projectIds,
    allowedRepositoryIds: [],
    capabilityLabels: [],
  });
  return { token: token!, agent, owner: { tokenId: token!.id, tokenName: token!.name } };
}

type SeededAgent = Awaited<ReturnType<typeof seedAgent>>;

async function completeAndAccept(
  seeded: SeededAgent,
  ownerUserId: number,
  issueKey: string,
) {
  const queue = createWorkQueueService(testDb, { now });
  const acq = await queue.acquire(seeded.owner, {
    agentId: seeded.agent.id,
    issueKey,
    requestId: randomUUID(),
  });
  expect(acq.work).not.toBeNull();
  const work = acq.work!;
  const submitted = await createDeliveriesService(testDb, { now }).submit(
    seeded.owner,
    { runId: work.runId, requestId: randomUUID() },
    {
      summary: 'Done',
      checks: [{ criterionId: 'c1', result: 'pass', evidence: 'report' }],
      artifacts: [{ role: 'report', kind: 'report', value: 'report body' }],
    },
  );
  const accepted = await createReconcileDeliveryService(testDb, { now }).acceptDelivery({
    orderId: work.orderId,
    ownerKey: `user:${ownerUserId}`,
    requestId: randomUUID(),
    expectedDeliveryId: submitted.deliveryId,
  });
  expect(accepted.issueStatus).toBe('done');
  return work;
}

describe.skipIf(!url)('issue dependency links and readiness (5A)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    resetClock();
    await truncateAll(testDb);
    app = createApp({ db: testDb });
  });

  it('fixture: A/B selectable in parallel, C never until both done, D related does not block', async () => {
    const owner = await seedUser();
    const project = await seedProject('managed', 'EX');
    const links = createIssueLinksService(testDb, { now });
    const a = await createIssue(project.id, 'API');
    const b = await createIssue(project.id, 'UI');
    const c = await createIssue(project.id, 'E2E');
    const d = await createIssue(project.id, 'Docs');
    expect([a.key, b.key, c.key, d.key]).toEqual(['EX-1', 'EX-2', 'EX-3', 'EX-4']);
    await links.createLink(a.id, `user:${owner.id}`, randomUUID(), {
      otherIssueId: c.id,
      relation: 'blocks',
    });
    await links.createLink(b.id, `user:${owner.id}`, randomUUID(), {
      otherIssueId: c.id,
      relation: 'blocks',
    });
    await links.createLink(c.id, `user:${owner.id}`, randomUUID(), {
      otherIssueId: d.id,
      relation: 'related_to',
    });
    // Approve in A, C, B, D order: without the dependency filter the second
    // claim would pick C (approved before B); ranking alone cannot explain B.
    const orderA = await approveIssue(a.id, owner.id);
    advance(1_000);
    const orderC = await approveIssue(c.id, owner.id);
    advance(1_000);
    const orderB = await approveIssue(b.id, owner.id);
    advance(1_000);
    await approveIssue(d.id, owner.id);

    const seeded = await seedAgent([project.id], 4);
    const queue = createWorkQueueService(testDb, { now });

    const first = await queue.acquire(seeded.owner, {
      agentId: seeded.agent.id,
      requestId: randomUUID(),
    });
    expect(first.work!.issueKey).toBe(a.key);
    const second = await queue.acquire(seeded.owner, {
      agentId: seeded.agent.id,
      requestId: randomUUID(),
    });
    expect(second.work!.issueKey).toBe(b.key);
    const third = await queue.acquire(seeded.owner, {
      agentId: seeded.agent.id,
      requestId: randomUUID(),
    });
    expect(third.work!.issueKey).toBe(d.key);
    const fourth = await queue.acquire(seeded.owner, {
      agentId: seeded.agent.id,
      requestId: randomUUID(),
    });
    expect(fourth.work).toBeNull();

    // Named start on C names both unmet predecessors; C stays queued/todo.
    const named = await expectApiError(
      queue.acquire(seeded.owner, {
        agentId: seeded.agent.id,
        issueKey: c.key,
        requestId: randomUUID(),
      }),
      409,
    );
    expect(named.message).toContain(a.key);
    expect(named.message).toContain(b.key);
    expect((await issueRow(c.id)).status).toBe('todo');
    expect((await orderRow(orderC.id)).state).toBe('queued');

    // Complete A only: C still blocked (B not done).
    await createDeliveriesService(testDb, { now }).submit(
      seeded.owner,
      { runId: first.work!.runId, requestId: randomUUID() },
      {
        summary: 'A done',
        checks: [{ criterionId: 'c1', result: 'pass', evidence: 'e' }],
        artifacts: [{ role: 'report', kind: 'report', value: 'r' }],
      },
    );
    const aDelivery = await testDb
      .select()
      .from(deliveries)
      .where(eq(deliveries.orderId, orderA.id));
    await createReconcileDeliveryService(testDb, { now }).acceptDelivery({
      orderId: orderA.id,
      ownerKey: `user:${owner.id}`,
      requestId: randomUUID(),
      expectedDeliveryId: aDelivery[0].id,
    });
    const stillBlocked = await expectApiError(
      queue.acquire(seeded.owner, {
        agentId: seeded.agent.id,
        issueKey: c.key,
        requestId: randomUUID(),
      }),
      409,
    );
    expect(stillBlocked.message).toContain(b.key);
    expect(stillBlocked.message).not.toContain(a.key);

    // Complete B the same way, then C becomes acquirable.
    await createDeliveriesService(testDb, { now }).submit(
      seeded.owner,
      { runId: second.work!.runId, requestId: randomUUID() },
      {
        summary: 'B done',
        checks: [{ criterionId: 'c1', result: 'pass', evidence: 'e' }],
        artifacts: [{ role: 'report', kind: 'report', value: 'r' }],
      },
    );
    const bDelivery = await testDb
      .select()
      .from(deliveries)
      .where(eq(deliveries.orderId, orderB.id));
    await createReconcileDeliveryService(testDb, { now }).acceptDelivery({
      orderId: orderB.id,
      ownerKey: `user:${owner.id}`,
      requestId: randomUUID(),
      expectedDeliveryId: bDelivery[0].id,
    });
    const ready = await queue.acquire(seeded.owner, {
      agentId: seeded.agent.id,
      requestId: randomUUID(),
    });
    expect(ready.work!.issueKey).toBe(c.key);
  });

  it('cancelled predecessor does not unblock the dependent', async () => {
    const owner = await seedUser();
    const project = await seedProject('managed', 'CX');
    const links = createIssueLinksService(testDb, { now });
    const x = await createIssue(project.id, 'Predecessor');
    const z = await createIssue(project.id, 'Dependent');
    await links.createLink(x.id, `user:${owner.id}`, randomUUID(), {
      otherIssueId: z.id,
      relation: 'blocks',
    });
    const xOrder = await approveIssue(x.id, owner.id);
    await approveIssue(z.id, owner.id);
    await createWorkOrdersService(testDb, { now }).cancel(
      xOrder.id,
      `user:${owner.id}`,
      randomUUID(),
    );
    expect((await issueRow(x.id)).status).toBe('cancelled');

    const seeded = await seedAgent([project.id]);
    const queue = createWorkQueueService(testDb, { now });
    const named = await expectApiError(
      queue.acquire(seeded.owner, {
        agentId: seeded.agent.id,
        issueKey: z.key,
        requestId: randomUUID(),
      }),
      409,
    );
    expect(named.message).toContain(x.key);
    const next = await queue.acquire(seeded.owner, {
      agentId: seeded.agent.id,
      requestId: randomUUID(),
    });
    expect(next.work).toBeNull();
    expect((await issueRow(z.id)).status).toBe('todo');
  });

  it('canonical storage: one blocks row, blocked_by derives, related sorts ids, duplicates rejected', async () => {
    const owner = await seedUser();
    const project = await seedProject('managed', 'EX');
    const links = createIssueLinksService(testDb, { now });
    const a = await createIssue(project.id, 'A');
    const b = await createIssue(project.id, 'B');
    const c = await createIssue(project.id, 'C');
    const d = await createIssue(project.id, 'D');

    const created = await links.createLink(a.id, `user:${owner.id}`, randomUUID(), {
      otherIssueId: c.id,
      relation: 'blocks',
    });
    expect(created).toMatchObject({ kind: 'blocks', sourceId: a.id, targetId: c.id });
    expect(created.sourceKey).toBe(a.key);
    expect(created.targetKey).toBe(c.key);
    // Exactly one stored row, readable from the dependent side as the same row.
    const rows = await testDb.select().from(issueLinks);
    expect(rows).toHaveLength(1);
    const fromC = await links.listLinks(c.id, `user:${owner.id}`);
    expect(fromC).toHaveLength(1);
    expect(fromC[0]).toMatchObject({ id: created.id, kind: 'blocks', sourceId: a.id, targetId: c.id });

    // Duplicate edge and reversed synonym (blocked_by from C) normalize to it.
    await expectApiError(
      links.createLink(a.id, `user:${owner.id}`, randomUUID(), {
        otherIssueId: c.id,
        relation: 'blocks',
      }),
      409,
    );
    await expectApiError(
      links.createLink(c.id, `user:${owner.id}`, randomUUID(), {
        otherIssueId: a.id,
        relation: 'blocked_by',
      }),
      409,
    );
    // Direct reverse blocks would close a 2-cycle.
    const reversed = await expectApiError(
      links.createLink(c.id, `user:${owner.id}`, randomUUID(), {
        otherIssueId: a.id,
        relation: 'blocks',
      }),
      409,
    );
    expect(reversed.message).toMatch(/cycle|cyclic/i);

    // related_to stores sorted ids once; the reversed post is a duplicate.
    const related = await links.createLink(d.id, `user:${owner.id}`, randomUUID(), {
      otherIssueId: b.id,
      relation: 'related_to',
    });
    expect(related).toMatchObject({ kind: 'related_to', sourceId: b.id, targetId: d.id });
    await expectApiError(
      links.createLink(b.id, `user:${owner.id}`, randomUUID(), {
        otherIssueId: d.id,
        relation: 'related_to',
      }),
      409,
    );

    // Self and cross-project edges are rejected before any row is written.
    await expectApiError(
      links.createLink(a.id, `user:${owner.id}`, randomUUID(), {
        otherIssueId: a.id,
        relation: 'blocks',
      }),
      400,
    );
    const otherProject = await seedProject('managed', 'OT');
    const outsider = await createIssue(otherProject.id, 'Outsider');
    await expectApiError(
      links.createLink(a.id, `user:${owner.id}`, randomUUID(), {
        otherIssueId: outsider.id,
        relation: 'related_to',
      }),
      400,
    );
    await expectApiError(
      links.createLink(a.id, `user:${owner.id}`, randomUUID(), {
        otherIssueId: 999_999,
        relation: 'related_to',
      }),
      404,
    );
    // Token owners are not the human owner of link mutations.
    await expectApiError(
      links.createLink(a.id, 'token:7', randomUUID(), {
        otherIssueId: b.id,
        relation: 'related_to',
      }),
      403,
    );
    expect(await testDb.select().from(issueLinks)).toHaveLength(2);
  });

  it('rejects cyclic blocks through a chain and duplicate_of chains', async () => {
    const owner = await seedUser();
    const project = await seedProject('managed', 'EX');
    const links = createIssueLinksService(testDb, { now });
    const a = await createIssue(project.id, 'A');
    const b = await createIssue(project.id, 'B');
    const c = await createIssue(project.id, 'C');
    await links.createLink(a.id, `user:${owner.id}`, randomUUID(), { otherIssueId: b.id, relation: 'blocks' });
    await links.createLink(b.id, `user:${owner.id}`, randomUUID(), { otherIssueId: c.id, relation: 'blocks' });
    const cyclic = await expectApiError(
      links.createLink(c.id, `user:${owner.id}`, randomUUID(), { otherIssueId: a.id, relation: 'blocks' }),
      409,
    );
    expect(cyclic.message).toMatch(/cycle|cyclic/i);

    const canon = await createIssue(project.id, 'Canon');
    const dup = await createIssue(project.id, 'Dup');
    const dup2 = await createIssue(project.id, 'Dup2');
    const canon2 = await createIssue(project.id, 'Canon2');
    await links.createLink(dup.id, `user:${owner.id}`, randomUUID(), {
      otherIssueId: canon.id,
      relation: 'duplicate_of',
    });
    // Pointing at a duplicate (chain) and making a canonical a duplicate
    // (cycle/chain) and giving one issue two canonicals all conflict.
    await expectApiError(
      links.createLink(dup2.id, `user:${owner.id}`, randomUUID(), {
        otherIssueId: dup.id,
        relation: 'duplicate_of',
      }),
      409,
    );
    await expectApiError(
      links.createLink(canon.id, `user:${owner.id}`, randomUUID(), {
        otherIssueId: dup.id,
        relation: 'duplicate_of',
      }),
      409,
    );
    await expectApiError(
      links.createLink(dup.id, `user:${owner.id}`, randomUUID(), {
        otherIssueId: canon2.id,
        relation: 'duplicate_of',
      }),
      409,
    );
    const stored = await testDb.select().from(issueLinks).where(eq(issueLinks.kind, 'duplicate_of'));
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ sourceId: dup.id, targetId: canon.id });
  });

  it('duplicate_of disables automatic selection until the link is resolved', async () => {
    const owner = await seedUser();
    const project = await seedProject('managed', 'EX');
    const links = createIssueLinksService(testDb, { now });
    const canon = await createIssue(project.id, 'Canon');
    const dup = await createIssue(project.id, 'Dup');
    const dupLink = await links.createLink(dup.id, `user:${owner.id}`, randomUUID(), {
      otherIssueId: canon.id,
      relation: 'duplicate_of',
    });
    await approveIssue(canon.id, owner.id);
    advance(1_000);
    const dupOrder = await approveIssue(dup.id, owner.id);
    const seeded = await seedAgent([project.id], 2);
    const queue = createWorkQueueService(testDb, { now });

    const named = await expectApiError(
      queue.acquire(seeded.owner, {
        agentId: seeded.agent.id,
        issueKey: dup.key,
        requestId: randomUUID(),
      }),
      409,
    );
    expect(named.message).toMatch(/duplicate/i);
    expect(named.message).toContain(canon.key);
    const next = await queue.acquire(seeded.owner, {
      agentId: seeded.agent.id,
      requestId: randomUUID(),
    });
    expect(next.work!.issueKey).toBe(canon.key);

    // Resolving the duplicate link requeues the still-queued order.
    await links.deleteLink(dup.id, dupLink.id, `user:${owner.id}`, randomUUID(), {
      confirmUnresolved: true,
    });
    const liveOrders = await testDb
      .select()
      .from(workOrders)
      .where(eq(workOrders.issueId, dup.id));
    const freshOrder = liveOrders.find((row) => row.state === 'queued');
    expect(freshOrder).toBeDefined();
    const acquired = await queue.acquire(seeded.owner, {
      agentId: seeded.agent.id,
      issueKey: dup.key,
      requestId: randomUUID(),
    });
    expect(acquired.work!.issueKey).toBe(dup.key);
  });

  it('concurrent inverse blocks edges: exactly one succeeds, the other conflicts', async () => {
    const owner = await seedUser();
    const project = await seedProject('managed', 'EX');
    const links = createIssueLinksService(testDb, { now });
    const a = await createIssue(project.id, 'A');
    const c = await createIssue(project.id, 'C');
    const settled = await Promise.allSettled([
      links.createLink(a.id, `user:${owner.id}`, randomUUID(), {
        otherIssueId: c.id,
        relation: 'blocks',
      }),
      links.createLink(c.id, `user:${owner.id}`, randomUUID(), {
        otherIssueId: a.id,
        relation: 'blocks',
      }),
    ]);
    const fulfilled = settled.filter((s) => s.status === 'fulfilled');
    const rejected = settled.filter((s) => s.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const reason = (rejected[0] as PromiseRejectedResult).reason;
    expect(reason).toBeInstanceOf(ApiError);
    expect((reason as ApiError).status).toBe(409);
    const rows = await testDb.select().from(issueLinks);
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('blocks');
  });

  it('owner retry replays a link creation by request id; mismatched reuse conflicts', async () => {
    const owner = await seedUser();
    const project = await seedProject('managed', 'EX');
    const links = createIssueLinksService(testDb, { now });
    const a = await createIssue(project.id, 'A');
    const c = await createIssue(project.id, 'C');
    const requestId = randomUUID();
    const first = await links.createLink(a.id, `user:${owner.id}`, requestId, {
      otherIssueId: c.id,
      relation: 'blocks',
    });
    const replay = await links.createLink(a.id, `user:${owner.id}`, requestId, {
      otherIssueId: c.id,
      relation: 'blocks',
    });
    expect(replay.id).toBe(first.id);
    expect(await testDb.select().from(issueLinks)).toHaveLength(1);
    await expectApiError(
      links.createLink(a.id, `user:${owner.id}`, requestId, {
        otherIssueId: c.id,
        relation: 'related_to',
      }),
      409,
    );
  });

  it('scheduling edges require supersede first for a current dependent order and bump scope', async () => {
    const owner = await seedUser();
    const project = await seedProject('managed', 'EX');
    const links = createIssueLinksService(testDb, { now });
    const a = await createIssue(project.id, 'A');
    const c = await createIssue(project.id, 'C');
    const cOrder = await approveIssue(c.id, owner.id);
    const scopeAtApprove = (await orderRow(cOrder.id)).scopeVersion;
    const seeded = await seedAgent([project.id]);
    await createWorkQueueService(testDb, { now }).acquire(seeded.owner, {
      agentId: seeded.agent.id,
      issueKey: c.key,
      requestId: randomUUID(),
    });

    const refused = await expectApiError(
      links.createLink(a.id, `user:${owner.id}`, randomUUID(), {
        otherIssueId: c.id,
        relation: 'blocks',
      }),
      409,
    );
    expect(refused.message).toMatch(/supersede/i);
    expect(await testDb.select().from(issueLinks)).toEqual([]);

    // related_to is not a scheduling edge: it may be added under a live order.
    await links.createLink(a.id, `user:${owner.id}`, randomUUID(), {
      otherIssueId: c.id,
      relation: 'related_to',
    });

    await createWorkOrdersService(testDb, { now }).supersede(
      cOrder.id,
      `user:${owner.id}`,
      randomUUID(),
    );
    await links.createLink(a.id, `user:${owner.id}`, randomUUID(), {
      otherIssueId: c.id,
      relation: 'blocks',
    });
    const bumped = await issueRow(c.id);
    expect(bumped.scopeVersion).toBe(scopeAtApprove + 1);
    // The superseded approval scope is now stale; fresh approval needs it.
    await expectApiError(
      createWorkOrdersService(testDb, { now }).approve(
        c.id,
        scopeAtApprove,
        researchSnapshot(),
        `user:${owner.id}`,
        randomUUID(),
      ),
      409,
    );
    const fresh = await approveIssue(c.id, owner.id);
    expect(fresh.scopeVersion).toBe(scopeAtApprove + 1);
  });

  it('delete rules: unresolved blocks and duplicates need confirmation, resolved deletes freely, replay is safe', async () => {
    const owner = await seedUser();
    const project = await seedProject('managed', 'EX');
    const links = createIssueLinksService(testDb, { now });
    const a = await createIssue(project.id, 'A');
    const c = await createIssue(project.id, 'C');
    // Anchor-side blocked_by from C stores the canonical row A blocks C.
    const blocksLink = await links.createLink(c.id, `user:${owner.id}`, randomUUID(), {
      otherIssueId: a.id,
      relation: 'blocked_by',
    });
    expect(blocksLink).toMatchObject({ kind: 'blocks', sourceId: a.id, targetId: c.id });

    const refused = await expectApiError(
      links.deleteLink(c.id, blocksLink.id, `user:${owner.id}`, randomUUID(), {}),
      409,
    );
    expect(refused.message).toMatch(/unresolved|confirm/i);
    expect(refused.message).toContain(a.key);
    expect(await testDb.select().from(issueLinks)).toHaveLength(1);

    // Wrong anchor: the link does not involve this issue path as its owner
    // view — deleting through an unrelated issue is a 404.
    const stray = await createIssue(project.id, 'Stray');
    await expectApiError(
      links.deleteLink(stray.id, blocksLink.id, `user:${owner.id}`, randomUUID(), {
        confirmUnresolved: true,
      }),
      404,
    );

    // Token owners can never take the confirmed-deletion path either.
    await expectApiError(
      links.deleteLink(c.id, blocksLink.id, 'token:7', randomUUID(), {
        confirmUnresolved: true,
      }),
      403,
    );
    expect(await testDb.select().from(issueLinks)).toHaveLength(1);

    // Explicit confirmation erases the unresolved requirement (not silently).
    const deleteRequest = randomUUID();
    const deleted = await links.deleteLink(c.id, blocksLink.id, `user:${owner.id}`, deleteRequest, {
      confirmUnresolved: true,
    });
    expect(deleted).toMatchObject({ deleted: true, linkId: blocksLink.id });
    expect(await testDb.select().from(issueLinks)).toEqual([]);
    // Owner retry of the same delete UUID replays without a 404.
    const replay = await links.deleteLink(
      c.id,
      blocksLink.id,
      `user:${owner.id}`,
      deleteRequest,
      { confirmUnresolved: true },
    );
    expect(replay).toMatchObject({ deleted: true, linkId: blocksLink.id });
    // The confirmed deletion is receipt-pinned to the owner + request UUID.
    const deleteReceipts = await testDb
      .select()
      .from(workReceipts)
      .where(eq(workReceipts.operation, 'delete_issue_link'));
    expect(deleteReceipts).toHaveLength(1);
    expect(deleteReceipts[0]).toMatchObject({
      ownerKey: `user:${owner.id}`,
      requestId: deleteRequest,
      resultRef: `issue_link:${blocksLink.id}`,
    });

    // A resolved requirement (predecessor done) deletes without confirmation.
    const b = await createIssue(project.id, 'B');
    const e = await createIssue(project.id, 'E');
    const resolvedLink = await links.createLink(b.id, `user:${owner.id}`, randomUUID(), {
      otherIssueId: e.id,
      relation: 'blocks',
    });
    await testDb.update(issuesTable).set({ status: 'done' }).where(eq(issuesTable.id, b.id));
    await links.deleteLink(e.id, resolvedLink.id, `user:${owner.id}`, randomUUID(), {});
    expect(await testDb.select().from(issueLinks)).toEqual([]);

    // Deleting a scheduling edge under a current dependent order needs
    // supersede first even with confirmation.
    const f = await createIssue(project.id, 'F');
    const g = await createIssue(project.id, 'G');
    const fgLink = await links.createLink(f.id, `user:${owner.id}`, randomUUID(), {
      otherIssueId: g.id,
      relation: 'blocks',
    });
    await testDb.update(issuesTable).set({ status: 'done' }).where(eq(issuesTable.id, f.id));
    const gOrder = await approveIssue(g.id, owner.id);
    const seeded = await seedAgent([project.id]);
    await createWorkQueueService(testDb, { now }).acquire(seeded.owner, {
      agentId: seeded.agent.id,
      issueKey: g.key,
      requestId: randomUUID(),
    });
    const held = await expectApiError(
      links.deleteLink(g.id, fgLink.id, `user:${owner.id}`, randomUUID(), {
        confirmUnresolved: true,
      }),
      409,
    );
    expect(held.message).toMatch(/supersede/i);
    expect(gOrder.state).toBe('queued');
    expect(await testDb.select().from(issueLinks)).toHaveLength(1);
  });

  it('deleting a predecessor issue is refused while a dependent requirement is unresolved', async () => {
    const owner = await seedUser();
    const project = await seedProject('managed', 'EX');
    const links = createIssueLinksService(testDb, { now });
    const a = await createIssue(project.id, 'A');
    const c = await createIssue(project.id, 'C');
    await links.createLink(a.id, `user:${owner.id}`, randomUUID(), {
      otherIssueId: c.id,
      relation: 'blocks',
    });
    const issuesSvc = createIssuesService(testDb, { now });
    const refused = await expectApiError(issuesSvc.deleteIssue(a.id), 409);
    expect(refused.message).toMatch(/unresolved|depend/i);
    expect((await issueRow(c.id)).status).toBe('backlog');
    // Once the dependent is terminal the requirement is resolved and the
    // predecessor may be deleted (the link cascades away).
    await testDb.update(issuesTable).set({ status: 'done' }).where(eq(issuesTable.id, c.id));
    await issuesSvc.deleteIssue(a.id);
    expect(await testDb.select().from(issueLinks)).toEqual([]);
  });

  it('deleting a container is refused when a sub-issue is a predecessor or canonical duplicate elsewhere', async () => {
    const owner = await seedUser();
    const project = await seedProject('managed', 'EX');
    const links = createIssueLinksService(testDb, { now });
    const issuesSvc = createIssuesService(testDb, { now });

    // Container -> sub blocks a dependent elsewhere: deleting the parent
    // would cascade-delete the sub and silently erase the requirement.
    const container = await createIssue(project.id, 'Container');
    const sub = await createIssue(project.id, 'Sub predecessor', { parentId: container.id });
    const dependent = await createIssue(project.id, 'Dependent');
    const subLink = await links.createLink(sub.id, `user:${owner.id}`, randomUUID(), {
      otherIssueId: dependent.id,
      relation: 'blocks',
    });
    const refused = await expectApiError(issuesSvc.deleteIssue(container.id), 409);
    expect(refused.message).toMatch(/unresolved|depend/i);
    expect(refused.message).toContain(dependent.key);
    expect((await issueRow(container.id)).key).toBe(container.key);
    expect((await issueRow(sub.id)).key).toBe(sub.key);

    // The confirmed link-deletion path still works from the sub anchor;
    // afterwards the container (and its sub) can be deleted.
    await links.deleteLink(sub.id, subLink.id, `user:${owner.id}`, randomUUID(), {
      confirmUnresolved: true,
    });
    await issuesSvc.deleteIssue(container.id);
    expect(
      await testDb.select().from(issuesTable).where(eq(issuesTable.id, sub.id)),
    ).toEqual([]);

    // Same bypass via duplicate_of: sub is the canonical target.
    const container2 = await createIssue(project.id, 'Container2');
    const subCanon = await createIssue(project.id, 'Sub canonical', { parentId: container2.id });
    const dup = await createIssue(project.id, 'Duplicate elsewhere');
    await links.createLink(dup.id, `user:${owner.id}`, randomUUID(), {
      otherIssueId: subCanon.id,
      relation: 'duplicate_of',
    });
    const refused2 = await expectApiError(issuesSvc.deleteIssue(container2.id), 409);
    expect(refused2.message).toMatch(/unresolved|duplicate/i);
    expect(refused2.message).toContain(dup.key);
    expect((await issueRow(subCanon.id)).key).toBe(subCanon.key);
  });

  it('planning containers are rejected as dependency endpoints and cannot be created by attach', async () => {
    const owner = await seedUser();
    const project = await seedProject('managed', 'EX');
    const links = createIssueLinksService(testDb, { now });
    const parent = await createIssue(project.id, 'Parent');
    const child = await createIssue(project.id, 'Child', { parentId: parent.id });
    const leaf = await createIssue(project.id, 'Leaf');
    const other = await createIssue(project.id, 'Other');

    const refused = await expectApiError(
      links.createLink(parent.id, `user:${owner.id}`, randomUUID(), {
        otherIssueId: leaf.id,
        relation: 'blocks',
      }),
      409,
    );
    expect(refused.message).toMatch(/sub-issue|container|planning/i);
    await expectApiError(
      links.createLink(leaf.id, `user:${owner.id}`, randomUUID(), {
        otherIssueId: parent.id,
        relation: 'duplicate_of',
      }),
      409,
    );
    // related_to is informational for scheduling, but containers are
    // rejected as endpoints of every dependency kind.
    await expectApiError(
      links.createLink(parent.id, `user:${owner.id}`, randomUUID(), {
        otherIssueId: leaf.id,
        relation: 'related_to',
      }),
      409,
    );
    // A related_to-only endpoint likewise cannot later become a container.
    const relLeaf = await createIssue(project.id, 'Related leaf');
    await links.createLink(relLeaf.id, `user:${owner.id}`, randomUUID(), {
      otherIssueId: leaf.id,
      relation: 'related_to',
    });
    const relContainer = await expectApiError(
      createIssuesService(testDb, { now }).createIssue({
        projectId: project.id,
        title: 'Sub of related leaf',
        parentId: relLeaf.id,
      }),
      409,
    );
    expect(relContainer.message).toMatch(/depend|container|sub-issue/i);

    // A dependency endpoint cannot later become a container: neither by
    // creating a sub-issue under it nor by attaching an issue under it.
    await links.createLink(leaf.id, `user:${owner.id}`, randomUUID(), {
      otherIssueId: other.id,
      relation: 'blocks',
    });
    const issuesSvc = createIssuesService(testDb, { now });
    const created = await expectApiError(
      issuesSvc.createIssue({ projectId: project.id, title: 'New sub', parentId: leaf.id }),
      409,
    );
    expect(created.message).toMatch(/depend|container|sub-issue/i);
    const attached = await expectApiError(
      issuesSvc.updateIssue(other.id, { parentId: leaf.id }),
      409,
    );
    expect(attached.message).toMatch(/depend|container|sub-issue/i);
    expect(child.parentId).toBe(parent.id);
  });

  it('an active approved leaf cannot become a container by attach or sub-creation', async () => {
    const owner = await seedUser();
    const project = await seedProject('managed', 'EX');
    const issuesSvc = createIssuesService(testDb, { now });
    const approved = await createIssue(project.id, 'Approved leaf');
    await approveIssue(approved.id, owner.id);
    const seeded = await seedAgent([project.id]);
    await createWorkQueueService(testDb, { now }).acquire(seeded.owner, {
      agentId: seeded.agent.id,
      issueKey: approved.key,
      requestId: randomUUID(),
    });
    const plain = await createIssue(project.id, 'Plain');
    await expectApiError(
      issuesSvc.createIssue({ projectId: project.id, title: 'Sub of approved', parentId: approved.id }),
      409,
    );
    await expectApiError(issuesSvc.updateIssue(plain.id, { parentId: approved.id }), 409);
    // The same attach under a plain (unapproved, unlinked) issue still works.
    const container = await createIssue(project.id, 'Plain container');
    const attached = await issuesSvc.updateIssue(plain.id, { parentId: container.id });
    expect(attached.parentId).toBe(container.id);
  });

  it('legacy claims refuse even when a leftover legacy project still has links', async () => {
    const owner = await seedUser();
    const project = await seedProject('legacy', 'LG');
    const links = createIssueLinksService(testDb, { now });
    const a = await createIssue(project.id, 'A');
    const c = await createIssue(project.id, 'C');
    await links.createLink(a.id, `user:${owner.id}`, randomUUID(), {
      otherIssueId: c.id,
      relation: 'blocks',
    });
    const issuesSvc = createIssuesService(testDb, { now });
    await expectApiError(issuesSvc.claimIssue(c.key), 409);
  });

  async function seedChain() {
    const owner = await seedUser(`chain-${randomUUID()}@example.com`);
    const project = await seedProject('managed', 'EX');
    const links = createIssueLinksService(testDb, { now });
    const a = await createIssue(project.id, 'Predecessor');
    const c = await createIssue(project.id, 'Dependent');
    await links.createLink(a.id, `user:${owner.id}`, randomUUID(), {
      otherIssueId: c.id,
      relation: 'blocks',
    });
    const aOrder = await approveIssue(a.id, owner.id);
    advance(1_000);
    const cOrder = await approveIssue(c.id, owner.id);
    const seeded = await seedAgent([project.id], 2);
    await completeAndAccept(seeded, owner.id, a.key);
    expect((await issueRow(a.id)).status).toBe('done');
    return { owner, project, a, c, aOrder, cOrder, seeded };
  }

  it('reopening a prerequisite holds a live dependent attempt; retry is refused, fresh approval resumes', async () => {
    const { owner, a, c, cOrder, seeded } = await seedChain();
    const queue = createWorkQueueService(testDb, { now });
    const acquired = await queue.acquire(seeded.owner, {
      agentId: seeded.agent.id,
      issueKey: c.key,
      requestId: randomUUID(),
    });
    expect(acquired.work).not.toBeNull();

    await createIssuesService(testDb, { now }).updateIssue(a.id, { status: 'todo' });
    expect((await issueRow(a.id)).status).toBe('todo');

    const heldOrder = await orderRow(cOrder.id);
    expect(heldOrder.state).toBe('held');
    expect(heldOrder.holdReason).toBe('prerequisite_reopened');
    const runs = await testDb.select().from(agentRuns).where(eq(agentRuns.orderId, cOrder.id));
    expect(runs).toHaveLength(1);
    expect(runs[0].state).toBe('cancelled');
    expect(runs[0].failureCode).toBe('prerequisite_reopened');
    expect(runs[0].finishedAt).not.toBeNull();
    expect((await issueRow(c.id)).status).toBe('blocked');

    // The owner surface must not offer the retry that is refused below.
    const view = await createReconcileDeliveryService(testDb, { now }).getIssueWork(c.id);
    expect(view.availableActions).toContain('supersede');
    expect(view.availableActions).not.toContain('retry');

    // Retry before resolution is refused: this hold needs supersession.
    const retry = await expectApiError(
      createWorkOrdersService(testDb, { now }).retry(cOrder.id, `user:${owner.id}`, randomUUID()),
      409,
    );
    expect(retry.message).toMatch(/supersede/i);
    // Even after the predecessor is done again, retry stays refused.
    await approveIssue(a.id, owner.id);
    await completeAndAccept(seeded, owner.id, a.key);
    await expectApiError(
      createWorkOrdersService(testDb, { now }).retry(cOrder.id, `user:${owner.id}`, randomUUID()),
      409,
    );

    // Supersede + fresh approval is the only way back.
    await createWorkOrdersService(testDb, { now }).supersede(
      cOrder.id,
      `user:${owner.id}`,
      randomUUID(),
    );
    const freshOrder = await approveIssue(c.id, owner.id);
    const again = await queue.acquire(seeded.owner, {
      agentId: seeded.agent.id,
      issueKey: c.key,
      requestId: randomUUID(),
    });
    expect(again.work!.orderId).toBe(freshOrder.id);
  });

  it('reopening a prerequisite holds a submitted dependent order, preserves evidence, and blocks acceptance', async () => {
    const { owner, a, c, cOrder, seeded } = await seedChain();
    const queue = createWorkQueueService(testDb, { now });
    const acquired = await queue.acquire(seeded.owner, {
      agentId: seeded.agent.id,
      issueKey: c.key,
      requestId: randomUUID(),
    });
    const submitted = await createDeliveriesService(testDb, { now }).submit(
      seeded.owner,
      { runId: acquired.work!.runId, requestId: randomUUID() },
      {
        summary: 'C evidence',
        checks: [{ criterionId: 'c1', result: 'pass', evidence: 'e' }],
        artifacts: [{ role: 'report', kind: 'report', value: 'kept' }],
      },
    );

    await createIssuesService(testDb, { now }).updateIssue(a.id, { status: 'todo' });

    const heldOrder = await orderRow(cOrder.id);
    expect(heldOrder.state).toBe('held');
    expect(heldOrder.holdReason).toBe('prerequisite_reopened');
    expect((await issueRow(c.id)).status).toBe('blocked');
    // Evidence and the succeeded run are preserved untouched.
    const deliveryRows = await testDb
      .select()
      .from(deliveries)
      .where(eq(deliveries.orderId, cOrder.id));
    expect(deliveryRows).toHaveLength(1);
    expect(deliveryRows[0].id).toBe(submitted.deliveryId);
    const runs = await testDb.select().from(agentRuns).where(eq(agentRuns.orderId, cOrder.id));
    expect(runs[0].state).toBe('succeeded');
    // Acceptance is refused for a held order.
    await expectApiError(
      createReconcileDeliveryService(testDb, { now }).acceptDelivery({
        orderId: cOrder.id,
        ownerKey: `user:${owner.id}`,
        requestId: randomUUID(),
        expectedDeliveryId: submitted.deliveryId,
      }),
      409,
    );
  });

  it('reopening a prerequisite does not mutate an accepted dependent', async () => {
    const { owner, a, c, cOrder, seeded } = await seedChain();
    await completeAndAccept(seeded, owner.id, c.key);
    expect((await orderRow(cOrder.id)).state).toBe('accepted');

    await createIssuesService(testDb, { now }).updateIssue(a.id, { status: 'todo' });

    const order = await orderRow(cOrder.id);
    expect(order.state).toBe('accepted');
    expect(order.holdReason).toBeNull();
    expect((await issueRow(c.id)).status).toBe('done');
  });

  it('acceptance rechecks prerequisites: a bypassed reopen blocks auto and manual acceptance', async () => {
    const { owner, a, c, cOrder, seeded } = await seedChain();
    const queue = createWorkQueueService(testDb, { now });
    const acquired = await queue.acquire(seeded.owner, {
      agentId: seeded.agent.id,
      issueKey: c.key,
      requestId: randomUUID(),
    });
    const submitted = await createDeliveriesService(testDb, { now }).submit(
      seeded.owner,
      { runId: acquired.work!.runId, requestId: randomUUID() },
      {
        summary: 'C evidence',
        checks: [{ criterionId: 'c1', result: 'pass', evidence: 'e' }],
        artifacts: [{ role: 'report', kind: 'report', value: 'kept' }],
      },
    );
    // Bypass the issues service (no hold): the reconcile recheck is the guard.
    await testDb.update(issuesTable).set({ status: 'todo' }).where(eq(issuesTable.id, a.id));

    const reconcile = createReconcileDeliveryService(testDb, { now });
    const verdict = await reconcile.evaluateDelivery(cOrder.id);
    expect(verdict.blockedReasons).toContain('prerequisite_unmet');
    expect(verdict.acceptBlockedReasons).toContain('prerequisite_unmet');
    const outcome = await reconcile.reconcileDelivery(cOrder.id);
    expect(outcome.accepted).toBe(false);
    expect(outcome.blockedReasons).toContain('prerequisite_unmet');
    const refused = await expectApiError(
      reconcile.acceptDelivery({
        orderId: cOrder.id,
        ownerKey: `user:${owner.id}`,
        requestId: randomUUID(),
        expectedDeliveryId: submitted.deliveryId,
      }),
      409,
    );
    expect(refused.message).toContain('prerequisite_unmet');
    // The recheck refuses acceptance without rewriting the submitted facts.
    expect((await orderRow(cOrder.id)).state).toBe('submitted');
  });

  it('REST: owner-only session links with CSRF, canonical rows, unresolved delete guard', async () => {
    await setupSession();
    const project = await seedProject('managed', 'EX');
    const a = await createIssue(project.id, 'A');
    const c = await createIssue(project.id, 'C');

    const unauth = await req('GET', `/api/v1/work/issues/${a.id}/links`, undefined, {
      auth: false,
    });
    expect(unauth.status).toBe(401);
    const noCsrf = await req(
      'POST',
      `/api/v1/work/issues/${a.id}/links`,
      { requestId: randomUUID(), otherIssueId: c.id, relation: 'blocks' },
      { csrf: false },
    );
    expect(noCsrf.status).toBe(403);

    const created = await req('POST', `/api/v1/work/issues/${a.id}/links`, {
      requestId: randomUUID(),
      otherIssueId: c.id,
      relation: 'blocks',
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      kind: 'blocks',
      sourceId: a.id,
      targetId: c.id,
      sourceKey: a.key,
      targetKey: c.key,
    });

    const listForC = await req('GET', `/api/v1/work/issues/${c.id}/links`);
    expect(listForC.status).toBe(200);
    expect(listForC.body).toHaveLength(1);
    expect(listForC.body[0].id).toBe(created.body.id);

    const refusedDelete = await req(
      'DELETE',
      `/api/v1/work/issues/${c.id}/links/${created.body.id}`,
      { requestId: randomUUID() },
    );
    expect(refusedDelete.status).toBe(409);
    const deleted = await req('DELETE', `/api/v1/work/issues/${c.id}/links/${created.body.id}`, {
      requestId: randomUUID(),
      confirmUnresolved: true,
    });
    expect(deleted.status).toBe(200);
    expect(await testDb.select().from(issueLinks)).toEqual([]);
  });

  it('lists links in creation order for both endpoints', async () => {
    const owner = await seedUser();
    const project = await seedProject('managed', 'EX');
    const links = createIssueLinksService(testDb, { now });
    const a = await createIssue(project.id, 'A');
    const b = await createIssue(project.id, 'B');
    const c = await createIssue(project.id, 'C');
    const first = await links.createLink(a.id, `user:${owner.id}`, randomUUID(), {
      otherIssueId: b.id,
      relation: 'related_to',
    });
    advance(1_000);
    const second = await links.createLink(a.id, `user:${owner.id}`, randomUUID(), {
      otherIssueId: c.id,
      relation: 'blocks',
    });
    const listed = await links.listLinks(a.id, `user:${owner.id}`);
    expect(listed.map((l) => l.id)).toEqual([first.id, second.id]);
    expect(
      (await testDb.select().from(issueLinks).orderBy(asc(issueLinks.id))).map((l) => l.id),
    ).toEqual([first.id, second.id]);
  });
});
