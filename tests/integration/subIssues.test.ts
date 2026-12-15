import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { eq, asc } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import { apiTokens, issues, activities, issuePullRequests, projects, pullRequests } from '../../src/server/db/schema.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { createPullRequestsService } from '../../src/server/services/pullRequests.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { ApiError } from '../../src/server/lib/errors.js';

const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery staple';
const RAW_TOKEN = 'tb_sub-issues-test-token';

type App = ReturnType<typeof createApp>;
let app: App;

function setCookies(res: Response): string[] {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  const combined = res.headers.get('set-cookie');
  return combined ? [combined] : [];
}

function cookieMap(res: Response): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of setCookies(res)) {
    const [pair] = line.split(';');
    const eqIdx = pair.indexOf('=');
    if (eqIdx > 0) map.set(pair.slice(0, eqIdx).trim(), pair.slice(eqIdx + 1).trim());
  }
  return map;
}

function cookieHeader(map: Map<string, string>): string {
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

interface Session {
  cookie: string;
  csrfToken: string;
}

async function setupSession(): Promise<Session> {
  const res = await app.request('/api/v1/auth/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  expect(res.status).toBe(201);
  const cookies = cookieMap(res);
  return { cookie: cookieHeader(cookies), csrfToken: cookies.get('tb_csrf')! };
}

function authHeaders(session: Session): Record<string, string> {
  return {
    'content-type': 'application/json',
    cookie: session.cookie,
    'x-csrf-token': session.csrfToken,
  };
}

async function createProjectOk(session: Session, body: Record<string, unknown> = {}) {
  const res = await app.request('/api/v1/projects', {
    method: 'POST',
    headers: authHeaders(session),
    body: JSON.stringify({ name: 'Infra', slug: 'infra', keyPrefix: 'IS', ...body }),
  });
  expect(res.status).toBe(201);
  return res.json();
}

async function createRepoOk(session: Session, body: Record<string, unknown> = {}) {
  const res = await app.request('/api/v1/repositories', {
    method: 'POST',
    headers: authHeaders(session),
    body: JSON.stringify({ name: 'API', slug: 'api', ...body }),
  });
  expect(res.status).toBe(201);
  return res.json();
}

async function createIssueOk(session: Session, body: Record<string, unknown>) {
  const res = await app.request('/api/v1/issues', {
    method: 'POST',
    headers: authHeaders(session),
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(201);
  return res.json();
}

async function patchIssue(session: Session, id: number, body: unknown): Promise<Response> {
  return app.request(`/api/v1/issues/${id}`, {
    method: 'PATCH',
    headers: authHeaders(session),
    body: JSON.stringify(body),
  });
}

async function getDetail(session: Session, key: string) {
  const res = await app.request(`/api/v1/issues/key/${key}`, {
    headers: { cookie: session.cookie },
  });
  expect(res.status).toBe(200);
  return res.json();
}

async function rollupActivities(issueId: number) {
  const rows = await testDb
    .select()
    .from(activities)
    .where(eq(activities.issueId, issueId))
    .orderBy(asc(activities.id));
  return rows.filter(
    (a) => a.kind === 'status_changed' && (a.payload as { reason?: string }).reason === 'sub_issues_completed',
  );
}

// --- minimal MCP JSON-RPC helpers (mirrors mcp.test.ts) ---
let nextId = 1;
async function callTool(name: string, args: Record<string, unknown>) {
  const id = nextId++;
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${RAW_TOKEN}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await res.text();
  const contentType = res.headers.get('content-type') ?? '';
  type Rpc = { result?: Record<string, any> };
  let body: Rpc;
  if (contentType.includes('application/json')) {
    body = JSON.parse(text) as Rpc;
  } else {
    const messages: Rpc[] = [];
    for (const line of text.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice('data:'.length).trim();
      if (!payload || payload === '[DONE]') continue;
      messages.push(JSON.parse(payload) as Rpc);
    }
    body = messages.find((m) => (m as { id?: number }).id === id) ?? messages[messages.length - 1];
  }
  const result = body.result ?? {};
  const content = (result.content ?? []) as Array<{ text?: string }>;
  return {
    res,
    isError: result.isError === true,
    structured: (result.structuredContent ?? {}) as Record<string, any>,
    text: content[0]?.text ?? '',
  };
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('sub-issues (TB-3)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb });
  });

  it('REST create with parentId inherits project/priority/labels/repositories; progress + parentKey exposed', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const repo = await createRepoOk(session);
    const parent = await createIssueOk(session, {
      projectId: project.id,
      title: 'Parent',
      priority: 'high',
      labels: ['backend'],
      repositoryIds: [repo.id],
    });
    expect(parent.parentId).toBeNull();
    expect(parent.parentKey).toBeNull();
    expect(parent.subIssueCounts).toEqual({ total: 0, done: 0, cancelled: 0 });
    expect(parent.subIssues).toEqual([]);

    const sub = await createIssueOk(session, {
      projectId: project.id,
      parentId: parent.id,
      title: 'Child',
    });
    expect(sub.key).toBe('IS-2');
    expect(sub.projectId).toBe(project.id);
    expect(sub.parentId).toBe(parent.id);
    expect(sub.parentKey).toBe('IS-1');
    expect(sub.priority).toBe('high');
    expect(sub.labels).toEqual(['backend']);
    expect(sub.repositories.map((r: { id: number }) => r.id)).toEqual([repo.id]);
    expect(sub.subIssues).toEqual([]);

    const detail = await getDetail(session, 'IS-1');
    expect(detail.subIssueCounts).toEqual({ total: 1, done: 0, cancelled: 0 });
    expect(detail.subIssues.map((s: { key: string }) => s.key)).toEqual(['IS-2']);
    expect(detail.subIssues[0].parentKey).toBe('IS-1');
  });

  it('child omitted inherits parent repos (not project defaults); repo-less parent child gets none; explicit [] clears', async () => {
    const session = await setupSession();
    const apiRepo = await createRepoOk(session);
    const webRepo = await createRepoOk(session, { name: 'Web', slug: 'web' });
    const project = await createProjectOk(session, {
      defaultRepositoryIds: [apiRepo.id, webRepo.id],
    });

    // Parent linked only to web (explicit wins over project defaults).
    const parent = await createIssueOk(session, {
      projectId: project.id,
      title: 'Parent',
      repositoryIds: [webRepo.id],
    });
    expect(parent.repositories.map((r: { id: number }) => r.id)).toEqual([webRepo.id]);

    const child = await createIssueOk(session, {
      projectId: project.id,
      parentId: parent.id,
      title: 'Child',
    });
    expect(child.key).toBe('IS-2');
    expect(child.status).toBe('backlog');
    expect(child.repositories.map((r: { id: number }) => r.id)).toEqual([webRepo.id]);

    // Deliberate clear from the child form sends [] and must win over the parent.
    const clearedChild = await createIssueOk(session, {
      projectId: project.id,
      parentId: parent.id,
      title: 'Cleared child',
      repositoryIds: [],
    });
    expect(clearedChild.repositories).toEqual([]);

    // Child of a repo-less parent gets none, even though the project has defaults.
    const repoLessParent = await createIssueOk(session, {
      projectId: project.id,
      title: 'Repo-less parent',
      repositoryIds: [],
    });
    expect(repoLessParent.repositories).toEqual([]);
    const orphanChild = await createIssueOk(session, {
      projectId: project.id,
      parentId: repoLessParent.id,
      title: 'Orphan child',
    });
    expect(orphanChild.repositories).toEqual([]);
  });

  it('regression: nesting a sub under a sub is rejected with ApiError 400 (create + attach + service)', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const parent = await createIssueOk(session, { projectId: project.id, title: 'Parent' });
    const sub = await createIssueOk(session, {
      projectId: project.id,
      parentId: parent.id,
      title: 'Sub',
    });
    const other = await createIssueOk(session, { projectId: project.id, title: 'Other top-level' });

    // Create under a sub via REST.
    const createRes = await app.request('/api/v1/issues', {
      method: 'POST',
      headers: authHeaders(session),
      body: JSON.stringify({ projectId: project.id, parentId: sub.id, title: 'Nested' }),
    });
    expect(createRes.status).toBe(400);
    expect((await createRes.json()).error).toContain('cannot have sub-issues');

    // Attach a sub under another sub via PATCH.
    const attachRes = await patchIssue(session, other.id, { parentId: sub.id });
    expect(attachRes.status).toBe(400);
    expect((await attachRes.json()).error).toContain('cannot have sub-issues');

    // Attach an issue that already has subs as a sub (would nest two levels).
    const parentAsSub = await patchIssue(session, parent.id, { parentId: other.id });
    expect(parentAsSub.status).toBe(400);
    expect((await parentAsSub.json()).error).toContain('cannot become a sub-issue');

    // Self-parenting.
    const selfRes = await patchIssue(session, other.id, { parentId: other.id });
    expect(selfRes.status).toBe(400);

    // No issue numbers were burned by the rejected creates.
    const next = await createIssueOk(session, { projectId: project.id, title: 'Next' });
    expect(next.key).toBe('IS-4');

    // Service layer surfaces the same ApiError 400 directly.
    const service = createIssuesService(testDb);
    await expect(
      service.createIssue({ projectId: project.id, title: 'Nested', parentId: sub.id }),
    ).rejects.toBeInstanceOf(ApiError);
    await expect(
      service.createIssue({ projectId: project.id, title: 'Nested', parentId: sub.id }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(service.updateIssue(other.id, { parentId: sub.id })).rejects.toMatchObject({
      status: 400,
    });
  });

  it('attach/detach existing issue via parentId PATCH; cross-project attach rejected', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const otherProject = await createProjectOk(session, {
      name: 'Product',
      slug: 'product',
      keyPrefix: 'PR',
    });
    const parent = await createIssueOk(session, { projectId: project.id, title: 'Parent' });
    const existing = await createIssueOk(session, {
      projectId: project.id,
      title: 'Existing',
    });
    const foreign = await createIssueOk(session, {
      projectId: otherProject.id,
      title: 'Foreign',
    });

    const attached = await patchIssue(session, existing.id, { parentId: parent.id });
    expect(attached.status).toBe(200);
    const attachedBody = await attached.json();
    expect(attachedBody.parentId).toBe(parent.id);
    expect(attachedBody.parentKey).toBe('IS-1');
    expect((await getDetail(session, 'IS-1')).subIssues.map((s: { key: string }) => s.key)).toEqual([
      'IS-2',
    ]);

    const cross = await patchIssue(session, existing.id, { parentId: foreign.id });
    expect(cross.status).toBe(400);

    const detached = await patchIssue(session, existing.id, { parentId: null });
    expect(detached.status).toBe(200);
    const detachedBody = await detached.json();
    expect(detachedBody.parentId).toBeNull();
    expect(detachedBody.parentKey).toBeNull();
    expect((await getDetail(session, 'IS-1')).subIssueCounts).toEqual({
      total: 0,
      done: 0,
      cancelled: 0,
    });

    const missingParent = await patchIssue(session, existing.id, { parentId: 999999 });
    expect(missingParent.status).toBe(404);
  });

  it('rollup: parent moves to done with one system activity when all subs terminal; idempotent', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const service = createIssuesService(testDb);
    const parent = await createIssueOk(session, { projectId: project.id, title: 'Parent' });
    const subA = await createIssueOk(session, {
      projectId: project.id,
      parentId: parent.id,
      title: 'A',
    });
    const subB = await createIssueOk(session, {
      projectId: project.id,
      parentId: parent.id,
      title: 'B',
    });

    await service.updateIssue(subA.id, { status: 'done' });
    expect((await getDetail(session, 'IS-1')).status).toBe('backlog');
    expect((await getDetail(session, 'IS-1')).subIssueCounts).toEqual({
      total: 2,
      done: 1,
      cancelled: 0,
    });

    await service.updateIssue(subB.id, { status: 'cancelled' });
    const parentAfter = await getDetail(session, 'IS-1');
    expect(parentAfter.status).toBe('done');
    expect(parentAfter.subIssueCounts).toEqual({ total: 2, done: 1, cancelled: 1 });
    const rollups = await rollupActivities(parent.id);
    expect(rollups).toHaveLength(1);
    expect(rollups[0].payload).toMatchObject({
      from: 'backlog',
      to: 'done',
      reason: 'sub_issues_completed',
      system: true,
    });

    // Idempotent: repeated terminal transitions must not re-fire rollup.
    await service.updateIssue(subB.id, { status: 'cancelled' });
    await service.updateIssue(subA.id, { status: 'todo' });
    await service.updateIssue(subA.id, { status: 'done' });
    expect(await rollupActivities(parent.id)).toHaveLength(1);
    expect((await getDetail(session, 'IS-1')).status).toBe('done');
  });

  it('managed parent: no automatic rollup; explicit acknowledgment completes it (4C)', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    await testDb.update(projects).set({ executionMode: 'managed' }).where(eq(projects.id, project.id));
    const parent = await createIssueOk(session, { projectId: project.id, title: 'Managed parent' });
    const subA = await createIssueOk(session, { projectId: project.id, parentId: parent.id, title: 'A' });
    const subB = await createIssueOk(session, { projectId: project.id, parentId: parent.id, title: 'B' });
    await testDb.update(issues).set({ status: 'done' }).where(eq(issues.id, subA.id));

    const svc = createWorkOrdersService(testDb);
    const { randomUUID } = await import('node:crypto');
    // subB still open: acknowledgment refuses and nothing moves.
    const early = await svc
      .acknowledgeChildren(parent.id, 'user:1', randomUUID(), {
        childIds: [subA.id, subB.id],
        cancelledChildIds: [],
      })
      .catch((e) => e);
    expect(early).toBeInstanceOf(ApiError);
    expect((early as ApiError).status).toBe(409);

    await testDb.update(issues).set({ status: 'cancelled' }).where(eq(issues.id, subB.id));
    // No automatic managed rollup even with every child terminal.
    expect((await getDetail(session, parent.key)).status).toBe('backlog');
    expect(await rollupActivities(parent.id)).toHaveLength(0);

    const ack = await svc.acknowledgeChildren(parent.id, 'user:1', randomUUID(), {
      childIds: [subB.id, subA.id],
      cancelledChildIds: [subB.id],
    });
    expect(ack).toMatchObject({ issueStatus: 'done', total: 2, done: 1, cancelled: 1 });
    expect((await getDetail(session, parent.key)).status).toBe('done');
  });

  it('manual parent done does NOT close open subs', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const service = createIssuesService(testDb);
    const parent = await createIssueOk(session, { projectId: project.id, title: 'Parent' });
    const sub = await createIssueOk(session, {
      projectId: project.id,
      parentId: parent.id,
      title: 'Still open',
    });

    await service.updateIssue(parent.id, { status: 'done' });
    expect((await getDetail(session, parent.key)).status).toBe('done');
    const subAfter = await getDetail(session, sub.key);
    expect(subAfter.status).toBe('backlog');
    expect(await rollupActivities(parent.id)).toHaveLength(0);
  });

  it('get_issue_context: sub sees parent + siblings; parent sees subs + progress', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const service = createIssuesService(testDb);
    const parent = await createIssueOk(session, { projectId: project.id, title: 'Parent' });
    const subA = await createIssueOk(session, {
      projectId: project.id,
      parentId: parent.id,
      title: 'A',
    });
    const subB = await createIssueOk(session, {
      projectId: project.id,
      parentId: parent.id,
      title: 'B',
    });
    await service.updateIssue(subA.id, { status: 'done' });

    const subCtx = await service.getIssueContext(subB.key);
    expect(subCtx.parent).toEqual({ key: 'IS-1', title: 'Parent', status: 'backlog' });
    expect(subCtx.siblings).toEqual([{ key: 'IS-2', title: 'A', status: 'done' }]);
    expect(subCtx.subIssues).toEqual([]);
    expect(subCtx.subIssueCounts).toEqual({ total: 0, done: 0, cancelled: 0 });

    const parentCtx = await service.getIssueContext(parent.key);
    expect(parentCtx.parent).toBeNull();
    expect(parentCtx.siblings).toEqual([]);
    expect(parentCtx.subIssues).toEqual([
      { key: 'IS-2', title: 'A', status: 'done' },
      { key: 'IS-3', title: 'B', status: 'backlog' },
    ]);
    expect(parentCtx.subIssueCounts).toEqual({ total: 2, done: 1, cancelled: 0 });
  });

  it('cascade: DELETE parent deletes its subs (HTTP + DB)', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const parent = await createIssueOk(session, { projectId: project.id, title: 'Parent' });
    await createIssueOk(session, { projectId: project.id, parentId: parent.id, title: 'Sub 1' });
    await createIssueOk(session, { projectId: project.id, parentId: parent.id, title: 'Sub 2' });
    const survivor = await createIssueOk(session, { projectId: project.id, title: 'Survivor' });

    const res = await app.request(`/api/v1/issues/${parent.id}`, {
      method: 'DELETE',
      headers: authHeaders(session),
    });
    expect(res.status).toBe(204);

    const remaining = await testDb.select().from(issues);
    expect(remaining.map((i) => i.key)).toEqual([survivor.key]);
    const goneRes = await app.request('/api/v1/issues/key/IS-2', {
      headers: { cookie: session.cookie },
    });
    expect(goneRes.status).toBe(404);

    const missing = await app.request('/api/v1/issues/999999', {
      method: 'DELETE',
      headers: authHeaders(session),
    });
    expect(missing.status).toBe(404);
  });

  it('webhook path: applyPullRequestMerged on the last open sub rolls the parent up', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session, { onPrMerged: 'done' });
    const repo = await createRepoOk(session);
    const parent = await createIssueOk(session, { projectId: project.id, title: 'Parent' });
    const sub = await createIssueOk(session, {
      projectId: project.id,
      parentId: parent.id,
      title: 'Sub with PR',
    });
    const [pr] = await testDb
      .insert(pullRequests)
      .values({
        repositoryId: repo.id,
        number: 9,
        title: 'Work',
        url: 'https://github.com/acme/api/pull/9',
        state: 'merged',
        branch: 'IS-2-work',
      })
      .returning();
    await testDb.insert(issuePullRequests).values({ issueId: sub.id, pullRequestId: pr.id });

    await createPullRequestsService(testDb).applyPullRequestMerged(pr.id);
    expect((await getDetail(session, sub.key)).status).toBe('done');
    expect((await getDetail(session, parent.key)).status).toBe('done');
    expect(await rollupActivities(parent.id)).toHaveLength(1);
  });

  it('MCP: create_issue with parent_key (no project_key), update attach/detach, context, nesting isError', async () => {
    await setupSession();
    await testDb.insert(apiTokens).values({ name: 't', tokenHash: hashToken(RAW_TOKEN) });
    const created = await callTool('create_project', {
      name: 'Infra',
      slug: 'infra',
      key_prefix: 'IS',
    });
    expect(created.isError).toBe(false);

    const parent = await callTool('create_issue', { project_key: 'IS', title: 'Parent' });
    expect(parent.isError).toBe(false);
    expect(parent.structured.key).toBe('IS-1');

    const sub = await callTool('create_issue', { parent_key: 'IS-1', title: 'MCP sub' });
    expect(sub.isError).toBe(false);
    expect(sub.structured).toMatchObject({
      key: 'IS-2',
      projectId: parent.structured.projectId,
      parentId: parent.structured.id,
      parentKey: 'IS-1',
    });

    const nested = await callTool('create_issue', { parent_key: 'IS-2', title: 'Too deep' });
    expect(nested.isError).toBe(true);
    expect(nested.text).toContain('cannot have sub-issues');

    const standalone = await callTool('create_issue', { project_key: 'IS', title: 'Standalone' });
    expect(standalone.structured.parentId).toBeNull();

    // Claim works unchanged on a sub.
    const claimed = await callTool('claim_issue', { issue_key: 'IS-2' });
    expect(claimed.isError).toBe(false);
    expect(claimed.structured).toMatchObject({ status: 'in_progress' });

    // Attach via update_issue parent_key, then detach with null.
    const attached = await callTool('update_issue', {
      issue_key: 'IS-3',
      parent_key: 'IS-1',
    });
    expect(attached.isError).toBe(false);
    expect(attached.structured).toMatchObject({ parentKey: 'IS-1' });

    const subCtx = await callTool('get_issue_context', { issue_key: 'IS-3' });
    expect(subCtx.isError).toBe(false);
    expect(subCtx.structured.parent).toMatchObject({ key: 'IS-1' });
    // The server-rendered prompt carries the same family facts.
    expect(subCtx.structured.prompt as string).toContain('Parent issue: IS-1');
    expect(subCtx.structured.prompt as string).toContain('Sibling sub-issues:');
    expect(
      (subCtx.structured.siblings as Array<{ key: string }>).map((s) => s.key),
    ).toEqual(['IS-2']);

    const detached = await callTool('update_issue', { issue_key: 'IS-3', parent_key: null });
    expect(detached.isError).toBe(false);
    expect(detached.structured.parentId).toBeNull();

    const parentCtx = await callTool('get_issue_context', { issue_key: 'IS-1' });
    expect(parentCtx.structured.subIssues).toMatchObject([{ key: 'IS-2' }]);
    expect(parentCtx.structured.subIssueCounts).toEqual({ total: 1, done: 0, cancelled: 0 });
  });

  it('lifecycle: final-child rollup to done clears the claimed parent lease', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const service = createIssuesService(testDb);
    const parent = await createIssueOk(session, { projectId: project.id, title: 'Claimed parent' });
    const claimed = await service.claimIssue(parent.key);
    expect(claimed.claimedAt).not.toBeNull();
    const subA = await createIssueOk(session, {
      projectId: project.id,
      parentId: parent.id,
      title: 'A',
    });
    const subB = await createIssueOk(session, {
      projectId: project.id,
      parentId: parent.id,
      title: 'B',
    });

    await service.updateIssue(subA.id, { status: 'done' });
    await service.updateIssue(subB.id, { status: 'done' });

    const parentAfter = await getDetail(session, parent.key);
    expect(parentAfter).toMatchObject({
      status: 'done',
      claimedAt: null,
      heartbeatAt: null,
    });
    expect(await rollupActivities(parent.id)).toHaveLength(1);
  });

  it('lifecycle: concurrent last-child completions roll up exactly once', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const service = createIssuesService(testDb);
    const parent = await createIssueOk(session, { projectId: project.id, title: 'Race parent' });
    const subA = await createIssueOk(session, {
      projectId: project.id,
      parentId: parent.id,
      title: 'A',
    });
    const subB = await createIssueOk(session, {
      projectId: project.id,
      parentId: parent.id,
      title: 'B',
    });

    const settled = await Promise.allSettled([
      service.updateIssue(subA.id, { status: 'done' }),
      service.updateIssue(subB.id, { status: 'done' }),
    ]);
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    expect((await getDetail(session, parent.key)).status).toBe('done');
    expect(await rollupActivities(parent.id)).toHaveLength(1);
  });
});
