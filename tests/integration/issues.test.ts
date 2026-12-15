import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { eq, asc, sql } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import {
  activities,
  comments,
  issues,
  issuePullRequests,
  issueQuestions,
  issueRepositories,
  projects,
  pullRequests,
} from '../../src/server/db/schema.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { buildInstructionBlock } from '../../src/server/lib/instructions.js';
import { ApiError } from '../../src/server/lib/errors.js';

const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery staple';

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

async function postIssue(session: Session, body: unknown): Promise<Response> {
  return app.request('/api/v1/issues', {
    method: 'POST',
    headers: authHeaders(session),
    body: JSON.stringify(body),
  });
}

async function createIssueOk(session: Session, body: Record<string, unknown>) {
  const res = await postIssue(session, body);
  expect(res.status).toBe(201);
  return res.json();
}

async function getIssueByKey(session: Session, key: string): Promise<Response> {
  return app.request(`/api/v1/issues/key/${key}`, { headers: { cookie: session.cookie } });
}

async function listIssues(session: Session, query = ''): Promise<Response> {
  return app.request(`/api/v1/issues${query}`, { headers: { cookie: session.cookie } });
}

async function patchIssue(session: Session, id: number, body: unknown): Promise<Response> {
  return app.request(`/api/v1/issues/${id}`, {
    method: 'PATCH',
    headers: authHeaders(session),
    body: JSON.stringify(body),
  });
}

async function putRepositories(
  session: Session,
  id: number,
  body: unknown,
): Promise<Response> {
  return app.request(`/api/v1/issues/${id}/repositories`, {
    method: 'PUT',
    headers: authHeaders(session),
    body: JSON.stringify(body),
  });
}

async function postComment(session: Session, id: number, body: unknown): Promise<Response> {
  return app.request(`/api/v1/issues/${id}/comments`, {
    method: 'POST',
    headers: authHeaders(session),
    body: JSON.stringify(body),
  });
}

async function activityRows(issueId: number) {
  return testDb
    .select()
    .from(activities)
    .where(eq(activities.issueId, issueId))
    .orderBy(asc(activities.id));
}

