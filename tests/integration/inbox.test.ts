import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import {
  inboxStates,
  issues as issuesTable,
  projects as projectsTable,
} from '../../src/server/db/schema.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createAutomationsService } from '../../src/server/services/automations.js';
import { createProjectsService } from '../../src/server/services/projects.js';
import { createRepositoriesService } from '../../src/server/services/repositories.js';
import type { InboxItemResponse } from '../../src/shared/contracts.js';

const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery staple';
const SECRET = 'test-webhook-secret';
const GITHUB_REPO_ID = 424242;

const PR_OPENED_RAW = readFileSync(
  new URL('../fixtures/github/pr-opened.json', import.meta.url),
  'utf8',
);
const PR_MERGED_RAW = readFileSync(
  new URL('../fixtures/github/pr-merged.json', import.meta.url),
  'utf8',
);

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

async function createIssueOk(session: Session, body: Record<string, unknown>) {
  const res = await app.request('/api/v1/issues', {
    method: 'POST',
    headers: authHeaders(session),
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(201);
  return res.json();
}

async function getInbox(session: Session, query = ''): Promise<InboxItemResponse[]> {
  const res = await app.request(`/api/v1/inbox${query}`, {
    headers: { cookie: session.cookie },
  });
  expect(res.status).toBe(200);
  return res.json();
}

async function getUnreadCount(session: Session): Promise<number> {
  const res = await app.request('/api/v1/inbox/unread-count', {
    headers: { cookie: session.cookie },
  });
  expect(res.status).toBe(200);
  return (await res.json()).unreadCount as number;
}

function sign(raw: string, secret: string = SECRET): string {
  return (
    'sha256=' +
    createHmac('sha256', secret).update(Buffer.from(raw, 'utf8')).digest('hex')
  );
}

async function postWebhook(raw: string): Promise<Response> {
  return app.request('/webhooks/github', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'pull_request',
      'x-hub-signature-256': sign(raw),
    },
    body: raw,
  });
}

function variant(
  raw: string,
  mutate: (payload: Record<string, any>) => void,
): string {
  const payload = JSON.parse(raw) as Record<string, any>;
  mutate(payload);
  return JSON.stringify(payload);
}

