import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import {
  agentRuns,
  apiTokens,
  issues as issuesTable,
  issueQuestions,
  projects,
  repositories,
  users,
  workOrders,
} from '../../src/server/db/schema.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createDeliveriesService } from '../../src/server/services/deliveries.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';
import { createIssueLinksService } from '../../src/server/services/issueLinks.js';
import { createReconcileDeliveryService } from '../../src/server/services/reconcileDelivery.js';
import { createRunsService } from '../../src/server/services/runs.js';
import { createWorkContextService } from '../../src/server/services/workContext.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { createWorkQueueService } from '../../src/server/services/workQueue.js';
import type {
  WorkOrderSnapshot,
  WorkOverviewResponse,
} from '../../src/shared/contracts.js';

const url = process.env.TEST_DATABASE_URL;
const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery staple';
const HEAD_A = 'a'.repeat(40);

type App = ReturnType<typeof createApp>;
let app: App;
let session: { cookie: string; csrf: string };

function cookieMap(res: Response): Map<string, string> {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  const lines =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : [res.headers.get('set-cookie') ?? ''];
  const map = new Map<string, string>();
  for (const line of lines) {
    for (const part of line.split(/,(?=[^;]+?=)/)) {
      const [pair] = part.split(';');
      const idx = pair.indexOf('=');
      if (idx > 0) map.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
    }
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
  opts: { auth?: boolean } = {},
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.auth !== false) headers.cookie = session.cookie;
  if (method !== 'GET') headers['x-csrf-token'] = session.csrf;
  const res = await app.request(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function seedProject(mode: 'managed' | 'paused' = 'managed') {
  const [project] = await testDb
    .insert(projects)
    .values({ name: 'Proj', slug: 'proj', keyPrefix: 'IS', executionMode: mode, onPrMerged: 'review' })
    .returning();
  return project!;
}

async function seedRepo() {
  const [repo] = await testDb
    .insert(repositories)
    .values({
      name: 'Repo A',
      slug: 'repo-a',
      githubFullName: 'owner/repo-a',
      githubRepoId: 111_001,
      defaultBranch: 'main',
    })
    .returning();
  return repo!;
}

async function seedUser() {
  const [user] = await testDb
    .insert(users)
    .values({ email: `approver-${randomUUID()}@example.com`, passwordHash: 'hash' })
    .returning();
  return user!;
}

async function seedAgent(projectId: number, repoId?: number) {
  const [token] = await testDb
    .insert(apiTokens)
    .values({ name: `agent-${randomUUID()}`, tokenHash: hashToken(`tb_${randomUUID()}`) })
    .returning();
  const agent = await createAgentsService(testDb).registerAgent({
    tokenId: token!.id,
    displayName: 'Runner One',
    kind: 'runner',
    capacity: 16,
    allowedProjectIds: [projectId],
    allowedRepositoryIds: repoId !== undefined ? [repoId] : [],
    capabilityLabels: [],
  });
  return { token: token!, agent, owner: { tokenId: token!.id, tokenName: token!.name } };
}

function researchSnapshot(overrides: Partial<WorkOrderSnapshot> = {}): WorkOrderSnapshot {
  return {
    objective: 'Investigate',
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

function implementSnapshot(repoId: number): WorkOrderSnapshot {
  return {
    objective: 'Ship it',
    description: '',
    criteria: [{ id: 'c1', text: 'It works' }],
    allowedRepositoryIds: [repoId],
    requiredCapabilities: [],
    requiredArtifactRoles: [{ role: 'patch', kind: 'pr', repositoryId: repoId }],
    requiresHumanReview: true,
    maxAttempts: 3,
    initialBaseCommits: [],
  };
}

async function approve(
  issueId: number,
  userId: number,
  snapshot: WorkOrderSnapshot,
  scopeVersion = 1,
) {
  return createWorkOrdersService(testDb).approve(
    issueId,
    scopeVersion,
    snapshot,
    `user:${userId}`,
    randomUUID(),
  );
}

/** Insert a live run row and project order/issue the way acquisition would. */
async function seedRunning(orderId: number, issueId: number, agent: any, tokenId: number) {
  const [run] = await testDb
    .insert(agentRuns)
    .values({
      orderId,
      issueId,
      agentId: agent.id,
      ownerTokenId: tokenId,
      attempt: 1,
      state: 'running',
      agentDisplayName: agent.displayName,
      startedAt: new Date(),
      heartbeatAt: new Date(),
      expiresAt: new Date(Date.now() + 60 * 60_000),
    })
    .returning();
  await testDb.update(workOrders).set({ state: 'running' }).where(eq(workOrders.id, orderId));
  await testDb.update(issuesTable).set({ status: 'in_progress' }).where(eq(issuesTable.id, issueId));
  return run!;
}

async function submitResearch(orderId: number, issueId: number, agentRec: any) {
  const run = await seedRunning(orderId, issueId, agentRec.agent, agentRec.token.id);
  return createDeliveriesService(testDb).submit(
    agentRec.owner,
    { runId: run.id, requestId: randomUUID() },
    {
      summary: 'Findings',
      checks: [{ criterionId: 'c1', result: 'pass', evidence: 'report attached' }],
      artifacts: [{ role: 'report', kind: 'report', value: 'Full report text' }],
    },
  );
}

async function submitImplement(
  orderId: number,
  issueId: number,
  agentRec: any,
  repoId: number,
  result: 'pass' | 'fail',
) {
  const run = await seedRunning(orderId, issueId, agentRec.agent, agentRec.token.id);
  return createDeliveriesService(testDb).submit(
    agentRec.owner,
    { runId: run.id, requestId: randomUUID() },
    {
      summary: 'Shipped',
      checks: [{ criterionId: 'c1', result, evidence: 'test output' }],
      artifacts: [
        {
          role: 'patch',
          kind: 'pr',
          value: 'https://github.com/owner/repo-a/pull/7',
          repositoryId: repoId,
          headSha: HEAD_A,
        },
      ],
    },
  );
}

async function getOverview(query = ''): Promise<WorkOverviewResponse> {
  const res = await req('GET', `/api/v1/work/overview${query}`);
  expect(res.status).toBe(200);
  return res.body as WorkOverviewResponse;
}

function sectionOf(overview: WorkOverviewResponse, key: string) {
  const sections = [
    'needsAttention',
    'running',
    'ready',
    'delivered',
    'recentlyAccepted',
  ] as const;
  for (const section of sections) {
    const item = overview.sections[section].items.find((row) => row.issueKey === key);
    if (item) return { section, item };
  }
  return null;
}

function allKeys(overview: WorkOverviewResponse): string[] {
  return (
    Object.values(overview.sections) as WorkOverviewResponse['sections']['ready'][]
  ).flatMap((s) => s.items.map((row) => row.issueKey));
}

describe.skipIf(!url)('work overview (6A)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb });
    await setupSession();
  });

  it('derives one primary location per issue across all seven fixture kinds', async () => {
    const project = await seedProject();
    const repo = await seedRepo();
    const user = await seedUser();
    const agentRec = await seedAgent(project.id, repo.id);
    const issuesSvc = createIssuesService(testDb);
    const queue = createWorkQueueService(testDb);
    const runsSvc = createRunsService(testDb);

    // 1. Unresolved managed question (acquired, then asked).
    const qIssue = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Question' });
    const qOrder = await approve(qIssue.id, user.id, researchSnapshot());
    const acq = await queue.acquire(agentRec.owner, {
      agentId: agentRec.agent.id,
      issueKey: qIssue.key,
      requestId: randomUUID(),
    });
    expect(acq.work).not.toBeNull();
    await runsSvc.ask(
      agentRec.owner,
      { runId: acq.work!.runId, requestId: randomUUID() },
      { questionMd: 'Which region should this target?', handoffMd: 'Blocked on region choice.' },
    );

    // 2. Held order (human stop).
    const heldIssue = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Held' });
    const heldOrder = await approve(heldIssue.id, user.id, researchSnapshot());
    await createWorkOrdersService(testDb).stop(heldOrder.id, `user:${user.id}`, randomUUID());

    // 3. Failed-check submission → failed evidence needs the owner.
    const failedIssue = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Failed checks' });
    const failedOrder = await approve(failedIssue.id, user.id, implementSnapshot(repo.id));
    await submitImplement(failedOrder.id, failedIssue.id, agentRec, repo.id, 'fail');

    // 3b. Passing research submission → owner review.
    const reviewIssue = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Owner review' });
    const reviewOrder = await approve(reviewIssue.id, user.id, researchSnapshot());
    const reviewSubmission = await submitResearch(reviewOrder.id, reviewIssue.id, agentRec);

    // 3c. Passing PR submission without a verified merge → delivered, waiting on merge.
    const deliveredIssue = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Waiting merge' });
    const deliveredOrder = await approve(deliveredIssue.id, user.id, implementSnapshot(repo.id));
    await submitImplement(deliveredOrder.id, deliveredIssue.id, agentRec, repo.id, 'pass');

    // 4. Ready: approved, queued, dependency-free.
    const readyIssue = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Ready' });
    await approve(readyIssue.id, user.id, researchSnapshot());

    // 5. Dependency waiting: linked before approval, predecessor not done.
    const predIssue = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Predecessor',
      startMode: 'human_gated',
    });
    const depIssue = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Dependent' });
    await createIssueLinksService(testDb).createLink(predIssue.id, `user:${user.id}`, randomUUID(), {
      otherIssueId: depIssue.id,
      relation: 'blocks',
    });
    const [depRow] = await testDb
      .select({ scopeVersion: issuesTable.scopeVersion })
      .from(issuesTable)
      .where(eq(issuesTable.id, depIssue.id));
    await approve(depIssue.id, user.id, researchSnapshot(), depRow!.scopeVersion);

    // 6. Active: acquired named run still live.
    const activeIssue = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Active' });
    await approve(activeIssue.id, user.id, researchSnapshot());
    const activeAcq = await queue.acquire(agentRec.owner, {
      agentId: agentRec.agent.id,
      issueKey: activeIssue.key,
      requestId: randomUUID(),
    });
    expect(activeAcq.work).not.toBeNull();

    // 6b. Expired-by-clock live run → attention, never running.
    const expiredIssue = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Expired' });
    const expiredOrder = await approve(expiredIssue.id, user.id, researchSnapshot());
    const expiredRun = await seedRunning(expiredOrder.id, expiredIssue.id, agentRec.agent, agentRec.token.id);
    await testDb
      .update(agentRuns)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(agentRuns.id, expiredRun.id));

    // 7. Accepted delivery → recentlyAccepted.
    const acceptedIssue = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Accepted' });
    const acceptedOrder = await approve(acceptedIssue.id, user.id, researchSnapshot());
    const acceptedSubmission = await submitResearch(acceptedOrder.id, acceptedIssue.id, agentRec);
    await createReconcileDeliveryService(testDb).acceptDelivery({
      orderId: acceptedOrder.id,
      ownerKey: `user:${user.id}`,
      requestId: randomUUID(),
      expectedDeliveryId: acceptedSubmission.deliveryId,
    });

    const overview = await getOverview();
    expect(overview.limit).toBe(25);

    const expectSection = (key: string, section: string, kind?: string) => {
      const found = sectionOf(overview, key);
      expect(found?.section, key).toBe(section);
      if (kind !== undefined) expect(found?.item.attentionKind, key).toBe(kind);
      return found!.item;
    };

    const q = expectSection(qIssue.key, 'needsAttention', 'open_question');
    expect(q.question?.questionMd).toContain('Which region');
    expect(q.summary).toContain('owner');
    expectSection(heldIssue.key, 'needsAttention', 'held');
    const failed = expectSection(failedIssue.key, 'needsAttention', 'failed_evidence');
    expect(failed.blocker).toContain('c1');
    expect(failed.delivery?.id).toBeGreaterThan(0);
    expect(failed.criteria[0]?.result).toBe('fail');
    expectSection(reviewIssue.key, 'needsAttention', 'owner_review');
    expect(reviewSubmission.deliveryId).toBeGreaterThan(0);
    const delivered = expectSection(deliveredIssue.key, 'delivered');
    expect(delivered.summary).toContain('patch');
    expectSection(readyIssue.key, 'ready');
    const dep = expectSection(depIssue.key, 'needsAttention', 'dependency_waiting');
    expect(dep.blocker).toContain(predIssue.key);
    expect(dep.dependencies.map((d) => d.key)).toEqual([predIssue.key]);
    const active = expectSection(activeIssue.key, 'running');
    expect(active.run?.actor).toBe('Runner One');
    expect(active.run?.attempt).toBe(1);
    expect(active.run?.heartbeatAt).not.toBeNull();
    expectSection(expiredIssue.key, 'needsAttention', 'expired_run');
    expectSection(acceptedIssue.key, 'recentlyAccepted');

    // One primary location per issue; the plain predecessor (no order) is nowhere.
    const keys = allKeys(overview);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).not.toContain(predIssue.key);
    expect(sectionOf(overview, expiredIssue.key)?.section).not.toBe('running');
    expect(sectionOf(overview, depIssue.key)?.section).not.toBe('ready');
  });

  it('mark-all-read clears unread but never attention; answering clears the attention item', async () => {
    const project = await seedProject();
    const user = await seedUser();
    const agentRec = await seedAgent(project.id);
    const issuesSvc = createIssuesService(testDb);
    const qIssue = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Question' });
    await approve(qIssue.id, user.id, researchSnapshot());
    const acq = await createWorkQueueService(testDb).acquire(agentRec.owner, {
      agentId: agentRec.agent.id,
      issueKey: qIssue.key,
      requestId: randomUUID(),
    });
    expect(acq.work).not.toBeNull();
    await createRunsService(testDb).ask(
      agentRec.owner,
      { runId: acq.work!.runId, requestId: randomUUID() },
      { questionMd: 'Pick a color?', handoffMd: 'Need a color.' },
    );
    // A history item: an agent comment (unread inbox), unrelated to resolution.
    await issuesSvc.addComment(qIssue.id, { authorKind: 'agent', bodyMd: 'Working on it' });

    const unreadRes = await req('GET', '/api/v1/inbox/unread-count');
    expect(unreadRes.status).toBe(200);
    const before = unreadRes.body;
    expect(before.unreadCount).toBeGreaterThanOrEqual(1);
    expect(before.attentionCount).toBe(1);
    const overviewBefore = await getOverview();
    expect(overviewBefore.sections.needsAttention.total).toBe(1);
    expect(overviewBefore.sections.needsAttention.items[0].issueKey).toBe(qIssue.key);

    const readAll = await req('POST', '/api/v1/inbox/read-all', {});
    expect(readAll.status).toBe(200);

    const afterMarkAll = (await req('GET', '/api/v1/inbox/unread-count')).body;
    expect(afterMarkAll.unreadCount).toBe(0);
    expect(afterMarkAll.attentionCount).toBe(before.attentionCount);
    const overviewAfterMark = await getOverview();
    expect(
      overviewAfterMark.sections.needsAttention.items.some((row) => row.issueKey === qIssue.key),
    ).toBe(true);

    const [question] = await testDb
      .select()
      .from(issueQuestions)
      .where(eq(issueQuestions.issueId, qIssue.id));
    const answered = await req(
      'POST',
      `/api/v1/issues/${String(qIssue.id)}/questions/${String(question!.id)}/answer`,
      { answerMd: 'Blue' },
    );
    expect(answered.status).toBe(200);

    const overviewAfterAnswer = await getOverview();
    expect(
      overviewAfterAnswer.sections.needsAttention.items.some((row) => row.issueKey === qIssue.key),
    ).toBe(false);
    expect(sectionOf(overviewAfterAnswer, qIssue.key)?.section).toBe('ready');
  });

  it('bounds each section at 25 with totals and a stable per-section continuation', async () => {
    const project = await seedProject();
    const user = await seedUser();
    const issuesSvc = createIssuesService(testDb);
    const keys: string[] = [];
    for (let i = 0; i < 26; i += 1) {
      const issue = await insertUnqueuedIssue(testDb, { projectId: project.id, title: `Ready ${i}` });
      await approve(issue.id, user.id, researchSnapshot());
      keys.push(issue.key);
    }

    const first = await getOverview();
    expect(first.sections.ready.total).toBe(26);
    expect(first.sections.ready.items).toHaveLength(25);
    expect(first.sections.ready.nextOffset).toBe(25);

    const second = await getOverview('?readyOffset=25');
    expect(second.sections.ready.items).toHaveLength(1);
    expect(second.sections.ready.nextOffset).toBeNull();
    const union = [
      ...first.sections.ready.items.map((r) => r.issueKey),
      ...second.sections.ready.items.map((r) => r.issueKey),
    ];
    expect(new Set(union).size).toBe(26);
    expect([...union].sort()).toEqual([...keys].sort());

    // A limit above the bound clamps to 25 rather than returning more.
    const clamped = await getOverview('?limit=100');
    expect(clamped.limit).toBe(25);
    expect(clamped.sections.ready.items).toHaveLength(25);

    const badOffset = await req('GET', '/api/v1/work/overview?readyOffset=-1');
    expect(badOffset.status).toBe(400);
    const badLimit = await req('GET', '/api/v1/work/overview?limit=abc');
    expect(badLimit.status).toBe(400);
    const unauthenticated = await req('GET', '/api/v1/work/overview', undefined, { auth: false });
    expect(unauthenticated.status).toBe(401);
  });

  it('surfaces a context-budget hold instead of ready, probing without creating a run (review #1)', async () => {
    const project = await seedProject();
    const user = await seedUser();
    const agentRec = await seedAgent(project.id);
    const issuesSvc = createIssuesService(testDb);
    const issue = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Huge decisions' });
    const order = await approve(issue.id, user.id, researchSnapshot());

    // Approved while small, then grown past the 24 KiB mandatory budget
    // by owner decisions recorded against this order (each ≤ the 4 KiB
    // decision cap, together over budget) — acquisition 409s forever.
    const decisionsSvc = createWorkContextService(testDb);
    for (let i = 0; i < 7; i += 1) {
      await decisionsSvc.appendDecision(issue.id, `user:${user.id}`, randomUUID(), {
        bodyMd: 'x'.repeat(4000),
        workOrderId: order.id,
      });
    }

    const overview = await getOverview();
    const found = sectionOf(overview, issue.key);
    expect(found?.section).toBe('needsAttention');
    expect(found?.item.attentionKind).toBe('context_budget_hold');
    expect(found?.item.summary).toContain('consolidate with owner');
    expect(found?.item.blocker).toContain('24576');
    expect(overview.sections.ready.items.some((r) => r.issueKey === issue.key)).toBe(false);
    expect(overview.sections.needsAttention.total).toBe(1);

    // The probe is side-effect free: no run was created for this order.
    const runs = await testDb.select().from(agentRuns).where(eq(agentRuns.orderId, order.id));
    expect(runs).toHaveLength(0);

    const counts = (await req('GET', '/api/v1/inbox/unread-count')).body;
    expect(counts.attentionCount).toBe(1);

    // Fidelity: a real named acquisition really does refuse with the
    // typed budget hold (and rolls its attempt back).
    const acquireErr = await createWorkQueueService(testDb)
      .acquire(agentRec.owner, {
        agentId: agentRec.agent.id,
        issueKey: issue.key,
        requestId: randomUUID(),
      })
      .catch((e) => e);
    expect(String((acquireErr as Error).message)).toContain('CONTEXT_BUDGET_EXCEEDED');
    expect(
      await testDb.select().from(agentRuns).where(eq(agentRuns.orderId, order.id)),
    ).toHaveLength(0);
  });

  it('does not surface an unapproved autonomous issue as missing a factory profile', async () => {
    const project = await seedProject();
    const issuesSvc = createIssuesService(testDb);
    const issue = await issuesSvc.createIssue({
      projectId: project.id,
      title: 'Needs a factory profile',
      startMode: 'autonomous',
    });
    expect(issue.status).toBe('backlog');
    const overview = await getOverview();
    const found = sectionOf(overview, issue.key);
    expect(found?.section).toBe('ready');
  });
});