function keysOf(list: unknown[]): string[] {
  return list.map((i) => (i as { key: string }).key);
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('issues routes + service', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb });
  });

  it('create two issues in one project → keys IS-1, IS-2 with defaults and a created activity', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);

    const first = await createIssueOk(session, {
      projectId: project.id,
      title: 'First widget',
      descriptionMd: 'Details one',
    });
    expect(first.id).toEqual(expect.any(Number));
    expect(first.key).toBe('IS-1');
    expect(first.title).toBe('First widget');
    expect(first.projectId).toBe(project.id);
    expect(first.status).toBe('backlog');
    expect(first.priority).toBe('none');
    expect(first.assigneeKind).toBe('unassigned');
    expect(first.acceptanceCriteriaMd).toBeNull();
    expect(first.labels).toEqual([]);
    expect(first.repositories).toEqual([]);
    expect(first.pullRequests).toEqual([]);
    expect(first.createdAt).toEqual(expect.any(String));
    expect(first.updatedAt).toEqual(expect.any(String));
    expect(first.timeline).toHaveLength(1);
    expect(first.timeline[0].kind).toBe('activity');
    expect(first.timeline[0].activity.kind).toBe('created');

    const second = await createIssueOk(session, {
      projectId: project.id,
      title: 'Second widget',
      priority: 'high',
      labels: ['backend'],
      assigneeKind: 'user',
      acceptanceCriteriaMd: 'It works',
    });
    expect(second.key).toBe('IS-2');
    expect(second.priority).toBe('high');
    expect(second.labels).toEqual(['backend']);
    expect(second.assigneeKind).toBe('user');
    expect(second.acceptanceCriteriaMd).toBe('It works');

    const [projectRow] = await testDb
      .select()
      .from(projects)
      .where(eq(projects.id, project.id));
    expect(projectRow.issueCounter).toBe(2);
  });

  it('create with repositoryIds links both repos and writes one repo_linked activity', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const repoA = await createRepoOk(session);
    const repoB = await createRepoOk(session, {
      name: 'Web',
      slug: 'web',
      folderHint: 'apps/web',
      githubFullName: 'acme/web',
    });

    const created = await createIssueOk(session, {
      projectId: project.id,
      title: 'Linked issue',
      repositoryIds: [repoB.id, repoA.id],
    });
    expect(created.repositories.map((r: { id: number }) => r.id)).toEqual([repoA.id, repoB.id]);
    expect(created.repositories[1].folderHint).toBe('apps/web');

    const links = await testDb
      .select()
      .from(issueRepositories)
      .where(eq(issueRepositories.issueId, created.id))
      .orderBy(asc(issueRepositories.repositoryId));
    expect(links.map((l) => l.repositoryId)).toEqual([repoA.id, repoB.id]);

    const acts = await activityRows(created.id);
    expect(acts.map((a) => a.kind)).toEqual(['created', 'repo_linked']);
    expect(acts[1].payload).toEqual({ repositoryIds: [repoB.id, repoA.id] });

    const detailRes = await getIssueByKey(session, 'IS-1');
    expect(detailRes.status).toBe(200);
    const detail = await detailRes.json();
    expect(detail.repositories.map((r: { id: number }) => r.id)).toEqual([repoA.id, repoB.id]);
  });

  it('unknown project → 404; unknown repository ids → 422, nothing stored, counter not burned', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const repoA = await createRepoOk(session);

    const badProject = await postIssue(session, { projectId: 999999, title: 'Nope' });
    expect(badProject.status).toBe(404);

    const badRepo = await postIssue(session, {
      projectId: project.id,
      title: 'Nope',
      repositoryIds: [repoA.id, 999999],
    });
    expect(badRepo.status).toBe(422);
    expect((await badRepo.json()).error).toContain('999999');

    expect(await testDb.select().from(issues)).toHaveLength(0);
    expect(await testDb.select().from(activities)).toHaveLength(0);

    const ok = await createIssueOk(session, { projectId: project.id, title: 'Real' });
    expect(ok.key).toBe('IS-1');
  });

  it('root creation inherits project default repositories only when repositoryIds is omitted (explicit [] wins, duplicates dedupe, unknown 422 keeps counter)', async () => {
    const session = await setupSession();
    const repoA = await createRepoOk(session);
    const repoB = await createRepoOk(session, { name: 'Web', slug: 'web' });
    const project = await createProjectOk(session, {
      defaultRepositoryIds: [repoB.id, repoA.id],
    });
    expect(project.defaultRepositoryIds).toEqual([repoA.id, repoB.id]);

    // Omitted -> both project defaults, in repository id order, one repo_linked activity.
    const omitted = await createIssueOk(session, {
      projectId: project.id,
      title: 'Omitted repos',
    });
    expect(omitted.key).toBe('IS-1');
    expect(omitted.status).toBe('backlog');
    expect(omitted.repositories.map((r: { id: number }) => r.id)).toEqual([repoA.id, repoB.id]);
    const omittedActs = await activityRows(omitted.id);
    expect(omittedActs.map((a) => a.kind)).toEqual(['created', 'repo_linked']);
    expect(omittedActs[1].payload).toEqual({ repositoryIds: [repoA.id, repoB.id] });

    // Explicit [] -> none (deliberate clear wins over defaults).
    const none = await createIssueOk(session, {
      projectId: project.id,
      title: 'Explicit none',
      repositoryIds: [],
    });
    expect(none.key).toBe('IS-2');
    expect(none.repositories).toEqual([]);
    expect((await activityRows(none.id)).map((a) => a.kind)).toEqual(['created']);

    // Explicit duplicates -> linked once.
    const deduped = await createIssueOk(session, {
      projectId: project.id,
      title: 'Deduped',
      repositoryIds: [repoA.id, repoA.id],
    });
    expect(deduped.key).toBe('IS-3');
    expect(deduped.repositories.map((r: { id: number }) => r.id)).toEqual([repoA.id]);
    const dedupedActs = await activityRows(deduped.id);
    expect(dedupedActs.map((a) => a.kind)).toEqual(['created', 'repo_linked']);
    expect(dedupedActs[1].payload).toEqual({ repositoryIds: [repoA.id] });

    // Unknown id -> 422 and the project counter is not burned.
    const bad = await postIssue(session, {
      projectId: project.id,
      title: 'Bad repo',
      repositoryIds: [999999],
    });
    expect(bad.status).toBe(422);
    const afterBad = await createIssueOk(session, {
      projectId: project.id,
      title: 'After bad',
    });
    expect(afterBad.key).toBe('IS-4');
    expect(afterBad.repositories.map((r: { id: number }) => r.id)).toEqual([repoA.id, repoB.id]);

    // Later project-default edits must not mutate already-created issues,
    // but do apply to new omitted creates.
    const patchRes = await app.request(`/api/v1/projects/${project.id}`, {
      method: 'PATCH',
      headers: authHeaders(session),
      body: JSON.stringify({ defaultRepositoryIds: [] }),
    });
    expect(patchRes.status).toBe(200);
    const reread = await (await getIssueByKey(session, 'IS-1')).json();
    expect(reread.repositories.map((r: { id: number }) => r.id)).toEqual([repoA.id, repoB.id]);
    const afterEdit = await createIssueOk(session, {
      projectId: project.id,
      title: 'After defaults cleared',
    });
    expect(afterEdit.key).toBe('IS-5');
    expect(afterEdit.repositories).toEqual([]);
  });

  it('list filters by project/status/repository/assignee/search return only the matching subset', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const other = await createProjectOk(session, {
      name: 'Product',
      slug: 'product',
      keyPrefix: 'PR',
    });
    const repoA = await createRepoOk(session);
    const repoB = await createRepoOk(session, { name: 'Web', slug: 'web' });

    const alpha = await createIssueOk(session, {
      projectId: project.id,
      title: 'Fix the Widget parser',
      descriptionMd: 'Alpha details',
      repositoryIds: [repoA.id],
    });
    const beta = await createIssueOk(session, {
      projectId: project.id,
      title: 'Beta thing',
      descriptionMd: 'Contains the secret GADGET word',
      assigneeKind: 'agent',
      repositoryIds: [repoB.id],
    });
    const gamma = await createIssueOk(session, {
      projectId: project.id,
      title: 'Gamma thing',
      descriptionMd: 'Plain',
    });
    await createIssueOk(session, { projectId: other.id, title: 'Other project widget' });

    const moved = await patchIssue(session, beta.id, { status: 'todo' });
    expect(moved.status).toBe(200);

    const all = await (await listIssues(session)).json();
    expect(keysOf(all)).toEqual(['IS-1', 'IS-2', 'IS-3', 'PR-1']);
    expect(all[0].timeline).toBeUndefined();
    expect(all[0].repositories.map((r: { id: number }) => r.id)).toEqual([repoA.id]);

    const byProject = await (await listIssues(session, `?projectId=${other.id}`)).json();
    expect(keysOf(byProject)).toEqual(['PR-1']);

    const byStatus = await (await listIssues(session, '?status=todo')).json();
    expect(keysOf(byStatus)).toEqual(['IS-2']);

    const byRepo = await (await listIssues(session, `?repositoryId=${repoB.id}`)).json();
    expect(keysOf(byRepo)).toEqual(['IS-2']);

    const byAssignee = await (await listIssues(session, '?assigneeKind=agent')).json();
    expect(keysOf(byAssignee)).toEqual(['IS-2']);

    const byTitle = await (await listIssues(session, '?search=widget')).json();
    expect(keysOf(byTitle)).toEqual(['IS-1', 'PR-1']);

    const byDescription = await (await listIssues(session, '?search=gadget')).json();
    expect(keysOf(byDescription)).toEqual(['IS-2']);

    const byKey = await (await listIssues(session, '?search=is-3')).json();
    expect(keysOf(byKey)).toEqual(['IS-3']);

    const combined = await (
      await listIssues(session, `?projectId=${project.id}&status=backlog&search=thing`)
    ).json();
    expect(keysOf(combined)).toEqual(['IS-3']);
    expect(alpha.key).toBe('IS-1');
    expect(gamma.key).toBe('IS-3');
  });

  it('list search matches partial issue keys case-insensitively', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    for (let n = 1; n <= 11; n += 1) {
      await createIssueOk(session, { projectId: project.id, title: `Filler task ${n}` });
    }

    const prefix = await (await listIssues(session, '?search=IS-1')).json();
    expect(keysOf(prefix)).toEqual(['IS-1', 'IS-10', 'IS-11']);

    const lower = await (await listIssues(session, '?search=is-1')).json();
    expect(keysOf(lower)).toEqual(['IS-1', 'IS-10', 'IS-11']);

    const substring = await (await listIssues(session, '?search=S-1')).json();
    expect(keysOf(substring)).toEqual(['IS-1', 'IS-10', 'IS-11']);

    const all = await (await listIssues(session, '?search=IS-')).json();
    expect(keysOf(all)).toEqual(Array.from({ length: 11 }, (_, i) => `IS-${i + 1}`));
  });

  it('invalid list filter values return 400; unauthenticated list returns 401', async () => {
    const session = await setupSession();
    await createProjectOk(session);

    for (const q of ['?status=nope', '?assigneeKind=nobody', '?projectId=abc', '?repositoryId=-1']) {
      const res = await listIssues(session, q);
      expect(res.status).toBe(400);
    }

    const anon = await app.request('/api/v1/issues');
    expect(anon.status).toBe(401);
  });

  it('getIssueByKey returns detail with comments+activities merged ascending; key lookup is case-insensitive', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const created = await createIssueOk(session, {
      projectId: project.id,
      title: 'Timeline issue',
    });

    const commentRes = await postComment(session, created.id, { bodyMd: 'First note' });
    expect(commentRes.status).toBe(201);
    const patchRes = await patchIssue(session, created.id, { status: 'in_progress' });
    expect(patchRes.status).toBe(200);

    const res = await getIssueByKey(session, 'is-1');
    expect(res.status).toBe(200);
    const detail = await res.json();
    expect(detail.key).toBe('IS-1');
    const shape = detail.timeline.map(
      (t: {
        kind: string;
        comment?: { bodyMd: string };
        activity?: { kind: string };
      }) => (t.kind === 'comment' ? `comment:${t.comment!.bodyMd}` : `activity:${t.activity!.kind}`),
    );
    expect(shape).toEqual([
      'activity:created',
      'comment:First note',
      'activity:status_changed',
    ]);
    const times = detail.timeline.map(
      (t: {
        kind: string;
        comment?: { createdAt: string };
        activity?: { createdAt: string };
      }) => (t.kind === 'comment' ? t.comment!.createdAt : t.activity!.createdAt),
    );
    expect([...times].sort()).toEqual(times);
  });

  it('unknown key → 404 naming the key (route + service + claim/complete/context)', async () => {
    const session = await setupSession();
    await createProjectOk(session);

    const res = await getIssueByKey(session, 'IS-999');
    expect(res.status).toBe(404);
    expect((await res.json()).error).toContain('IS-999');

    const service = createIssuesService(testDb);
    await expect(service.getIssueByKey('IS-999')).rejects.toMatchObject({ status: 404 });
    await expect(service.getIssueByKey('IS-999')).rejects.toBeInstanceOf(ApiError);
    await expect(
      service.getIssueByKey('IS-999'),
    ).rejects.toThrow(/IS-999/);
    await expect(service.getIssueContext('IS-999')).rejects.toMatchObject({ status: 404 });
    await expect(service.claimIssue('IS-999')).rejects.toMatchObject({ status: 404 });
    await expect(
      service.completeIssue('IS-999', { summary: 'done' }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('PATCH status writes status_changed with {from,to}; other fields patch; unknown id 404; bad status 400', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const created = await createIssueOk(session, {
      projectId: project.id,
      title: 'Patch me',
      acceptanceCriteriaMd: 'criteria',
    });

    const res = await patchIssue(session, created.id, {
      status: 'todo',
      title: 'Patched title',
      priority: 'urgent',
      labels: ['x', 'y'],
      acceptanceCriteriaMd: null,
      assigneeKind: 'user',
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('todo');
    expect(body.title).toBe('Patched title');
    expect(body.priority).toBe('urgent');
    expect(body.labels).toEqual(['x', 'y']);
    expect(body.acceptanceCriteriaMd).toBeNull();
    expect(body.assigneeKind).toBe('user');

    const acts = await activityRows(created.id);
    const changed = acts.filter((a) => a.kind === 'status_changed');
    expect(changed).toHaveLength(1);
    expect(changed[0].payload).toEqual({ from: 'backlog', to: 'todo' });

    const sameStatus = await patchIssue(session, created.id, { status: 'todo' });
    expect(sameStatus.status).toBe(200);
    expect((await activityRows(created.id)).filter((a) => a.kind === 'status_changed')).toHaveLength(1);

    expect((await patchIssue(session, 999999, { status: 'done' })).status).toBe(404);
    expect((await patchIssue(session, created.id, { status: 'nope' })).status).toBe(400);
    expect((await patchIssue(session, created.id, { priority: 'nope' })).status).toBe(400);
  });

  it('PUT repositories replaces the set (+ repo_linked), clears on [], 422/404 leave state intact', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const repoA = await createRepoOk(session);
    const repoB = await createRepoOk(session, { name: 'Web', slug: 'web' });
    const repoC = await createRepoOk(session, { name: 'DB', slug: 'db' });
    const created = await createIssueOk(session, {
      projectId: project.id,
      title: 'Repo swap',
      repositoryIds: [repoA.id],
    });

    const replaced = await putRepositories(session, created.id, {
      repositoryIds: [repoC.id, repoB.id],
    });
    expect(replaced.status).toBe(200);
    expect((await replaced.json()).repositories.map((r: { id: number }) => r.id)).toEqual([
      repoB.id,
      repoC.id,
    ]);

    const acts = await activityRows(created.id);
    expect(acts.map((a) => a.kind)).toEqual(['created', 'repo_linked', 'repo_linked']);
    expect(acts[2].payload).toEqual({ repositoryIds: [repoC.id, repoB.id] });

    const bad = await putRepositories(session, created.id, { repositoryIds: [999999] });
    expect(bad.status).toBe(422);
    const afterBad = await (await getIssueByKey(session, 'IS-1')).json();
    expect(afterBad.repositories.map((r: { id: number }) => r.id)).toEqual([repoB.id, repoC.id]);

    expect((await putRepositories(session, 999999, { repositoryIds: [] })).status).toBe(404);
    expect((await putRepositories(session, created.id, {})).status).toBe(400);

    const cleared = await putRepositories(session, created.id, { repositoryIds: [] });
    expect(cleared.status).toBe(200);
    expect((await cleared.json()).repositories).toEqual([]);
  });

  it('POST comment defaults authorKind=user, appears in timeline; agent kind accepted; bad inputs 400/404', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const created = await createIssueOk(session, { projectId: project.id, title: 'Commentable' });

    const res = await postComment(session, created.id, { bodyMd: 'Hello timeline' });
    expect(res.status).toBe(201);
    const comment = await res.json();
    expect(comment.authorKind).toBe('user');
    expect(comment.bodyMd).toBe('Hello timeline');
    expect(comment.issueId).toBe(created.id);

    const agent = await postComment(session, created.id, {
      bodyMd: 'Agent note',
      authorKind: 'agent',
    });
    expect(agent.status).toBe(201);
    expect((await agent.json()).authorKind).toBe('agent');

    const detail = await (await getIssueByKey(session, 'IS-1')).json();
    const bodies = detail.timeline
      .filter((t: { kind: string }) => t.kind === 'comment')
      .map((t: { comment: { bodyMd: string } }) => t.comment.bodyMd);
    expect(bodies).toEqual(['Hello timeline', 'Agent note']);

    expect((await postComment(session, created.id, { bodyMd: '  ' })).status).toBe(400);
    expect((await postComment(session, created.id, { bodyMd: 'x', authorKind: 'robot' })).status).toBe(400);
    expect((await postComment(session, 999999, { bodyMd: 'x' })).status).toBe(404);
  });

  it('claimIssue sets in_progress/agent (+ status_changed); completeIssue(summary-only) adds agent comment, status unchanged', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    await createIssueOk(session, { projectId: project.id, title: 'Claimable' });
    const service = createIssuesService(testDb);

    const claimed = await service.claimIssue('IS-1');
    expect(claimed.key).toBe('IS-1');
    expect(claimed.status).toBe('in_progress');
    expect(claimed.assigneeKind).toBe('agent');
    const changedPayloads = claimed.timeline.flatMap((t) =>
      t.kind === 'activity' && t.activity.kind === 'status_changed' ? [t.activity.payload] : [],
    );
    expect(changedPayloads).toHaveLength(1);
    expect(changedPayloads[0]).toEqual({ from: 'backlog', to: 'in_progress' });

    const completed = await service.completeIssue('IS-1', { summary: 'All done, tests pass' });
    expect(completed.status).toBe('in_progress');
    expect(completed.assigneeKind).toBe('agent');
    const agentComments = completed.timeline.filter(
      (t) => t.kind === 'comment' && t.comment.authorKind === 'agent',
    );
    expect(agentComments).toHaveLength(1);
    expect(agentComments[0].kind === 'comment' && agentComments[0].comment.bodyMd).toBe(
      'All done, tests pass',
    );

    const commentRows = await testDb
      .select()
      .from(comments)
      .where(eq(comments.issueId, claimed.id));
    expect(commentRows).toHaveLength(1);
    expect(commentRows[0].authorKind).toBe('agent');

    await expect(service.completeIssue('IS-1', { summary: '  ' })).rejects.toMatchObject({
      status: 400,
    });
    // Second claim must fail atomically (409) and write no duplicate activity.
    await expect(service.claimIssue('IS-1')).rejects.toMatchObject({ status: 409 });
    const afterSecondClaim = await service.getIssueByKey('IS-1');
    const transitions = afterSecondClaim.timeline.filter(
      (t) => t.kind === 'activity' && t.activity.kind === 'status_changed',
    );
    expect(transitions).toHaveLength(1);
  });

  it('claimIssue is atomic under concurrency; blocked is claimable only after returning to todo; terminal issues cannot be claimed', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const created = await createIssueOk(session, { projectId: project.id, title: 'Race me' });
    const service = createIssuesService(testDb);

    const results = await Promise.allSettled([
      service.claimIssue('IS-1'),
      service.claimIssue('IS-1'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0].status === 'rejected' && rejected[0].reason).toMatchObject({
      status: 409,
    });

    const claimed = await service.getIssueByKey('IS-1');
    const claimTransitions = claimed.timeline.filter(
      (t) => t.kind === 'activity' && t.activity.kind === 'status_changed',
    );
    expect(claimTransitions).toHaveLength(1);
    expect(claimTransitions[0].kind === 'activity' && claimTransitions[0].activity.payload).toEqual({
      from: 'backlog',
      to: 'in_progress',
    });

    // Blocked: valid transition, but not claimable while blocked.
    const blocked = await service.updateIssue(created.id, { status: 'blocked' });
    expect(blocked.status).toBe('blocked');
    await expect(service.claimIssue('IS-1')).rejects.toMatchObject({ status: 409 });

    // Human answers and returns the issue to todo; claim succeeds again.
    await service.updateIssue(created.id, { status: 'todo' });
    await expect(service.claimIssue('IS-1')).resolves.toMatchObject({
      status: 'in_progress',
      assigneeKind: 'agent',
    });

    // Terminal issues can never be claimed.
    const terminal = await createIssueOk(session, { projectId: project.id, title: 'Terminal' });
    await service.updateIssue(terminal.id, { status: 'done' });
    await expect(service.claimIssue('IS-2')).rejects.toMatchObject({ status: 409 });
  });

  it('askQuestion blocks with one open question; answer via REST returns issue to todo; context exposes pending/answered', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const created = await createIssueOk(session, { projectId: project.id, title: 'Needs decision' });
    const service = createIssuesService(testDb);
    await service.claimIssue('IS-1');

    const question = await service.askQuestion('IS-1', {
      questionMd: 'Which database?',
      options: ['Postgres', 'SQLite'],
      recommendedDefaultMd: 'Postgres',
    });
    expect(question).toMatchObject({
      status: 'open',
      authorKind: 'agent',
      questionMd: 'Which database?',
      recommendedDefaultMd: 'Postgres',
      answerMd: null,
    });
    expect(question.options).toEqual(['Postgres', 'SQLite']);

    const blocked = await service.getIssueByKey('IS-1');
    expect(blocked.status).toBe('blocked');
    const transitions = blocked.timeline.filter(
      (t) => t.kind === 'activity' && t.activity.kind === 'status_changed',
    );
    expect(
      transitions.some(
        (t) =>
          t.kind === 'activity' &&
          (t.activity.payload as { from?: string; to?: string }).from === 'in_progress' &&
          (t.activity.payload as { from?: string; to?: string }).to === 'blocked',
      ),
    ).toBe(true);

    // One open question at a time.
    await expect(service.askQuestion('IS-1', { questionMd: 'Again?' })).rejects.toMatchObject({
      status: 409,
    });

    const ctxOpen = await service.getIssueContext('IS-1');
    expect(ctxOpen.pendingQuestion?.id).toBe(question.id);
    expect(ctxOpen.lastAnsweredQuestion).toBeNull();

    // Answering with a foreign question id changes nothing.
    await expect(
      service.answerQuestionById(created.id, 999999, { answerMd: 'bogus' }),
    ).rejects.toMatchObject({ status: 404 });
    expect((await service.getIssueContext('IS-1')).pendingQuestion?.id).toBe(question.id);

    // REST list (human session)
    const listRes = await app.request(`/api/v1/issues/${String(created.id)}/questions`, {
      headers: { cookie: session.cookie },
    });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as Array<{ id: number; status: string }>;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: question.id, status: 'open' });

    // REST answer (human session) → answered + issue back to todo
    const answerRes = await app.request(
      `/api/v1/issues/${String(created.id)}/questions/${String(question.id)}/answer`,
      {
        method: 'POST',
        headers: authHeaders(session),
        body: JSON.stringify({ answerMd: 'Postgres' }),
      },
    );
    expect(answerRes.status).toBe(200);
    expect(await answerRes.json()).toMatchObject({
      id: question.id,
      status: 'answered',
      answerMd: 'Postgres',
      answeredByKind: 'user',
    });
    expect((await service.getIssueByKey('IS-1')).status).toBe('todo');
    const actRows = await activityRows(created.id);
    const payloads = actRows
      .filter((a) => a.kind === 'status_changed')
      .map((a) => a.payload);
    expect(payloads).toContainEqual({ from: 'blocked', to: 'todo' });

    const ctxAnswered = await service.getIssueContext('IS-1');
    expect(ctxAnswered.pendingQuestion).toBeNull();
    expect(ctxAnswered.lastAnsweredQuestion?.answerMd).toBe('Postgres');

    // No open question left to answer.
    await expect(service.answerQuestion('IS-1', { answerMd: 'late' })).rejects.toMatchObject({
      status: 404,
    });

    // Terminal issues cannot ask; unknown issue cannot list.
    const terminal = await createIssueOk(session, { projectId: project.id, title: 'Terminal' });
    await service.updateIssue(terminal.id, { status: 'done' });
    await expect(service.askQuestion('IS-2', { questionMd: 'Too late?' })).rejects.toMatchObject({
      status: 409,
    });
    await expect(service.listQuestions(999999)).rejects.toMatchObject({ status: 404 });

    // Concurrent asks: exactly one wins, the other gets 409.
    await createIssueOk(session, { projectId: project.id, title: 'Concurrent asks' });
    const settled = await Promise.allSettled([
      service.askQuestion('IS-3', { questionMd: 'First?' }),
      service.askQuestion('IS-3', { questionMd: 'Second?' }),
    ]);
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = settled.filter((r) => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0].status === 'rejected' && rejected[0].reason).toMatchObject({
      status: 409,
    });
  });

  it('claim refuses with an open question even after a manual move to todo; answering a question asked while blocked does not flip to todo', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const created = await createIssueOk(session, { projectId: project.id, title: 'Gate me' });
    const service = createIssuesService(testDb);

    const question = await service.askQuestion('IS-1', { questionMd: 'Allowed?' });
    expect((await service.getIssueByKey('IS-1')).status).toBe('blocked');

    // Manual move to todo does not bypass the open question.
    await service.updateIssue(created.id, { status: 'todo' });
    await expect(service.claimIssue('IS-1')).rejects.toMatchObject({ status: 409 });

    const answered = await service.answerQuestionById(created.id, question.id, {
      answerMd: 'Yes',
    });
    expect(answered.status).toBe('answered');
    expect(answered.answeredAt).toBeInstanceOf(Date);
    await expect(service.claimIssue('IS-1')).resolves.toMatchObject({
      status: 'in_progress',
      assigneeKind: 'agent',
    });

    // A question asked while the issue was already blocked (free-form)
    // did not move it to blocked, so answering it leaves it blocked:
    // recovery is an explicit move to todo.
    await service.updateIssue(created.id, { status: 'blocked' });
    const late = await service.askQuestion('IS-1', { questionMd: 'Asked while blocked?' });
    await service.answerQuestionById(created.id, late.id, { answerMd: 'Answer' });
    expect((await service.getIssueByKey('IS-1')).status).toBe('blocked');
    await service.updateIssue(created.id, { status: 'todo' });
    await expect(service.claimIssue('IS-1')).resolves.toMatchObject({ status: 'in_progress' });
  });

  it('conditional release (ifClaimedAt) releases only the exact claimed in_progress issue to todo', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const repo = await createRepoOk(session);
    const created = await createIssueOk(session, { projectId: project.id, title: 'Release me' });
    const service = createIssuesService(testDb);
    const stampOf = (detail: { claimedAt: Date | null }) => {
      expect(detail.claimedAt).toBeInstanceOf(Date);
      return (detail.claimedAt as Date).toISOString();
    };

    const first = await service.claimIssue('IS-1');
    const s1 = stampOf(first);
    // Wrong stamp: refused, state untouched.
    await expect(
      service.updateIssue(created.id, { status: 'todo', ifClaimedAt: '2026-01-01T00:00:00.000Z' }),
    ).rejects.toMatchObject({ status: 409 });
    expect((await service.getIssueByKey('IS-1')).status).toBe('in_progress');
    // Conditional release is to todo only.
    await expect(
      service.updateIssue(created.id, { status: 'review', ifClaimedAt: s1 }),
    ).rejects.toMatchObject({ status: 400 });
    const released = await service.updateIssue(created.id, { status: 'todo', ifClaimedAt: s1 });
    expect(released.status).toBe('todo');
    expect(released.claimedAt).toBeNull();

    // Completion since the claim blocks the release.
    const second = await service.claimIssue('IS-1');
    const s2 = stampOf(second);
    await service.completeIssue('IS-1', { summary: 'Actually done' });
    await expect(
      service.updateIssue(created.id, { status: 'todo', ifClaimedAt: s2 }),
    ).rejects.toMatchObject({ status: 409 });
    expect((await service.getIssueByKey('IS-1')).status).toBe('in_progress');

    // An open PR blocks the release.
    await service.updateIssue(created.id, { status: 'todo' });
    const third = await service.claimIssue('IS-1');
    const s3 = stampOf(third);
    const [pr] = await testDb
      .insert(pullRequests)
      .values({
        repositoryId: repo.id,
        number: 7,
        url: 'https://github.com/octo/app/pull/7',
        state: 'open',
      })
      .returning();
    await testDb.insert(issuePullRequests).values({ issueId: created.id, pullRequestId: pr!.id });
    await expect(
      service.updateIssue(created.id, { status: 'todo', ifClaimedAt: s3 }),
    ).rejects.toMatchObject({ status: 409 });
    expect((await service.getIssueByKey('IS-1')).status).toBe('in_progress');

    // An open question blocks the release (stamp and status still match).
    await testDb
      .delete(issuePullRequests)
      .where(eq(issuePullRequests.issueId, created.id));
    await testDb.insert(issueQuestions).values({
      issueId: created.id,
      authorKind: 'agent',
      questionMd: 'Blocking question?',
      status: 'open',
    });
    await expect(
      service.updateIssue(created.id, { status: 'todo', ifClaimedAt: s3 }),
    ).rejects.toMatchObject({ status: 409 });
    await testDb.delete(issueQuestions).where(eq(issueQuestions.issueId, created.id));
    await expect(
      service.updateIssue(created.id, { status: 'todo', ifClaimedAt: s3 }),
    ).resolves.toMatchObject({ status: 'todo' });

    // Missing stamp blocks the release; a cancelled claim is never requeued.
    const fifth = await service.claimIssue('IS-1');
    const s5 = stampOf(fifth);
    await testDb.execute(sql`update issues set claimed_at = null where id = ${created.id}`);
    await expect(
      service.updateIssue(created.id, { status: 'todo', ifClaimedAt: s5 }),
    ).rejects.toMatchObject({ status: 409 });
    await service.updateIssue(created.id, { status: 'todo' });
    const sixth = await service.claimIssue('IS-1');
    const s6 = stampOf(sixth);
    await service.updateIssue(created.id, { status: 'cancelled' });
    await expect(
      service.updateIssue(created.id, { status: 'todo', ifClaimedAt: s6 }),
    ).rejects.toMatchObject({ status: 409 });
    expect((await service.getIssueByKey('IS-1')).status).toBe('cancelled');
  });

  it('claim lease: claim stamps heartbeat, heartbeat advances it, stale claim is reclaimable, leaving in_progress clears it', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const created = await createIssueOk(session, { projectId: project.id, title: 'Lease me' });
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    let current = t0;
    const service = createIssuesService(testDb, { now: () => current });

    const claimed = await service.claimIssue('IS-1');
    expect(claimed.claimedAt?.toISOString()).toBe(t0.toISOString());
    expect(claimed.heartbeatAt?.toISOString()).toBe(t0.toISOString());

    current = new Date(t0.getTime() + 5 * 60_000);
    const beat = await service.heartbeatIssue('IS-1');
    expect(beat.heartbeatAt?.toISOString()).toBe(current.toISOString());
    expect(beat.claimedAt?.toISOString()).toBe(t0.toISOString());

    // Fresh claim (5 min into a 15 min lease) still fails.
    await expect(service.claimIssue('IS-1')).rejects.toMatchObject({ status: 409 });

    // Stale: advance the clock 16 minutes past the last heartbeat, reclaim.
    current = new Date(t0.getTime() + 21 * 60_000);
    const reclaimed = await service.claimIssue('IS-1');
    expect(reclaimed.status).toBe('in_progress');
    expect(reclaimed.heartbeatAt?.toISOString()).toBe(current.toISOString());
    const payloads = reclaimed.timeline
      .filter((t) => t.kind === 'activity' && t.activity.kind === 'status_changed')
      .map((t) => (t.kind === 'activity' ? t.activity.payload : {}));
    expect(payloads).toContainEqual({ from: 'in_progress', to: 'in_progress', reclaimed: true });

    // Leaving in_progress clears the lease.
    const review = await service.updateIssue(created.id, { status: 'review' });
    expect(review.claimedAt).toBeNull();
    expect(review.heartbeatAt).toBeNull();

    // Heartbeat outside in_progress is 409; unknown key is 404.
    await expect(service.heartbeatIssue('IS-1')).rejects.toMatchObject({ status: 409 });
    await expect(service.heartbeatIssue('IS-999')).rejects.toMatchObject({ status: 404 });

    // Manual move into in_progress is NOT a lease (1D deliberate legacy
    // change): it stamps nothing, heartbeat conflicts, and the row is not
    // reclaimable — a human reset to todo is required first.
    const manual = await service.updateIssue(created.id, { status: 'in_progress' });
    expect(manual.claimedAt).toBeNull();
    expect(manual.heartbeatAt).toBeNull();
    await expect(service.heartbeatIssue('IS-1')).rejects.toMatchObject({ status: 409 });
    await expect(service.claimIssue('IS-1')).rejects.toMatchObject({ status: 409 });

    // Legacy row with unknown provenance (no heartbeat/claim stamps, old
    // updated_at): not reclaimable by updatedAt guessing — human reset only.
    // Raw SQL because the ORM update would refresh updated_at via $onUpdateFn.
    await testDb.execute(
      sql`update issues set heartbeat_at = null, claimed_at = null, assignee_kind = 'agent', updated_at = '2025-12-31T23:00:00.000Z' where id = ${created.id}`,
    );
    await expect(service.claimIssue('IS-1')).rejects.toMatchObject({ status: 409 });
    await service.updateIssue(created.id, { status: 'todo' });
    const afterReset = await service.claimIssue('IS-1');
    expect(afterReset.claimedAt?.toISOString()).toBe(current.toISOString());
    expect(afterReset.heartbeatAt?.toISOString()).toBe(current.toISOString());

    // Asking a question moves to blocked and clears the lease; answering keeps it clear.
    await service.askQuestion('IS-1', { questionMd: 'Block?' });
    const blockedDetail = await service.getIssueByKey('IS-1');
    expect(blockedDetail.status).toBe('blocked');
    expect(blockedDetail.claimedAt).toBeNull();
    expect(blockedDetail.heartbeatAt).toBeNull();
    await service.answerQuestion('IS-1', { answerMd: 'Yes' });
    const answeredDetail = await service.getIssueByKey('IS-1');
    expect(answeredDetail.status).toBe('todo');
    expect(answeredDetail.claimedAt).toBeNull();
    expect(answeredDetail.heartbeatAt).toBeNull();
  });

  it('lifecycle: reassignment away from agent clears lease stamps; assigning back is not a claim', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const created = await createIssueOk(session, { projectId: project.id, title: 'Reassign me' });
    const service = createIssuesService(testDb);

    const claimed = await service.claimIssue('IS-1');
    expect(claimed.claimedAt).not.toBeNull();
    expect(claimed.heartbeatAt).not.toBeNull();

    // Staying in_progress but leaving agent assignment retires the lease.
    const reassigned = await service.updateIssue(created.id, { assigneeKind: 'user' });
    expect(reassigned).toMatchObject({
      status: 'in_progress',
      assigneeKind: 'user',
      claimedAt: null,
      heartbeatAt: null,
    });
    await expect(service.heartbeatIssue('IS-1')).rejects.toMatchObject({ status: 409 });

    // Assignment alone never stamps a lease, and a stamp-less in_progress
    // row cannot be reclaimed as stale — only claim_issue from todo can.
    const back = await service.updateIssue(created.id, { assigneeKind: 'agent' });
    expect(back).toMatchObject({ claimedAt: null, heartbeatAt: null });
    await expect(service.claimIssue('IS-1')).rejects.toMatchObject({ status: 409 });
  });

  it('lifecycle: a manual terminal move withdraws an open question without fabricating an answer', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const created = await createIssueOk(session, { projectId: project.id, title: 'Withdraw me' });
    const service = createIssuesService(testDb);

    const question = await service.askQuestion('IS-1', { questionMd: 'Which format?' });
    expect((await service.getIssueByKey('IS-1')).status).toBe('blocked');

    await service.updateIssue(created.id, { status: 'done' });
    const questions = await service.listQuestions(created.id);
    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatchObject({
      id: question.id,
      status: 'withdrawn',
      answerMd: null,
      answeredAt: null,
    });
    const ctx = await service.getIssueContext('IS-1');
    expect(ctx.pendingQuestion).toBeNull();
    expect(ctx.lastAnsweredQuestion).toBeNull();
  });

  it('getIssueContext returns pinned shape: issue subset, repo/PR subsets, last-10 comments ascending, instruction', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const repoB = await createRepoOk(session, { name: 'Web', slug: 'web' });
    const repoA = await createRepoOk(session, {
      folderHint: 'services/api',
      githubFullName: 'acme/api',
      defaultBranch: 'develop',
    });
    const created = await createIssueOk(session, {
      projectId: project.id,
      title: 'Context issue',
      descriptionMd: 'Ctx description',
      acceptanceCriteriaMd: 'Ctx criteria',
      priority: 'high',
      repositoryIds: [repoA.id, repoB.id],
    });

    const [pr] = await testDb
      .insert(pullRequests)
      .values({
        repositoryId: repoA.id,
        number: 7,
        title: 'Fix it',
        url: 'https://github.com/acme/api/pull/7',
        state: 'open',
        branch: 'IS-1-fix-it',
        authorLogin: 'dev',
      })
      .returning();
    await testDb.insert(issuePullRequests).values({ issueId: created.id, pullRequestId: pr.id });

    const service = createIssuesService(testDb);
    for (let i = 1; i <= 12; i += 1) {
      await service.addComment(created.id, { authorKind: 'agent', bodyMd: `note-${i}` });
    }

    const ctx = await service.getIssueContext('IS-1');
    expect(ctx.issue).toEqual({
      key: 'IS-1',
      title: 'Context issue',
      descriptionMd: 'Ctx description',
      acceptanceCriteriaMd: 'Ctx criteria',
      status: 'backlog',
      priority: 'high',
    });
    expect(ctx.repositories).toEqual([
      { id: repoB.id, slug: 'web', name: 'Web', githubFullName: null, folderHint: null, defaultBranch: 'main' },
      {
        id: repoA.id,
        slug: 'api',
        name: 'API',
        githubFullName: 'acme/api',
        folderHint: 'services/api',
        defaultBranch: 'develop',
      },
    ]);
    expect(ctx.pullRequests).toEqual([
      { state: 'open', url: 'https://github.com/acme/api/pull/7', branch: 'IS-1-fix-it' },
    ]);
    expect(ctx.recentComments.map((c) => c.bodyMd)).toEqual([
      'note-3',
      'note-4',
      'note-5',
      'note-6',
      'note-7',
      'note-8',
      'note-9',
      'note-10',
      'note-11',
      'note-12',
    ]);
    expect(ctx.instruction).toBe(buildInstructionBlock('IS-1'));
    expect(ctx.instruction).toContain('IS-1-<slug>');
  });

  it('validation: bad create bodies 400; mutations require session + CSRF', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);

    for (const body of [
      { projectId: project.id },
      { projectId: project.id, title: '  ' },
      { projectId: 'x', title: 'T' },
      { projectId: project.id, title: 'T', priority: 'nope' },
      { projectId: project.id, title: 'T', repositoryIds: [0] },
    ]) {
      expect((await postIssue(session, body)).status).toBe(400);
    }
    expect(await testDb.select().from(issues)).toHaveLength(0);

    const body = { projectId: project.id, title: 'No CSRF' };
    const noCsrf = await app.request('/api/v1/issues', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: session.cookie },
      body: JSON.stringify(body),
    });
    expect(noCsrf.status).toBe(403);

    const noSession = await app.request('/api/v1/issues', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'tb_csrf=pair-value',
        'x-csrf-token': 'pair-value',
      },
      body: JSON.stringify(body),
    });
    expect(noSession.status).toBe(401);
    expect(await testDb.select().from(issues)).toHaveLength(0);
  });

  it('service validates directly (ApiError 400/404/422) without the HTTP layer', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const service = createIssuesService(testDb);

    await expect(
      service.createIssue({ projectId: project.id, title: '' }),
    ).rejects.toBeInstanceOf(ApiError);
    await expect(service.createIssue({ projectId: project.id, title: '' })).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      service.createIssue({ projectId: 999999, title: 'T' }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      service.createIssue({ projectId: project.id, title: 'T', repositoryIds: [999999] }),
    ).rejects.toMatchObject({ status: 422 });

    const created = await service.createIssue({ projectId: project.id, title: 'Direct' });
    expect(created.key).toBe('IS-1');

    await expect(service.updateIssue(999999, { title: 'X' })).rejects.toMatchObject({ status: 404 });
    await expect(service.setIssueRepositories(999999, [])).rejects.toMatchObject({ status: 404 });
    await expect(
      service.addComment(999999, { authorKind: 'user', bodyMd: 'x' }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      service.addComment(created.id, { authorKind: 'user', bodyMd: ' ' }),
    ).rejects.toMatchObject({ status: 400 });

    const listed = await service.listIssues({ projectId: project.id, status: 'backlog' });
    expect(listed.map((i) => i.key)).toEqual(['IS-1']);
    expect(listed[0].repositories).toEqual([]);
  });
});