/** Retargets the IS-15 fixtures at IS-1 (title, body, and branch all carry it). */
function forIs1(raw: string): string {
  return variant(raw, (p) => {
    p.pull_request.title = String(p.pull_request.title).replace('IS-15', 'IS-1');
    p.pull_request.body = String(p.pull_request.body).replaceAll('IS-15', 'IS-1');
    p.pull_request.head.ref = String(p.pull_request.head.ref).replace('IS-15', 'IS-1');
  });
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('personal inbox (TB-2)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb, githubWebhookSecret: SECRET });
  });

  it('agent-event → inbox: MCP-path agent comment is unread; the owner\u2019s own comment is not an item', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const issue = await createIssueOk(session, { projectId: project.id, title: 'First' });

    // The owner commenting in the UI must never surface in their own inbox.
    const ownComment = await app.request(`/api/v1/issues/${String(issue.id)}/comments`, {
      method: 'POST',
      headers: authHeaders(session),
      body: JSON.stringify({ bodyMd: 'Owner note' }),
    });
    expect(ownComment.status).toBe(201);

    // The exact service call the MCP `add_comment` tool makes.
    const issuesService = createIssuesService(testDb);
    await issuesService.addComment(issue.id, { authorKind: 'agent', bodyMd: 'Agent note' });

    const items = await getInbox(session);
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe('agent_comment');
    expect(items[0].group).toBe('other');
    expect(items[0].read).toBe(false);
    expect(items[0].snippet).toContain('Agent note');
    expect(items[0].issue.key).toBe('IS-1');
    expect(await getUnreadCount(session)).toBe(1);

    const unauthenticated = await app.request('/api/v1/inbox');
    expect(unauthenticated.status).toBe(401);
  });

  it('agent claim, completion report, and agent-created issue derive as distinct kinds', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const issuesService = createIssuesService(testDb);

    // The exact service call the MCP `create_issue` tool makes.
    const created = await issuesService.createIssue({
      projectId: project.id,
      title: 'Agent filed this',
      actorKind: 'agent',
    });
    expect(created.key).toBe('IS-1');

    await issuesService.claimIssue('IS-1');
    await issuesService.completeIssue('IS-1', { summary: 'Done, tests pass' });
    await issuesService.addComment(created.id, {
      authorKind: 'agent',
      bodyMd: 'Plain follow-up note',
    });

    const items = await getInbox(session);
    const byKind = new Map(items.map((item) => [item.kind, item]));
    expect([...byKind.keys()].sort()).toEqual([
      'agent_claimed',
      'agent_comment',
      'agent_completion',
      'issue_created',
    ]);
    // The completion report is flagged needs-review and must not be
    // double-reported as a plain agent comment.
    expect(byKind.get('agent_completion')?.group).toBe('needs_review');
    expect(byKind.get('agent_completion')?.snippet).toContain('Done, tests pass');
    expect(byKind.get('agent_claimed')?.toStatus).toBe('in_progress');
    expect(items.filter((item) => item.kind === 'agent_comment')).toHaveLength(1);
    expect(await getUnreadCount(session)).toBe(4);
  });

  it('webhook-event → inbox: PR linked surfaces on opened; PR merged surfaces needs-review and moves the issue to review', async () => {
    const session = await setupSession();
    const project = await createProjectsService(testDb).createProject({
      name: 'Infra',
      slug: 'infra',
      keyPrefix: 'IS',
    });
    await createRepositoriesService(testDb).createRepository({
      name: 'api',
      slug: 'api',
      githubRepoId: GITHUB_REPO_ID,
      githubFullName: 'acme/api',
    });
    const issue = await createIssuesService(testDb).createIssue({
      projectId: project.id,
      title: 'Fix auth',
    });
    expect(issue.key).toBe('IS-1');

    expect((await postWebhook(forIs1(PR_OPENED_RAW))).status).toBe(200);

    let items = await getInbox(session);
    expect(items.map((item) => item.kind)).toEqual(['pr_linked']);
    expect(items[0].pullRequestUrl).toBe('https://github.com/acme/api/pull/42');
    expect(items[0].read).toBe(false);

    expect((await postWebhook(forIs1(PR_MERGED_RAW))).status).toBe(200);

    items = await getInbox(session);
    const merged = items.find((item) => item.kind === 'pr_merged');
    expect(merged).toBeDefined();
    expect(merged?.group).toBe('needs_review');
    expect(merged?.pullRequestUrl).toBe('https://github.com/acme/api/pull/42');

    const [row] = await testDb
      .select({ status: issuesTable.status })
      .from(issuesTable)
      .where(eq(issuesTable.id, issue.id));
    expect(row.status).toBe('review');
    expect(await getUnreadCount(session)).toBe(2);
  });

  it('concurrent identical merged deliveries produce one Inbox merge item (1E)', async () => {
    const session = await setupSession();
    const project = await createProjectsService(testDb).createProject({
      name: 'Infra',
      slug: 'infra',
      keyPrefix: 'IS',
    });
    await createRepositoriesService(testDb).createRepository({
      name: 'api',
      slug: 'api',
      githubRepoId: GITHUB_REPO_ID,
      githubFullName: 'acme/api',
    });
    const issue = await createIssuesService(testDb).createIssue({
      projectId: project.id,
      title: 'Fix auth',
    });
    expect(issue.key).toBe('IS-1');

    expect((await postWebhook(forIs1(PR_OPENED_RAW))).status).toBe(200);

    const results = await Promise.all([
      postWebhook(forIs1(PR_MERGED_RAW)),
      postWebhook(forIs1(PR_MERGED_RAW)),
      postWebhook(forIs1(PR_MERGED_RAW)),
    ]);
    for (const res of results) expect(res.status).toBe(200);

    const items = await getInbox(session);
    expect(items.filter((item) => item.kind === 'pr_merged')).toHaveLength(1);
    expect(items.filter((item) => item.kind === 'pr_linked')).toHaveLength(1);
    expect(await getUnreadCount(session)).toBe(2);
  });

  it('managed merge observation derives exactly one pr_merged Inbox item and moves nothing (4B)', async () => {
    const session = await setupSession();
    const project = await createProjectsService(testDb).createProject({
      name: 'Managed',
      slug: 'managed',
      keyPrefix: 'IS',
      onPrMerged: 'done',
    });
    await testDb
      .update(projectsTable)
      .set({ executionMode: 'managed' })
      .where(eq(projectsTable.id, project.id));
    await createRepositoriesService(testDb).createRepository({
      name: 'api',
      slug: 'api',
      githubRepoId: GITHUB_REPO_ID,
      githubFullName: 'acme/api',
    });
    const issue = await createIssuesService(testDb).createIssue({
      projectId: project.id,
      title: 'Fix auth',
    });
    expect(issue.key).toBe('IS-1');

    expect((await postWebhook(forIs1(PR_OPENED_RAW))).status).toBe(200);
    const mergedRaw = variant(forIs1(PR_MERGED_RAW), (p) => {
      p.pull_request.head.sha = 'a'.repeat(40);
    });
    expect((await postWebhook(mergedRaw)).status).toBe(200);
    // Redelivery: still one Inbox merge item.
    expect((await postWebhook(mergedRaw)).status).toBe(200);

    const items = await getInbox(session);
    expect(items.filter((item) => item.kind === 'pr_merged')).toHaveLength(1);
    expect(items.find((item) => item.kind === 'pr_merged')?.group).toBe('needs_review');
    // Managed merges are observations only here (no submitted delivery
    // to accept): the issue does not move on the webhook.
    const [row] = await testDb
      .select({ status: issuesTable.status })
      .from(issuesTable)
      .where(eq(issuesTable.id, issue.id));
    expect(row.status).toBe('backlog');
  });

  it('opening an issue marks only its items read; mark-all-read clears the badge', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const first = await createIssueOk(session, { projectId: project.id, title: 'First' });
    const second = await createIssueOk(session, { projectId: project.id, title: 'Second' });
    const issuesService = createIssuesService(testDb);
    await issuesService.addComment(first.id, { authorKind: 'agent', bodyMd: 'Note one' });
    await issuesService.addComment(second.id, { authorKind: 'agent', bodyMd: 'Note two' });
    expect(await getUnreadCount(session)).toBe(2);

    const readOne = await app.request('/api/v1/inbox/issue/IS-1/read', {
      method: 'POST',
      headers: authHeaders(session),
      body: JSON.stringify({}),
    });
    expect(readOne.status).toBe(200);
    expect((await readOne.json()).updated).toBe(1);

    const items = await getInbox(session);
    expect(items.find((item) => item.issue.key === 'IS-1')?.read).toBe(true);
    expect(items.find((item) => item.issue.key === 'IS-2')?.read).toBe(false);
    expect(await getUnreadCount(session)).toBe(1);

    // Re-marking is idempotent and reports no new transitions.
    const readAgain = await app.request('/api/v1/inbox/issue/IS-1/read', {
      method: 'POST',
      headers: authHeaders(session),
      body: JSON.stringify({}),
    });
    expect((await readAgain.json()).updated).toBe(0);

    const readAll = await app.request('/api/v1/inbox/read-all', {
      method: 'POST',
      headers: authHeaders(session),
      body: JSON.stringify({}),
    });
    expect(readAll.status).toBe(200);
    expect((await readAll.json()).updated).toBe(1);
    expect(await getUnreadCount(session)).toBe(0);
    expect((await getInbox(session)).every((item) => item.read)).toBe(true);

    const unknownIssue = await app.request('/api/v1/inbox/issue/IS-999/read', {
      method: 'POST',
      headers: authHeaders(session),
      body: JSON.stringify({}),
    });
    expect(unknownIssue.status).toBe(404);
  });

  it('snoozed item is hidden until the snooze expires, then visible again', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const issue = await createIssueOk(session, { projectId: project.id, title: 'Snooze me' });
    await createIssuesService(testDb).addComment(issue.id, {
      authorKind: 'agent',
      bodyMd: 'Later, maybe',
    });

    const [item] = await getInbox(session);
    expect(item).toBeDefined();

    const badPreset = await app.request(
      `/api/v1/inbox/${item.sourceKind}/${String(item.sourceId)}/snooze`,
      {
        method: 'POST',
        headers: authHeaders(session),
        body: JSON.stringify({ preset: 'whenever' }),
      },
    );
    expect(badPreset.status).toBe(400);

    const snoozed = await app.request(
      `/api/v1/inbox/${item.sourceKind}/${String(item.sourceId)}/snooze`,
      {
        method: 'POST',
        headers: authHeaders(session),
        body: JSON.stringify({ preset: 'tomorrow' }),
      },
    );
    expect(snoozed.status).toBe(200);

    expect(await getInbox(session)).toHaveLength(0);
    expect(await getUnreadCount(session)).toBe(0);

    // Expire the snooze in the DB (the UI presets are +24h/+7d from now, so
    // waiting is not an option in a test): the item reappears, still unread.
    await testDb
      .update(inboxStates)
      .set({ snoozedUntil: new Date(Date.now() - 60_000) })
      .where(eq(inboxStates.sourceId, item.sourceId));

    const visible = await getInbox(session);
    expect(visible).toHaveLength(1);
    expect(visible[0].read).toBe(false);
    expect(await getUnreadCount(session)).toBe(1);

    const unknownItem = await app.request('/api/v1/inbox/comment/999999/read', {
      method: 'POST',
      headers: authHeaders(session),
      body: JSON.stringify({}),
    });
    expect(unknownItem.status).toBe(404);
  });

  it('the owner manually linking a PR does not create an inbox item', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const repoRes = await app.request('/api/v1/repositories', {
      method: 'POST',
      headers: authHeaders(session),
      body: JSON.stringify({ name: 'API', slug: 'api', githubFullName: 'acme/api' }),
    });
    expect(repoRes.status).toBe(201);
    const repo = await repoRes.json();
    const issue = await createIssueOk(session, { projectId: project.id, title: 'Manual link' });

    const linkRes = await app.request(`/api/v1/issues/${String(issue.id)}/pull-requests`, {
      method: 'POST',
      headers: authHeaders(session),
      body: JSON.stringify({
        url: 'https://github.com/acme/api/pull/9',
        repositoryId: repo.id,
      }),
    });
    expect(linkRes.status).toBe(201);

    expect(await getInbox(session)).toHaveLength(0);
    expect(await getUnreadCount(session)).toBe(0);
  });

  it('unread_first ordering puts unread items ahead of read ones', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const issue = await createIssueOk(session, { projectId: project.id, title: 'Ordering' });
    const issuesService = createIssuesService(testDb);
    await issuesService.addComment(issue.id, { authorKind: 'agent', bodyMd: 'older note' });
    await issuesService.addComment(issue.id, { authorKind: 'agent', bodyMd: 'newer note' });

    // Newest first by default: the later comment leads.
    const newestFirst = await getInbox(session);
    expect(newestFirst[0].snippet).toContain('newer note');

    const readRecent = await app.request(
      `/api/v1/inbox/${newestFirst[0].sourceKind}/${String(newestFirst[0].sourceId)}/read`,
      {
        method: 'POST',
        headers: authHeaders(session),
        body: JSON.stringify({}),
      },
    );
    expect(readRecent.status).toBe(200);
    expect((await readRecent.json()).updated).toBe(1);

    const unreadFirst = await getInbox(session, '?order=unread_first');
    expect(unreadFirst[0].read).toBe(false);
    expect(unreadFirst[0].snippet).toContain('older note');
    expect(unreadFirst[1].read).toBe(true);
  });

  it('lifecycle: automation move after a claim clears the lease and adds no agent inbox item', async () => {
    const session = await setupSession();
    const project = await createProjectsService(testDb).createProject({
      name: 'Infra',
      slug: 'infra',
      keyPrefix: 'IS',
    });
    await createAutomationsService(testDb).createAutomation({
      name: 'Review on claim',
      trigger: { type: 'agent_claimed' },
      actions: [{ type: 'set_status', status: 'review' }],
    });
    const issuesService = createIssuesService(testDb);
    const issue = await issuesService.createIssue({ projectId: project.id, title: 'Claim me' });

    const detail = await issuesService.claimIssue(issue.key);
    expect(detail).toMatchObject({ status: 'review', claimedAt: null, heartbeatAt: null });
    const [row] = await testDb
      .select()
      .from(issuesTable)
      .where(eq(issuesTable.id, issue.id));
    expect(row).toMatchObject({ status: 'review', claimedAt: null, heartbeatAt: null });

    // The claim itself is the only agent inbox event: the automation's
    // status change keeps its non-agent actor, so no second item appears.
    const items = await getInbox(session);
    expect(items.map((item) => item.kind)).toEqual(['agent_claimed']);
    expect(await getUnreadCount(session)).toBe(1);
  });

  it('managed claim attempts produce no agent_claimed inbox item; legacy claim still does (2B)', async () => {
    const session = await setupSession();
    const legacy = await createProjectsService(testDb).createProject({
      name: 'Legacy',
      slug: 'legacy',
      keyPrefix: 'LG',
    });
    const managed = await createProjectsService(testDb).createProject({
      name: 'Managed',
      slug: 'managed',
      keyPrefix: 'MG',
    });
    await testDb.execute(
      sql`update projects set execution_mode = 'managed' where id = ${managed.id}`,
    );
    const issuesService = createIssuesService(testDb);
    const legacyIssue = await issuesService.createIssue({ projectId: legacy.id, title: 'Legacy claim' });
    const managedIssue = await issuesService.createIssue({ projectId: managed.id, title: 'Managed claim' });

    await issuesService.claimIssue(legacyIssue.key);
    await expect(issuesService.claimIssue(managedIssue.key)).rejects.toThrow();

    const items = await getInbox(session);
    const claimed = items.filter((i) => i.kind === 'agent_claimed');
    expect(claimed.map((i) => i.issue.key)).toEqual([legacyIssue.key]);
    expect(items.some((i) => i.issue.key === managedIssue.key)).toBe(false);
  });

  it('unread-count exposes attention separately: legacy history unread is not an action (6A)', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const issue = await createIssueOk(session, { projectId: project.id, title: 'History only' });
    await createIssuesService(testDb).addComment(issue.id, {
      authorKind: 'agent',
      bodyMd: 'Just a note',
    });

    const countsRes = await app.request('/api/v1/inbox/unread-count', {
      headers: { cookie: session.cookie },
    });
    expect(countsRes.status).toBe(200);
    const counts = await countsRes.json();
    expect(counts.unreadCount).toBe(1);
    expect(counts.attentionCount).toBe(0);

    const readAll = await app.request('/api/v1/inbox/read-all', {
      method: 'POST',
      headers: authHeaders(session),
      body: JSON.stringify({}),
    });
    expect(readAll.status).toBe(200);
    const after = await (
      await app.request('/api/v1/inbox/unread-count', { headers: { cookie: session.cookie } })
    ).json();
    expect(after.unreadCount).toBe(0);
    expect(after.attentionCount).toBe(0);
  });
});
