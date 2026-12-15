import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { eq, asc } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import {
  activities,
  comments,
  issues,
  issuePullRequests,
  pullRequests,
} from '../../src/server/db/schema.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createPullRequestsService } from '../../src/server/services/pullRequests.js';
import { ApiError } from '../../src/server/lib/errors.js';
import type {
  GitHubAppClient,
  GitHubPullRequestInfo,
} from '../../src/server/github/client.js';
import type { IssueStatus, OnPrMerged } from '../../src/shared/contracts.js';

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

async function createIssueOk(session: Session, body: Record<string, unknown>) {
  const res = await app.request('/api/v1/issues', {
    method: 'POST',
    headers: authHeaders(session),
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(201);
  return res.json();
}

async function activityRows(issueId: number) {
  return testDb
    .select()
    .from(activities)
    .where(eq(activities.issueId, issueId))
    .orderBy(asc(activities.id));
}

async function prLinkedRows(issueId: number) {
  return (await activityRows(issueId)).filter((a) => a.kind === 'pr_linked');
}

async function prMergedRows(issueId: number) {
  return (await activityRows(issueId)).filter((a) => a.kind === 'pr_merged');
}

async function linkRows() {
  return testDb.select().from(issuePullRequests).orderBy(asc(issuePullRequests.issueId));
}

function makeFakeGithubClient(
  impl?: (fullName: string, number: number) => Promise<GitHubPullRequestInfo>,
) {
  const calls: Array<{ fullName: string; number: number }> = [];
  const client: GitHubAppClient = {
    async listInstallationRepositories() {
      return [];
    },
    async getPullRequest(fullName, number) {
      calls.push({ fullName, number });
      if (impl) return impl(fullName, number);
      return {
        title: 'Real PR title',
        state: 'open',
        branch: 'IS-1-real-branch',
        authorLogin: 'dev',
        htmlUrl: `https://github.com/${fullName}/pull/${number}`,
      };
    },
    async connectionStatus() {
      return { configured: true, installations: [] };
    },
  };
  return { client, calls };
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('pullRequests service + manual link route', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb });
  });

  it('manual GitHub URL link creates PR row (parsed number, case-insensitive repo), link and exactly one pr_linked', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const repo = await createRepoOk(session, { githubFullName: 'acme/api' });
    const issue = await createIssueOk(session, { projectId: project.id, title: 'Link me' });

    const prs = createPullRequestsService(testDb);
    const pr = await prs.linkPullRequestByUrl('IS-1', {
      url: 'https://github.com/ACME/API/pull/42/files?diff=split',
    });
    expect(pr.id).toEqual(expect.any(Number));
    expect(pr.repositoryId).toBe(repo.id);
    expect(pr.number).toBe(42);
    expect(pr.title).toBeNull();
    expect(pr.state).toBe('open');
    expect(pr.url).toBe('https://github.com/ACME/API/pull/42/files?diff=split');

    expect(await testDb.select().from(pullRequests)).toHaveLength(1);
    const links = await linkRows();
    expect(links).toEqual([{ issueId: issue.id, pullRequestId: pr.id }]);

    const linked = await prLinkedRows(issue.id);
    expect(linked).toHaveLength(1);
    expect(linked[0].payload).toEqual({ pullRequestId: pr.id, url: pr.url });
  });

  it('linking the same GitHub URL again creates no duplicate PR/link/activity', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    await createRepoOk(session, { githubFullName: 'acme/api' });
    const issue = await createIssueOk(session, { projectId: project.id, title: 'Link twice' });

    const prs = createPullRequestsService(testDb);
    const first = await prs.linkPullRequestByUrl('IS-1', {
      url: 'https://github.com/acme/api/pull/42',
    });
    const second = await prs.linkPullRequestByUrl('IS-1', {
      url: 'https://github.com/acme/api/pull/42',
    });
    expect(second.id).toBe(first.id);
    expect(await testDb.select().from(pullRequests)).toHaveLength(1);
    expect(await linkRows()).toHaveLength(1);
    expect(await prLinkedRows(issue.id)).toHaveLength(1);
  });

  it('GitHub URL for an unregistered repo without repositoryId → 422 naming the fix; nothing stored', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const issue = await createIssueOk(session, { projectId: project.id, title: 'No repo' });

    const prs = createPullRequestsService(testDb);
    const attempt = prs.linkPullRequestByUrl('IS-1', {
      url: 'https://github.com/acme/api/pull/42',
    });
    await expect(attempt).rejects.toBeInstanceOf(ApiError);
    await expect(attempt).rejects.toMatchObject({ status: 422 });
    await expect(attempt).rejects.toThrow(/register the repository first or pass repositoryId/);

    expect(await testDb.select().from(pullRequests)).toHaveLength(0);
    expect(await linkRows()).toHaveLength(0);
    expect(await prLinkedRows(issue.id)).toHaveLength(0);
  });

  it('non-GitHub URL with repositoryId → number=null, title=null, state=open (insert per call)', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const repo = await createRepoOk(session, { name: 'Mirror', slug: 'mirror' });
    const issue = await createIssueOk(session, { projectId: project.id, title: 'External PR' });

    const prs = createPullRequestsService(testDb);
    const url = 'https://gitlab.example.com/acme/api/-/merge_requests/9';
    const pr = await prs.linkPullRequestByUrl('IS-1', { url, repositoryId: repo.id });
    expect(pr.repositoryId).toBe(repo.id);
    expect(pr.number).toBeNull();
    expect(pr.title).toBeNull();
    expect(pr.state).toBe('open');
    expect(pr.url).toBe(url);

    const again = await prs.linkPullRequestByUrl('IS-1', { url, repositoryId: repo.id });
    expect(again.id).not.toBe(pr.id);
    expect(await testDb.select().from(pullRequests)).toHaveLength(2);
    expect(await linkRows()).toHaveLength(2);
    expect(await prLinkedRows(issue.id)).toHaveLength(2);
  });

  it('explicit repositoryId wins over the URL full name; unknown repo id → 422, unknown issue key → 404', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const manualRepo = await createRepoOk(session, { name: 'Manual', slug: 'manual' });
    const issue = await createIssueOk(session, { projectId: project.id, title: 'Explicit wins' });

    const prs = createPullRequestsService(testDb);
    const pr = await prs.linkPullRequestByUrl('IS-1', {
      url: 'https://github.com/acme/api/pull/3',
      repositoryId: manualRepo.id,
    });
    expect(pr.repositoryId).toBe(manualRepo.id);
    expect(pr.number).toBe(3);

    await expect(
      prs.linkPullRequestByUrl('IS-1', {
        url: 'https://example.com/x/pull/1',
        repositoryId: 999999,
      }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      prs.linkPullRequestByUrl('IS-1', {
        url: 'https://example.com/x/pull/1',
        repositoryId: 999999,
      }),
    ).rejects.toThrow(/999999/);
    await expect(
      prs.linkPullRequestByUrl('IS-999', { url: 'https://github.com/acme/api/pull/1' }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      prs.linkPullRequestByUrl('IS-999', { url: 'https://github.com/acme/api/pull/1' }),
    ).rejects.toThrow(/IS-999/);
    await expect(
      prs.linkPullRequestByUrl('IS-1', { url: 'not a url', repositoryId: manualRepo.id }),
    ).rejects.toMatchObject({ status: 400 });
    expect(issue.id).toEqual(expect.any(Number));
  });

  it('route POST /issues/:id/pull-requests → 201 PR; 404 unknown issue; 400 bad body; 401/403 guards', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const repo = await createRepoOk(session, { githubFullName: 'acme/api' });
    const issue = await createIssueOk(session, { projectId: project.id, title: 'Via route' });

    const res = await app.request(`/api/v1/issues/${issue.id}/pull-requests`, {
      method: 'POST',
      headers: authHeaders(session),
      body: JSON.stringify({ url: 'https://github.com/acme/api/pull/5' }),
    });
    expect(res.status).toBe(201);
    const pr = await res.json();
    expect(pr.repositoryId).toBe(repo.id);
    expect(pr.number).toBe(5);
    expect(pr.state).toBe('open');
    expect(pr.title).toBeNull();
    expect(pr.url).toBe('https://github.com/acme/api/pull/5');
    expect(await prLinkedRows(issue.id)).toHaveLength(1);

    const unknownIssue = await app.request('/api/v1/issues/999999/pull-requests', {
      method: 'POST',
      headers: authHeaders(session),
      body: JSON.stringify({ url: 'https://github.com/acme/api/pull/5' }),
    });
    expect(unknownIssue.status).toBe(404);

    const unregistered = await app.request(`/api/v1/issues/${issue.id}/pull-requests`, {
      method: 'POST',
      headers: authHeaders(session),
      body: JSON.stringify({ url: 'https://github.com/other/nope/pull/1' }),
    });
    expect(unregistered.status).toBe(422);
    expect((await unregistered.json()).error).toMatch(/register the repository first or pass repositoryId/);

    for (const body of [{}, { url: '  ' }, { url: 'https://x.example/p', repositoryId: 0 }]) {
      const bad = await app.request(`/api/v1/issues/${issue.id}/pull-requests`, {
        method: 'POST',
        headers: authHeaders(session),
        body: JSON.stringify(body),
      });
      expect(bad.status).toBe(400);
    }

    const noSession = await app.request(`/api/v1/issues/${issue.id}/pull-requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'tb_csrf=pair-value', 'x-csrf-token': 'pair-value' },
      body: JSON.stringify({ url: 'https://github.com/acme/api/pull/6' }),
    });
    expect(noSession.status).toBe(401);

    const noCsrf = await app.request(`/api/v1/issues/${issue.id}/pull-requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: session.cookie },
      body: JSON.stringify({ url: 'https://github.com/acme/api/pull/6' }),
    });
    expect(noCsrf.status).toBe(403);
  });

  it('linkPullRequest stores supplied fields, links once, relink is a no-op for PR/link/activity', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const repo = await createRepoOk(session, { githubFullName: 'acme/api' });
    const issue = await createIssueOk(session, { projectId: project.id, title: 'By object' });

    const prs = createPullRequestsService(testDb);
    const input = {
      repositoryId: repo.id,
      number: 11,
      title: 'Fix the thing',
      url: 'https://github.com/acme/api/pull/11',
      state: 'open' as const,
      branch: 'IS-1-fix-the-thing',
      authorLogin: 'dev',
    };
    const pr = await prs.linkPullRequest('IS-1', input);
    expect(pr).toMatchObject(input);

    const again = await prs.linkPullRequest('IS-1', input);
    expect(again.id).toBe(pr.id);
    expect(await testDb.select().from(pullRequests)).toHaveLength(1);
    expect(await linkRows()).toHaveLength(1);
    expect(await prLinkedRows(issue.id)).toHaveLength(1);
  });

  it('upsertGithubPullRequest inserts then updates on (repository_id, number) — partial unique index conflict path', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const repo = await createRepoOk(session, { githubFullName: 'acme/api' });
    await createIssueOk(session, { projectId: project.id, title: 'Upsert target' });

    const prs = createPullRequestsService(testDb);
    const created = await prs.upsertGithubPullRequest({
      repositoryId: repo.id,
      number: 21,
      title: 'First title',
      url: 'https://github.com/acme/api/pull/21',
      state: 'open',
      branch: 'IS-1-first',
      authorLogin: 'dev',
    });
    const updated = await prs.upsertGithubPullRequest({
      repositoryId: repo.id,
      number: 21,
      title: 'Merged title',
      url: 'https://github.com/acme/api/pull/21',
      state: 'merged',
      branch: 'IS-1-first',
      authorLogin: 'dev',
    });
    expect(updated.id).toBe(created.id);
    expect(updated.title).toBe('Merged title');
    expect(updated.state).toBe('merged');

    const rows = await testDb.select().from(pullRequests);
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe('Merged title');
    expect(rows[0].state).toBe('merged');

    await expect(
      prs.upsertGithubPullRequest({
        repositoryId: repo.id,
        number: null as unknown as number,
        url: 'https://github.com/acme/api/pull/21',
        state: 'open',
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      prs.upsertGithubPullRequest({
        repositoryId: 999999,
        number: 21,
        url: 'https://github.com/acme/api/pull/21',
        state: 'open',
      }),
    ).rejects.toMatchObject({ status: 422 });
  });

  it('applyPullRequestMerged matrix: settings none|review|done × statuses (done/cancelled never touched, none never moves)', async () => {
    const session = await setupSession();
    const repo = await createRepoOk(session, { githubFullName: 'acme/api' });
    const issuesService = createIssuesService(testDb);
    const prs = createPullRequestsService(testDb);

    const cells: Array<{
      setting: OnPrMerged;
      prefix: string;
      status: IssueStatus;
      expectedStatus: IssueStatus;
      expectedMergedActivities: number;
    }> = [
      // TB-12: `none` never moves status, but a non-terminal issue still
      // records the merge — `none` means "do not transition", not "pretend
      // the merge never happened".
      { setting: 'none', prefix: 'MN', status: 'in_progress', expectedStatus: 'in_progress', expectedMergedActivities: 1 },
      { setting: 'none', prefix: 'MN', status: 'done', expectedStatus: 'done', expectedMergedActivities: 0 },
      { setting: 'none', prefix: 'MN', status: 'cancelled', expectedStatus: 'cancelled', expectedMergedActivities: 0 },
      { setting: 'review', prefix: 'MR', status: 'in_progress', expectedStatus: 'review', expectedMergedActivities: 1 },
      { setting: 'review', prefix: 'MR', status: 'review', expectedStatus: 'review', expectedMergedActivities: 1 },
      { setting: 'review', prefix: 'MR', status: 'done', expectedStatus: 'done', expectedMergedActivities: 0 },
      { setting: 'review', prefix: 'MR', status: 'cancelled', expectedStatus: 'cancelled', expectedMergedActivities: 0 },
      { setting: 'done', prefix: 'MD', status: 'in_progress', expectedStatus: 'done', expectedMergedActivities: 1 },
      { setting: 'done', prefix: 'MD', status: 'review', expectedStatus: 'done', expectedMergedActivities: 1 },
      { setting: 'done', prefix: 'MD', status: 'done', expectedStatus: 'done', expectedMergedActivities: 0 },
      { setting: 'done', prefix: 'MD', status: 'cancelled', expectedStatus: 'cancelled', expectedMergedActivities: 0 },
    ];

    const projectsBySetting = new Map<OnPrMerged, { id: number }>();
    for (const [setting, prefix] of [['none', 'MN'], ['review', 'MR'], ['done', 'MD']] as const) {
      const project = await createProjectOk(session, {
        name: `Matrix ${setting}`,
        slug: `matrix-${setting}`,
        keyPrefix: prefix,
        onPrMerged: setting,
      });
      projectsBySetting.set(setting, project);
    }

    let cellIndex = 0;
    for (const cell of cells) {
      cellIndex += 1;
      const project = projectsBySetting.get(cell.setting)!;
      const issue = await createIssueOk(session, {
        projectId: project.id,
        title: `Cell ${cellIndex} ${cell.setting}/${cell.status}`,
      });
      await issuesService.updateIssue(issue.id, { status: cell.status });

      const pr = await prs.linkPullRequest(issue.key, {
        repositoryId: repo.id,
        number: 100 + cellIndex,
        title: `Cell PR ${cellIndex}`,
        url: `https://github.com/acme/api/pull/${100 + cellIndex}`,
        state: 'merged',
      });

      await prs.applyPullRequestMerged(pr.id);

      const [row] = await testDb.select().from(issues).where(eq(issues.id, issue.id));
      expect(row.status, `${cell.setting}/${cell.status}`).toBe(cell.expectedStatus);

      const merged = await prMergedRows(issue.id);
      expect(merged, `${cell.setting}/${cell.status}`).toHaveLength(cell.expectedMergedActivities);
      if (cell.expectedMergedActivities === 1) {
        expect(merged[0].payload).toEqual({ pullRequestId: pr.id, url: pr.url });
      }
    }

    await expect(prs.applyPullRequestMerged(999999)).rejects.toMatchObject({ status: 404 });
  });

  it('applyPullRequestMerged called twice is idempotent: exactly one pr_merged per issue', async () => {
    const session = await setupSession();
    const repo = await createRepoOk(session, { githubFullName: 'acme/api' });
    const issuesService = createIssuesService(testDb);
    const prs = createPullRequestsService(testDb);
    const issue = await createIssueOk(session, { projectId: (await createProjectOk(session)).id, title: 'Idem' });
    await issuesService.updateIssue(issue.id, { status: 'in_progress' });

    const pr = await prs.linkPullRequest(issue.key, {
      repositoryId: repo.id,
      number: 777,
      title: 'Idem PR',
      url: 'https://github.com/acme/api/pull/777',
      state: 'merged',
    });

    await prs.applyPullRequestMerged(pr.id);
    await prs.applyPullRequestMerged(pr.id);

    const [row] = await testDb.select().from(issues).where(eq(issues.id, issue.id));
    expect(row.status).toBe('review');
    const merged = await prMergedRows(issue.id);
    expect(merged).toHaveLength(1);
    expect(merged[0].payload).toEqual({ pullRequestId: pr.id, url: pr.url });
  });

  it('applyPullRequestMerged under onPrMerged=none records pr_merged once without moving status; redelivery idempotent (TB-12)', async () => {
    const session = await setupSession();
    const repo = await createRepoOk(session, { githubFullName: 'acme/api' });
    const issuesService = createIssuesService(testDb);
    const prs = createPullRequestsService(testDb);
    const project = await createProjectOk(session, { onPrMerged: 'none' });
    const issue = await createIssueOk(session, { projectId: project.id, title: 'None rule merge' });
    await issuesService.updateIssue(issue.id, { status: 'in_progress' });

    const pr = await prs.linkPullRequest(issue.key, {
      repositoryId: repo.id,
      number: 779,
      title: 'None rule PR',
      url: 'https://github.com/acme/api/pull/779',
      state: 'merged',
      branch: 'IS-1-none-rule',
    });

    await prs.applyPullRequestMerged(pr.id);
    await prs.applyPullRequestMerged(pr.id);

    const [row] = await testDb.select().from(issues).where(eq(issues.id, issue.id));
    expect(row.status).toBe('in_progress');
    const merged = await prMergedRows(issue.id);
    expect(merged).toHaveLength(1);
    expect(merged[0].payload).toEqual({ pullRequestId: pr.id, url: pr.url });
  });

  it('applyPullRequestMerged under none records pr_merged only for transition-eligible issues, not mere mentions (TB-12/TB-10)', async () => {
    const session = await setupSession();
    const repo = await createRepoOk(session, { githubFullName: 'acme/api' });
    const issuesService = createIssuesService(testDb);
    const prs = createPullRequestsService(testDb);
    const project = await createProjectOk(session, { onPrMerged: 'none' });
    const branchIssue = await createIssueOk(session, { projectId: project.id, title: 'Branch issue' });
    const mentioned = await createIssueOk(session, { projectId: project.id, title: 'Body-only mention' });
    await issuesService.updateIssue(branchIssue.id, { status: 'in_progress' });
    await issuesService.updateIssue(mentioned.id, { status: 'in_progress' });

    const pr = await prs.linkPullRequest(branchIssue.key, {
      repositoryId: repo.id,
      number: 888,
      title: 'Shared PR',
      url: 'https://github.com/acme/api/pull/888',
      state: 'merged',
      branch: 'IS-1-shared',
    });
    const samePr = await prs.linkPullRequest(mentioned.key, {
      repositoryId: repo.id,
      number: 888,
      title: 'Shared PR',
      url: 'https://github.com/acme/api/pull/888',
      state: 'merged',
      branch: 'IS-1-shared',
    });
    expect(samePr.id).toBe(pr.id);
    expect(await linkRows()).toHaveLength(2);

    // The webhook passes only the branch/closing keys as transition-eligible;
    // the plain mention stays linked but gets no pr_merged and no move.
    await prs.applyPullRequestMerged(pr.id, [branchIssue.key]);
    await prs.applyPullRequestMerged(pr.id, [branchIssue.key]);

    const [branchRow] = await testDb.select().from(issues).where(eq(issues.id, branchIssue.id));
    const [mentionedRow] = await testDb.select().from(issues).where(eq(issues.id, mentioned.id));
    expect(branchRow.status).toBe('in_progress');
    expect(await prMergedRows(branchIssue.id)).toHaveLength(1);
    expect(mentionedRow.status).toBe('in_progress');
    expect(await prMergedRows(mentioned.id)).toHaveLength(0);
  });

  it('applyPullRequestMerged with transition keys under review leaves mere mentions untouched (TB-10 semantics preserved)', async () => {
    const session = await setupSession();
    const repo = await createRepoOk(session, { githubFullName: 'acme/api' });
    const issuesService = createIssuesService(testDb);
    const prs = createPullRequestsService(testDb);
    const project = await createProjectOk(session);
    const branchIssue = await createIssueOk(session, { projectId: project.id, title: 'Branch issue' });
    const mentioned = await createIssueOk(session, { projectId: project.id, title: 'Body-only mention' });
    await issuesService.updateIssue(branchIssue.id, { status: 'in_progress' });
    await issuesService.updateIssue(mentioned.id, { status: 'in_progress' });

    const pr = await prs.linkPullRequest(branchIssue.key, {
      repositoryId: repo.id,
      number: 889,
      title: 'Shared PR',
      url: 'https://github.com/acme/api/pull/889',
      state: 'merged',
      branch: 'IS-1-shared',
    });
    await prs.linkPullRequest(mentioned.key, {
      repositoryId: repo.id,
      number: 889,
      title: 'Shared PR',
      url: 'https://github.com/acme/api/pull/889',
      state: 'merged',
      branch: 'IS-1-shared',
    });

    await prs.applyPullRequestMerged(pr.id, [branchIssue.key]);

    const [branchRow] = await testDb.select().from(issues).where(eq(issues.id, branchIssue.id));
    const [mentionedRow] = await testDb.select().from(issues).where(eq(issues.id, mentioned.id));
    expect(branchRow.status).toBe('review');
    expect(await prMergedRows(branchIssue.id)).toHaveLength(1);
    expect(mentionedRow.status).toBe('in_progress');
    expect(await prMergedRows(mentioned.id)).toHaveLength(0);

    // A later unfiltered call (explicit manual links) still applies to the
    // mentioned issue, proving the filter — not the link — held it back.
    await prs.applyPullRequestMerged(pr.id);
    const [mentionedAfter] = await testDb
      .select()
      .from(issues)
      .where(eq(issues.id, mentioned.id));
    expect(mentionedAfter.status).toBe('review');
    expect(await prMergedRows(mentioned.id)).toHaveLength(1);
    expect(await prMergedRows(branchIssue.id)).toHaveLength(1);
  });

  it('applyPullRequestMerged verifies stored merged state: open/closed PRs are a no-op (1E)', async () => {
    const session = await setupSession();
    const repo = await createRepoOk(session, { githubFullName: 'acme/api' });
    const issuesService = createIssuesService(testDb);
    const prs = createPullRequestsService(testDb);
    const issue = await createIssueOk(session, {
      projectId: (await createProjectOk(session)).id,
      title: 'Not merged yet',
    });
    await issuesService.updateIssue(issue.id, { status: 'in_progress' });

    const openPr = await prs.linkPullRequest(issue.key, {
      repositoryId: repo.id,
      number: 901,
      title: 'Still open',
      url: 'https://github.com/acme/api/pull/901',
      state: 'open',
      branch: 'IS-1-still-open',
    });
    await prs.applyPullRequestMerged(openPr.id, ['IS-1']);
    let [row] = await testDb.select().from(issues).where(eq(issues.id, issue.id));
    expect(row.status).toBe('in_progress');
    expect(await prMergedRows(issue.id)).toHaveLength(0);

    const closedPr = await prs.linkPullRequest(issue.key, {
      repositoryId: repo.id,
      number: 902,
      title: 'Closed unmerged',
      url: 'https://github.com/acme/api/pull/902',
      state: 'closed',
      branch: 'IS-1-still-open',
    });
    await prs.applyPullRequestMerged(closedPr.id, ['IS-1']);
    [row] = await testDb.select().from(issues).where(eq(issues.id, issue.id));
    expect(row.status).toBe('in_progress');
    expect(await prMergedRows(issue.id)).toHaveLength(0);
  });

  it('upsertGithubPullRequest never downgrades a merged PR on late open data; merged redelivery still updates and recovers apply (1E)', async () => {
    const session = await setupSession();
    const repo = await createRepoOk(session, { githubFullName: 'acme/api' });
    const issuesService = createIssuesService(testDb);
    const prs = createPullRequestsService(testDb);
    const issue = await createIssueOk(session, {
      projectId: (await createProjectOk(session)).id,
      title: 'Sticky merged',
    });
    await issuesService.updateIssue(issue.id, { status: 'in_progress' });

    const merged = await prs.upsertGithubPullRequest({
      repositoryId: repo.id,
      number: 910,
      title: 'Merged title',
      url: 'https://github.com/acme/api/pull/910',
      state: 'merged',
      branch: 'IS-1-sticky',
      authorLogin: 'dev',
    });
    await prs.linkPullRequest(issue.key, {
      repositoryId: repo.id,
      number: 910,
      title: 'Merged title',
      url: 'https://github.com/acme/api/pull/910',
      state: 'merged',
      branch: 'IS-1-sticky',
    });

    // Late stale open data (e.g. an old synchronize, or late enrichment
    // fetched before the merge landed) must not revert the stored PR.
    const stale = await prs.upsertGithubPullRequest({
      repositoryId: repo.id,
      number: 910,
      title: 'Stale open title',
      url: 'https://github.com/acme/api/pull/910',
      state: 'open',
      branch: 'IS-1-sticky',
      authorLogin: 'dev',
    });
    expect(stale.id).toBe(merged.id);
    expect(stale.state).toBe('merged');
    expect(stale.title).toBe('Merged title');

    // Sequential replay recovery: a merged redelivery after the upsert
    // above (as if a crash hit between upsert and apply) still applies
    // the rule exactly once.
    await prs.applyPullRequestMerged(merged.id, ['IS-1']);
    await prs.applyPullRequestMerged(merged.id, ['IS-1']);
    const [row] = await testDb.select().from(issues).where(eq(issues.id, issue.id));
    expect(row.status).toBe('review');
    expect(await prMergedRows(issue.id)).toHaveLength(1);
  });

  it('distinct merged PRs for one issue remain distinct pr_merged records (1E)', async () => {
    const session = await setupSession();
    const repo = await createRepoOk(session, { githubFullName: 'acme/api' });
    const issuesService = createIssuesService(testDb);
    const prs = createPullRequestsService(testDb);
    const issue = await createIssueOk(session, {
      projectId: (await createProjectOk(session)).id,
      title: 'Two PRs',
    });
    await issuesService.updateIssue(issue.id, { status: 'in_progress' });

    const first = await prs.linkPullRequest(issue.key, {
      repositoryId: repo.id,
      number: 920,
      title: 'First merged',
      url: 'https://github.com/acme/api/pull/920',
      state: 'merged',
    });
    const second = await prs.linkPullRequest(issue.key, {
      repositoryId: repo.id,
      number: 921,
      title: 'Second merged',
      url: 'https://github.com/acme/api/pull/921',
      state: 'merged',
    });
    await prs.applyPullRequestMerged(first.id);
    await prs.applyPullRequestMerged(second.id);
    await prs.applyPullRequestMerged(first.id);
    await prs.applyPullRequestMerged(second.id);

    const merged = await prMergedRows(issue.id);
    expect(merged).toHaveLength(2);
    expect(merged.map((a) => (a.payload as { pullRequestId: number }).pullRequestId).sort()).toEqual(
      [first.id, second.id].sort((a, b) => a - b),
    );
  });

  it('concurrent applyPullRequestMerged for one PR records exactly one pr_merged (1E)', async () => {
    const session = await setupSession();
    const repo = await createRepoOk(session, { githubFullName: 'acme/api' });
    const issuesService = createIssuesService(testDb);
    const prs = createPullRequestsService(testDb);
    const issue = await createIssueOk(session, {
      projectId: (await createProjectOk(session)).id,
      title: 'Concurrent apply',
    });
    await issuesService.updateIssue(issue.id, { status: 'in_progress' });
    const pr = await prs.linkPullRequest(issue.key, {
      repositoryId: repo.id,
      number: 930,
      title: 'Concurrent merged',
      url: 'https://github.com/acme/api/pull/930',
      state: 'merged',
    });

    await Promise.all([
      prs.applyPullRequestMerged(pr.id, ['IS-1']),
      prs.applyPullRequestMerged(pr.id, ['IS-1']),
      prs.applyPullRequestMerged(pr.id, ['IS-1']),
    ]);

    const [row] = await testDb.select().from(issues).where(eq(issues.id, issue.id));
    expect(row.status).toBe('review');
    expect(await prMergedRows(issue.id)).toHaveLength(1);
  });

  it('completeIssue with a GitHub URL links first, then writes the summary comment exactly once', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const repo = await createRepoOk(session, { githubFullName: 'acme/api' });
    const issue = await createIssueOk(session, { projectId: project.id, title: 'Completable' });
    expect(repo.id).toEqual(expect.any(Number));

    const issuesService = createIssuesService(testDb);
    const completed = await issuesService.completeIssue('IS-1', {
      summary: 'Shipped it',
      pullRequestUrls: ['https://github.com/acme/api/pull/7'],
    });
    expect(completed.pullRequests).toHaveLength(1);
    expect(completed.pullRequests[0].number).toBe(7);
    expect(completed.pullRequests[0].repositoryId).toBe(repo.id);

    const agentComments = completed.timeline.filter(
      (t) => t.kind === 'comment' && t.comment.authorKind === 'agent',
    );
    expect(agentComments).toHaveLength(1);
    expect(agentComments[0].kind === 'comment' && agentComments[0].comment.bodyMd).toBe('Shipped it');
    expect(await prLinkedRows(issue.id)).toHaveLength(1);
    expect(
      await testDb.select().from(comments).where(eq(comments.issueId, issue.id)),
    ).toHaveLength(1);
  });

  it('failed link in completeIssue leaves no summary comment; retry after registering the repo succeeds once', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const issue = await createIssueOk(session, { projectId: project.id, title: 'Retryable' });

    const issuesService = createIssuesService(testDb);
    const attempt = issuesService.completeIssue('IS-1', {
      summary: 'Shipped it',
      pullRequestUrls: ['https://github.com/acme/api/pull/7'],
    });
    await expect(attempt).rejects.toMatchObject({ status: 422 });

    expect(
      await testDb.select().from(comments).where(eq(comments.issueId, issue.id)),
    ).toHaveLength(0);
    expect(await testDb.select().from(pullRequests)).toHaveLength(0);
    expect(await prLinkedRows(issue.id)).toHaveLength(0);

    const repo = await createRepoOk(session, { githubFullName: 'acme/api' });
    const completed = await issuesService.completeIssue('IS-1', {
      summary: 'Shipped it',
      pullRequestUrls: ['https://github.com/acme/api/pull/7'],
    });
    expect(completed.pullRequests).toHaveLength(1);
    expect(completed.pullRequests[0].repositoryId).toBe(repo.id);
    expect(
      await testDb.select().from(comments).where(eq(comments.issueId, issue.id)),
    ).toHaveLength(1);
    expect(await prLinkedRows(issue.id)).toHaveLength(1);
  });

  it('manual link with linked repo enriches from GitHub API (title/state/branch/author)', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const repo = await createRepoOk(session, { githubFullName: 'acme/api' });
    const issue = await createIssueOk(session, { projectId: project.id, title: 'Enrich me' });

    const fake = makeFakeGithubClient();
    const prs = createPullRequestsService(testDb, { githubClient: fake.client });
    const pr = await prs.linkPullRequestByUrl('IS-1', {
      url: 'https://github.com/acme/api/pull/42',
    });

    expect(fake.calls).toEqual([{ fullName: 'acme/api', number: 42 }]);
    expect(pr).toMatchObject({
      repositoryId: repo.id,
      number: 42,
      title: 'Real PR title',
      state: 'open',
      branch: 'IS-1-real-branch',
      authorLogin: 'dev',
      url: 'https://github.com/acme/api/pull/42',
    });

    const rows = await testDb.select().from(pullRequests);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      title: 'Real PR title',
      state: 'open',
      branch: 'IS-1-real-branch',
      authorLogin: 'dev',
    });
    expect(await linkRows()).toEqual([{ issueId: issue.id, pullRequestId: pr.id }]);
    expect(await prLinkedRows(issue.id)).toHaveLength(1);
  });

  it('GitHub fetch throwing keeps the manual row as-is (title=null, state=open) and the link succeeds', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const repo = await createRepoOk(session, { githubFullName: 'acme/api' });
    const issue = await createIssueOk(session, { projectId: project.id, title: 'Fetch fails' });

    const fake = makeFakeGithubClient(async () => {
      throw new Error('boom');
    });
    const prs = createPullRequestsService(testDb, { githubClient: fake.client });
    const pr = await prs.linkPullRequestByUrl('IS-1', {
      url: 'https://github.com/acme/api/pull/42',
    });

    expect(fake.calls).toEqual([{ fullName: 'acme/api', number: 42 }]);
    expect(pr).toMatchObject({
      repositoryId: repo.id,
      number: 42,
      title: null,
      state: 'open',
      branch: null,
      authorLogin: null,
    });
    expect(await testDb.select().from(pullRequests)).toHaveLength(1);
    expect(await linkRows()).toHaveLength(1);
    expect(await prLinkedRows(issue.id)).toHaveLength(1);
  });

  it('fetch failure on relink keeps a webhook-enriched existing row as-is', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const repo = await createRepoOk(session, { githubFullName: 'acme/api' });
    const issue = await createIssueOk(session, { projectId: project.id, title: 'Keep webhook row' });

    const seeded = await createPullRequestsService(testDb).upsertGithubPullRequest({
      repositoryId: repo.id,
      number: 42,
      title: 'Webhook title',
      url: 'https://github.com/acme/api/pull/42',
      state: 'open',
      branch: 'IS-1-webhook',
      authorLogin: 'webhook-dev',
    });

    const fake = makeFakeGithubClient(async () => {
      throw new Error('boom');
    });
    const prs = createPullRequestsService(testDb, { githubClient: fake.client });
    const pr = await prs.linkPullRequestByUrl('IS-1', {
      url: 'https://github.com/acme/api/pull/42',
    });

    expect(pr.id).toBe(seeded.id);
    expect(pr).toMatchObject({
      title: 'Webhook title',
      state: 'open',
      branch: 'IS-1-webhook',
      authorLogin: 'webhook-dev',
    });
    expect(await testDb.select().from(pullRequests)).toHaveLength(1);
    expect(await prLinkedRows(issue.id)).toHaveLength(1);
  });

  it('fetched merged state is stored but manual link does not apply the merge rule', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const repo = await createRepoOk(session, { githubFullName: 'acme/api' });
    const issue = await createIssueOk(session, { projectId: project.id, title: 'Already merged' });
    await createIssuesService(testDb).updateIssue(issue.id, { status: 'in_progress' });

    const seeded = await createPullRequestsService(testDb).upsertGithubPullRequest({
      repositoryId: repo.id,
      number: 42,
      title: 'Stale title',
      url: 'https://github.com/acme/api/pull/42',
      state: 'open',
      branch: 'stale-branch',
      authorLogin: 'old',
    });

    const fake = makeFakeGithubClient(async () => ({
      title: 'Merged title',
      state: 'merged',
      branch: 'IS-1-merged',
      authorLogin: 'dev',
      htmlUrl: 'https://github.com/acme/api/pull/42',
    }));
    const prs = createPullRequestsService(testDb, { githubClient: fake.client });
    const pr = await prs.linkPullRequestByUrl('IS-1', {
      url: 'https://github.com/acme/api/pull/42',
    });

    expect(pr.id).toBe(seeded.id);
    expect(pr).toMatchObject({
      title: 'Merged title',
      state: 'merged',
      branch: 'IS-1-merged',
      authorLogin: 'dev',
    });
    const [row] = await testDb.select().from(issues).where(eq(issues.id, issue.id));
    expect(row.status).toBe('in_progress');
    expect(await prMergedRows(issue.id)).toHaveLength(0);
    expect(await prLinkedRows(issue.id)).toHaveLength(1);
  });

  it('no GitHub fetch for an unlinked resolved repo or a numberless URL', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    const linkedRepo = await createRepoOk(session, { githubFullName: 'acme/api' });
    const manualRepo = await createRepoOk(session, { name: 'Manual', slug: 'manual' });
    await createIssueOk(session, { projectId: project.id, title: 'Unlinked repo' });
    await createIssueOk(session, { projectId: project.id, title: 'Numberless URL' });

    const fake = makeFakeGithubClient();
    const prs = createPullRequestsService(testDb, { githubClient: fake.client });

    const unlinked = await prs.linkPullRequestByUrl('IS-1', {
      url: 'https://github.com/acme/api/pull/9',
      repositoryId: manualRepo.id,
    });
    expect(unlinked).toMatchObject({ repositoryId: manualRepo.id, number: 9, title: null });

    const numberless = await prs.linkPullRequestByUrl('IS-2', {
      url: 'https://gitlab.example.com/acme/api/-/merge_requests/9',
      repositoryId: linkedRepo.id,
    });
    expect(numberless).toMatchObject({
      repositoryId: linkedRepo.id,
      number: null,
      title: null,
      state: 'open',
    });

    expect(fake.calls).toEqual([]);
  });

  it('route manual link enriches when the app githubClient is injected', async () => {
    const fake = makeFakeGithubClient();
    app = createApp({ db: testDb, githubClient: fake.client });
    const session = await setupSession();
    const project = await createProjectOk(session);
    const repo = await createRepoOk(session, { githubFullName: 'acme/api' });
    const issue = await createIssueOk(session, { projectId: project.id, title: 'Via route enrich' });

    const res = await app.request(`/api/v1/issues/${issue.id}/pull-requests`, {
      method: 'POST',
      headers: authHeaders(session),
      body: JSON.stringify({ url: 'https://github.com/acme/api/pull/5' }),
    });
    expect(res.status).toBe(201);
    const pr = await res.json();
    expect(pr).toMatchObject({
      repositoryId: repo.id,
      number: 5,
      title: 'Real PR title',
      state: 'open',
      branch: 'IS-1-real-branch',
      authorLogin: 'dev',
    });
    expect(fake.calls).toEqual([{ fullName: 'acme/api', number: 5 }]);
    expect(await prLinkedRows(issue.id)).toHaveLength(1);
  });

  it('completeIssue enriches the linked PR via the injected githubClient', async () => {
    const session = await setupSession();
    const project = await createProjectOk(session);
    await createRepoOk(session, { githubFullName: 'acme/api' });
    const issue = await createIssueOk(session, { projectId: project.id, title: 'Complete enrich' });

    const fake = makeFakeGithubClient();
    const issuesService = createIssuesService(testDb, { githubClient: fake.client });
    const completed = await issuesService.completeIssue('IS-1', {
      summary: 'Shipped it',
      pullRequestUrls: ['https://github.com/acme/api/pull/7'],
    });

    expect(fake.calls).toEqual([{ fullName: 'acme/api', number: 7 }]);
    expect(completed.pullRequests).toHaveLength(1);
    expect(completed.pullRequests[0]).toMatchObject({
      number: 7,
      title: 'Real PR title',
      branch: 'IS-1-real-branch',
      authorLogin: 'dev',
    });
    expect(await prLinkedRows(issue.id)).toHaveLength(1);
  });
});
