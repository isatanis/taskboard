import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';
import { createApp } from '../../src/server/app.js';
import {
  apiTokens,
  issueQuestions,
  issues as issuesTable,
  projectRepositories,
  projects,
  qaRequests,
  repositories,
  users,
  workOrders,
} from '../../src/server/db/schema.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createIssueLinksService } from '../../src/server/services/issueLinks.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { queueIssueForOwner } from '../../src/server/services/autoQueue.js';

const url = process.env.TEST_DATABASE_URL;
const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery staple';

type App = ReturnType<typeof createApp>;
let app: App;
let session: { cookie: string; csrf: string };
let ownerKey: string;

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
  const [user] = await testDb.select().from(users);
  ownerKey = `user:${String(user!.id)}`;
}

async function req(
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<{ status: number; body: any }> {
  const res = await app.request(path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(headers ?? { cookie: session.cookie, 'x-csrf-token': session.csrf }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function seedProject(mode: 'managed' | 'paused' = 'managed', keyPrefix = 'OQ') {
  const [project] = await testDb
    .insert(projects)
    .values({
      name: `Project ${keyPrefix}`,
      slug: `${keyPrefix.toLowerCase()}-${randomUUID().slice(0, 8)}`,
      keyPrefix,
      executionMode: mode,
    })
    .returning();
  const [repo] = await testDb
    .insert(repositories)
    .values({
      name: 'Repo A',
      slug: `repo-${randomUUID().slice(0, 8)}`,
      githubFullName: `owner/repo-${randomUUID().slice(0, 8)}`,
      githubRepoId: Math.floor(Math.random() * 1_000_000_000) + 1,
      defaultBranch: 'main',
    })
    .returning();
  await testDb.insert(projectRepositories).values({
    projectId: project!.id,
    repositoryId: repo!.id,
  });
  return { project: project!, repo: repo! };
}

async function liveOrders(issueId: number) {
  const rows = await testDb.select().from(workOrders).where(eq(workOrders.issueId, issueId));
  return rows.filter((row) => !['accepted', 'superseded', 'cancelled'].includes(row.state));
}

async function view(issueId: number) {
  const res = await req('GET', `/api/v1/work/issues/${String(issueId)}`);
  expect(res.status).toBe(200);
  return res.body;
}

async function queue(issueId: number, requestId = randomUUID()) {
  return req('POST', `/api/v1/work/issues/${String(issueId)}/queue`, { requestId });
}

describe.skipIf(!url)('owner queue for an agent', () => {
  beforeAll(async () => {
    await setupTestDb();
  });
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb });
    await setupSession();
  });

  it('supersedes then queues one new order', async () => {
    const { project } = await seedProject('managed', 'SQ');
    const issue = await createIssuesService(testDb).createIssue({
      projectId: project.id,
      title: 'Send this back',
    });
    const [first] = await liveOrders(issue.id);
    const superseded = await req('POST', `/api/v1/work/orders/${String(first!.id)}/supersede`, {
      requestId: randomUUID(),
    });
    expect(superseded.status).toBe(200);
    expect(await liveOrders(issue.id)).toHaveLength(0);

    const offered = await view(issue.id);
    expect(offered.availableActions).toContain('queue');
    expect(offered.queueBlockedReason).toBeNull();

    const queued = await queue(issue.id);
    expect(queued.status).toBe(201);
    expect(queued.body.state).toBe('queued');
    expect(queued.body.id).not.toBe(first!.id);
    const live = await liveOrders(issue.id);
    expect(live).toHaveLength(1);
    expect(live[0]?.id).toBe(queued.body.id);
  });

  it('cancels, moves to Backlog, then queues', async () => {
    const { project } = await seedProject('managed', 'CQ');
    const issue = await createIssuesService(testDb).createIssue({
      projectId: project.id,
      title: 'Cancelled then restored',
    });
    const [first] = await liveOrders(issue.id);
    const cancelled = await req('POST', `/api/v1/work/orders/${String(first!.id)}/cancel`, {
      requestId: randomUUID(),
    });
    expect(cancelled.status).toBe(200);

    const blocked = await view(issue.id);
    expect(blocked.availableActions).not.toContain('queue');
    expect(blocked.queueBlockedReason).toBe('Move this issue to Backlog first.');
    const refused = await queue(issue.id);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe('Move this issue to Backlog first.');
    expect(await liveOrders(issue.id)).toHaveLength(0);

    const restored = await req('PATCH', `/api/v1/issues/${String(issue.id)}`, { status: 'backlog' });
    expect(restored.status).toBe(200);
    const offered = await view(issue.id);
    expect(offered.availableActions).toContain('queue');

    const queued = await queue(issue.id);
    expect(queued.status).toBe(201);
    expect(await liveOrders(issue.id)).toHaveLength(1);
  });

  it('returns each ineligible reason and creates no order', async () => {
    const { project } = await seedProject('managed', 'IQ');
    const issuesSvc = createIssuesService(testDb);
    const links = createIssueLinksService(testDb);

    const pausedProject = await seedProject('paused', 'PZ');
    const pausedIssue = await insertUnqueuedIssue(testDb, {
      projectId: pausedProject.project.id,
      title: 'Paused leaf',
    });
    const pausedView = await view(pausedIssue.id);
    expect(pausedView.availableActions).not.toContain('queue');
    expect(pausedView.queueBlockedReason).toMatch(/paused/);
    const pausedQueue = await queue(pausedIssue.id);
    expect(pausedQueue.status).toBe(409);
    expect(pausedQueue.body.error).toMatch(/paused/);
    expect(await liveOrders(pausedIssue.id)).toHaveLength(0);

    const predecessor = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Must finish first',
    });
    const dependent = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Waiting on predecessor',
    });
    await links.createLink(predecessor.id, ownerKey, randomUUID(), {
      otherIssueId: dependent.id,
      relation: 'blocks',
    });
    const predView = await view(dependent.id);
    expect(predView.queueBlockedReason).toContain(predecessor.key);
    const predQueue = await queue(dependent.id);
    expect(predQueue.status).toBe(409);
    expect(predQueue.body.error).toContain(predecessor.key);
    expect(await liveOrders(dependent.id)).toHaveLength(0);

    const canonical = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Canonical',
    });
    const duplicate = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Copy',
    });
    await links.createLink(duplicate.id, ownerKey, randomUUID(), {
      otherIssueId: canonical.id,
      relation: 'duplicate_of',
    });
    const dupView = await view(duplicate.id);
    expect(dupView.queueBlockedReason).toContain(canonical.key);
    const dupQueue = await queue(duplicate.id);
    expect(dupQueue.status).toBe(409);
    expect(dupQueue.body.error).toContain(canonical.key);
    expect(await liveOrders(duplicate.id)).toHaveLength(0);

    const questioned = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Has a question',
    });
    await testDb.insert(issueQuestions).values({
      issueId: questioned.id,
      authorKind: 'user',
      questionMd: 'Which approach?',
    });
    const questionView = await view(questioned.id);
    expect(questionView.queueBlockedReason).toMatch(/question/);
    const questionQueue = await queue(questioned.id);
    expect(questionQueue.status).toBe(409);
    expect(questionQueue.body.error).toMatch(/question/);
    expect(await liveOrders(questioned.id)).toHaveLength(0);

    const parent = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Parent container',
    });
    await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Child leaf',
      parentId: parent.id,
    });
    const parentView = await view(parent.id);
    expect(parentView.queueBlockedReason).toMatch(/sub-issues/);
    const parentQueue = await queue(parent.id);
    expect(parentQueue.status).toBe(409);
    expect(parentQueue.body.error).toMatch(/sub-issues/);
    expect(await liveOrders(parent.id)).toHaveLength(0);

    const source = await issuesSvc.createIssue({ projectId: project.id, title: 'QA source' });
    const [sourceOrder] = await liveOrders(source.id);
    const qaIssue = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'QA of source',
    });
    await testDb.insert(qaRequests).values({
      sourceOrderId: sourceOrder!.id,
      sourceIssueId: source.id,
      qaIssueId: qaIssue.id,
    });
    const qaView = await view(qaIssue.id);
    expect(qaView.queueBlockedReason).toMatch(/review and QA/);
    const qaQueue = await queue(qaIssue.id);
    expect(qaQueue.status).toBe(409);
    expect(qaQueue.body.error).toMatch(/review and QA/);
    expect(await liveOrders(qaIssue.id)).toHaveLength(0);

    const wrong = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Already in progress',
    });
    await testDb.update(issuesTable).set({ status: 'in_progress' }).where(eq(issuesTable.id, wrong.id));
    const wrongView = await view(wrong.id);
    expect(wrongView.queueBlockedReason).toMatch(/in progress/);
    expect(wrongView.queueBlockedReason).not.toMatch(/in_progress/);
    const wrongQueue = await queue(wrong.id);
    expect(wrongQueue.status).toBe(409);
    expect(wrongQueue.body.error).toMatch(/in progress/);
    expect(wrongQueue.body.error).not.toMatch(/in_progress/);
    expect(await liveOrders(wrong.id)).toHaveLength(0);
  });

  it('replays the same request id without creating a second order', async () => {
    const { project } = await seedProject('managed', 'RQ');
    const issue = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Replay me',
    });
    const requestId = randomUUID();
    const first = await queue(issue.id, requestId);
    const replay = await queue(issue.id, requestId);
    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(first.body.id);
    expect(await liveOrders(issue.id)).toHaveLength(1);

    const secondClick = await queue(issue.id);
    expect(secondClick.status).toBe(409);
    expect(await liveOrders(issue.id)).toHaveLength(1);
  });

  it('refuses an API token and a token owner key', async () => {
    const { project } = await seedProject('managed', 'TK');
    const issue = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Owner only',
    });
    const token = `tb_${randomUUID()}`;
    const [row] = await testDb
      .insert(apiTokens)
      .values({ name: 'agent', tokenHash: hashToken(token) })
      .returning();
    const bearer = await req(
      'POST',
      `/api/v1/work/issues/${String(issue.id)}/queue`,
      { requestId: randomUUID() },
      { authorization: `Bearer ${token}` },
    );
    expect([401, 403]).toContain(bearer.status);
    await expect(
      queueIssueForOwner(testDb, issue.id, `token:${String(row!.id)}`, randomUUID()),
    ).rejects.toMatchObject({ status: 403 });
    expect(await liveOrders(issue.id)).toHaveLength(0);
  });

  it('shows a derivation error and a context-budget hold', async () => {
    const { project } = await seedProject('managed', 'FL');
    const broken = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Will break',
    });
    await testDb.update(issuesTable).set({ title: '   ' }).where(eq(issuesTable.id, broken.id));
    const failed = await queue(broken.id);
    expect(failed.status).toBeGreaterThanOrEqual(400);
    expect(failed.body.error).toBeTruthy();
    expect(await liveOrders(broken.id)).toHaveLength(0);

    const oversized = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Too large',
      descriptionMd: 'D'.repeat(30_000),
    });
    const held = await queue(oversized.id);
    expect(held.status).toBe(201);
    expect(held.body.state).toBe('held');
    expect(held.body.holdReason).toBe('context_budget_exceeded');
    const heldView = await view(oversized.id);
    expect(heldView.currentOrder.state).toBe('held');
    expect(heldView.currentOrder.holdReason).toBe('context_budget_exceeded');
    expect(heldView.availableActions).not.toContain('queue');
  });
});
