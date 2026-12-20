import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { eq, asc } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import {
  activities,
  issues,
  issuePullRequests,
  issueQuestions,
  pullRequestMergeObservations,
  pullRequests,
} from '../../src/server/db/schema.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createProjectsService } from '../../src/server/services/projects.js';
import { createRepositoriesService } from '../../src/server/services/repositories.js';
import type { IssueStatus, OnPrMerged } from '../../src/shared/contracts.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';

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

function sign(raw: string, secret: string = SECRET): string {
  return (
    'sha256=' +
    createHmac('sha256', secret).update(Buffer.from(raw, 'utf8')).digest('hex')
  );
}

interface PostOptions {
  event?: string;
  signature?: string | null;
  targetApp?: App;
}

async function postWebhook(raw: string, opts: PostOptions = {}): Promise<Response> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-github-event': opts.event ?? 'pull_request',
  };
  const signature = opts.signature === undefined ? sign(raw) : opts.signature;
  if (signature !== null) headers['x-hub-signature-256'] = signature;
  return (opts.targetApp ?? app).request('/webhooks/github', {
    method: 'POST',
    headers,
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

async function seedProjectAndRepo(onPrMerged?: OnPrMerged) {
  const project = await createProjectsService(testDb).createProject({
    name: 'Infra',
    slug: 'infra',
    keyPrefix: 'IS',
    ...(onPrMerged ? { onPrMerged } : {}),
  });
  const repo = await createRepositoriesService(testDb).createRepository({
    name: 'api',
    slug: 'api',
    githubRepoId: GITHUB_REPO_ID,
    githubFullName: 'acme/api',
  });
  return { project, repo };
}

async function seedIssue15(
  projectId: number,
  status?: IssueStatus,
): Promise<{ id: number; key: string }> {
  const issuesService = createIssuesService(testDb);
  let last: { id: number; key: string } | undefined;
  for (let i = 1; i <= 15; i += 1) {
    const issue = await insertUnqueuedIssue(testDb, {
      projectId,
      title: `Issue ${i}`,
    });
    last = { id: issue.id, key: issue.key };
  }
  if (!last) throw new Error('unreachable');
  expect(last.key).toBe('IS-15');
  if (status) await issuesService.updateIssue(last.id, { status });
  return last;
}

/** Seeded after seedIssue15, so the project counter yields IS-16. */
async function seedIssue16(projectId: number): Promise<{ id: number; key: string }> {
  const issue = await insertUnqueuedIssue(testDb, {
    projectId,
    title: 'Issue 16',
  });
  expect(issue.key).toBe('IS-16');
  return { id: issue.id, key: issue.key };
}

async function activityRows(issueId: number) {
  return testDb
    .select()
    .from(activities)
    .where(eq(activities.issueId, issueId))
    .orderBy(asc(activities.id));
}

async function rowsOfKind(issueId: number, kind: string) {
  return (await activityRows(issueId)).filter((a) => a.kind === kind);
}

async function issueStatus(issueId: number): Promise<string> {
  const [row] = await testDb.select().from(issues).where(eq(issues.id, issueId));
  return row.status;
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('POST /webhooks/github (pull_request)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb, githubWebhookSecret: SECRET });
  });

  it('bad or missing signature → 401 and no PR row; tampered body → 401', async () => {
    const { project } = await seedProjectAndRepo();
    await seedIssue15(project.id);

    const wrongSecret = await postWebhook(PR_OPENED_RAW, {
      signature: sign(PR_OPENED_RAW, 'wrong-secret'),
    });
    expect(wrongSecret.status).toBe(401);

    const missing = await postWebhook(PR_OPENED_RAW, { signature: null });
    expect(missing.status).toBe(401);

    const tampered = variant(PR_OPENED_RAW, (p) => {
      p.pull_request.title = 'Tampered (IS-15)';
    });
    const tamperedRes = await postWebhook(tampered, {
      signature: sign(PR_OPENED_RAW),
    });
    expect(tamperedRes.status).toBe(401);

    expect(await testDb.select().from(pullRequests)).toHaveLength(0);
    expect(await testDb.select().from(issuePullRequests)).toHaveLength(0);
  });

  it('unconfigured webhook secret (undefined or empty) fails closed → 401', async () => {
    const { project } = await seedProjectAndRepo();
    await seedIssue15(project.id);

    for (const deps of [
      { db: testDb },
      { db: testDb, githubWebhookSecret: '' },
    ] as const) {
      const unconfigured = createApp(deps);
      const res = await postWebhook(PR_OPENED_RAW, { targetApp: unconfigured });
      expect(res.status).toBe(401);
    }

    expect(await testDb.select().from(pullRequests)).toHaveLength(0);
  });

  it('valid opened → PR row + link to IS-15 + one pr_linked', async () => {
    const { project, repo } = await seedProjectAndRepo();
    const issue = await seedIssue15(project.id);

    const res = await postWebhook(PR_OPENED_RAW);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    const rows = await testDb.select().from(pullRequests);
    expect(rows).toHaveLength(1);
    const [pr] = rows;
    expect(pr.repositoryId).toBe(repo.id);
    expect(pr.number).toBe(42);
    expect(pr.title).toBe('Fix auth (IS-15)');
    expect(pr.url).toBe('https://github.com/acme/api/pull/42');
    expect(pr.state).toBe('open');
    expect(pr.branch).toBe('IS-15-fix-auth');
    expect(pr.authorLogin).toBe('dev');

    expect(await testDb.select().from(issuePullRequests)).toEqual([
      { issueId: issue.id, pullRequestId: pr.id },
    ]);
    const linked = await rowsOfKind(issue.id, 'pr_linked');
    expect(linked).toHaveLength(1);
    expect(linked[0].payload).toEqual({ pullRequestId: pr.id, url: pr.url });
  });

  it('same opened payload delivered twice → still one PR row/link/activity', async () => {
    const { project } = await seedProjectAndRepo();
    const issue = await seedIssue15(project.id);

    expect((await postWebhook(PR_OPENED_RAW)).status).toBe(200);
    expect((await postWebhook(PR_OPENED_RAW)).status).toBe(200);

    expect(await testDb.select().from(pullRequests)).toHaveLength(1);
    expect(await testDb.select().from(issuePullRequests)).toHaveLength(1);
    expect(await rowsOfKind(issue.id, 'pr_linked')).toHaveLength(1);
  });

  it('opened with no key anywhere → PR row, no links', async () => {
    const { project } = await seedProjectAndRepo();
    const issue = await seedIssue15(project.id);

    const raw = variant(PR_OPENED_RAW, (p) => {
      p.pull_request.title = 'Fix the session check';
      p.pull_request.body = 'Tightens session validation.';
      p.pull_request.head.ref = 'fix-session-check';
    });
    const res = await postWebhook(raw);
    expect(res.status).toBe(200);

    const rows = await testDb.select().from(pullRequests);
    expect(rows).toHaveLength(1);
    expect(rows[0].state).toBe('open');
    expect(rows[0].branch).toBe('fix-session-check');
    expect(await testDb.select().from(issuePullRequests)).toHaveLength(0);
    expect(await rowsOfKind(issue.id, 'pr_linked')).toHaveLength(0);
  });

  it('merged (default project) → PR merged, status unchanged, one pr_merged', async () => {
    const { project } = await seedProjectAndRepo();
    const issue = await seedIssue15(project.id, 'in_progress');

    expect((await postWebhook(PR_OPENED_RAW)).status).toBe(200);
    expect(await issueStatus(issue.id)).toBe('in_progress');

    const res = await postWebhook(PR_MERGED_RAW);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    const [pr] = await testDb.select().from(pullRequests);
    expect(pr.state).toBe('merged');
    expect(await issueStatus(issue.id)).toBe('in_progress');

    const merged = await rowsOfKind(issue.id, 'pr_merged');
    expect(merged).toHaveLength(1);
    expect(merged[0].payload).toEqual({ pullRequestId: pr.id, url: pr.url });
    expect(await rowsOfKind(issue.id, 'pr_linked')).toHaveLength(1);
  });

  it("merged with project on_pr_merged='done' → managed status unchanged", async () => {
    const { project } = await seedProjectAndRepo('done');
    const issue = await seedIssue15(project.id, 'in_progress');

    expect((await postWebhook(PR_OPENED_RAW)).status).toBe(200);
    expect((await postWebhook(PR_MERGED_RAW)).status).toBe(200);

    const [pr] = await testDb.select().from(pullRequests);
    expect(pr.state).toBe('merged');
    expect(await issueStatus(issue.id)).toBe('in_progress');
    expect(await rowsOfKind(issue.id, 'pr_merged')).toHaveLength(1);
  });

  it('cancelled issue is untouched by merge', async () => {
    const { project } = await seedProjectAndRepo();
    const issue = await seedIssue15(project.id, 'cancelled');

    expect((await postWebhook(PR_OPENED_RAW)).status).toBe(200);
    expect((await postWebhook(PR_MERGED_RAW)).status).toBe(200);

    const [pr] = await testDb.select().from(pullRequests);
    expect(pr.state).toBe('merged');
    expect(await issueStatus(issue.id)).toBe('cancelled');
    expect(await rowsOfKind(issue.id, 'pr_merged')).toHaveLength(0);
  });

  it('lifecycle: managed merge leaves leftover claim stamps in place', async () => {
    const { project } = await seedProjectAndRepo();
    const issue = await seedIssue15(project.id, 'in_progress');
    const stamp = new Date('2026-01-01T00:00:00.000Z');
    await testDb
      .update(issues)
      .set({ assigneeKind: 'agent', claimedAt: stamp, heartbeatAt: stamp })
      .where(eq(issues.id, issue.id));

    expect((await postWebhook(PR_OPENED_RAW)).status).toBe(200);
    expect((await postWebhook(PR_MERGED_RAW)).status).toBe(200);

    const [row] = await testDb.select().from(issues).where(eq(issues.id, issue.id));
    expect(row).toMatchObject({ status: 'in_progress', claimedAt: stamp, heartbeatAt: stamp });
  });

  it('lifecycle: merged while blocked withdraws the open question (no fabricated answer)', async () => {
    const { project } = await seedProjectAndRepo();
    const issue = await seedIssue15(project.id, 'blocked');
    const [question] = await testDb
      .insert(issueQuestions)
      .values({ issueId: issue.id, authorKind: 'agent', questionMd: 'Which format?' })
      .returning();

    expect((await postWebhook(PR_OPENED_RAW)).status).toBe(200);
    expect((await postWebhook(PR_MERGED_RAW)).status).toBe(200);

    const [row] = await testDb.select().from(issues).where(eq(issues.id, issue.id));
    expect(row.status).toBe('blocked');
    const [after] = await testDb
      .select()
      .from(issueQuestions)
      .where(eq(issueQuestions.id, question.id));
    expect(after).toMatchObject({ status: 'open', answerMd: null, answeredAt: null });
    const ctx = await createIssuesService(testDb).getIssueContext('IS-15');
    expect(ctx.pendingQuestion?.id).toBe(question.id);
    expect(ctx.lastAnsweredQuestion).toBeNull();
  });

  it('merged as the first delivery links first, then applies the merge rule', async () => {
    const { project } = await seedProjectAndRepo();
    const issue = await seedIssue15(project.id, 'in_progress');

    expect((await postWebhook(PR_MERGED_RAW)).status).toBe(200);

    const [pr] = await testDb.select().from(pullRequests);
    expect(pr.state).toBe('merged');
    expect(await testDb.select().from(issuePullRequests)).toEqual([
      { issueId: issue.id, pullRequestId: pr.id },
    ]);
    expect(await issueStatus(issue.id)).toBe('in_progress');
    expect(await rowsOfKind(issue.id, 'pr_linked')).toHaveLength(1);
    expect(await rowsOfKind(issue.id, 'pr_merged')).toHaveLength(1);
  });

  it('duplicate merged delivery → exactly one pr_merged activity, status applied once', async () => {
    const { project } = await seedProjectAndRepo();
    const issue = await seedIssue15(project.id, 'in_progress');

    expect((await postWebhook(PR_OPENED_RAW)).status).toBe(200);
    expect((await postWebhook(PR_MERGED_RAW)).status).toBe(200);
    expect((await postWebhook(PR_MERGED_RAW)).status).toBe(200);

    expect(await testDb.select().from(pullRequests)).toHaveLength(1);
    expect(await issueStatus(issue.id)).toBe('in_progress');
    expect(await rowsOfKind(issue.id, 'pr_merged')).toHaveLength(1);
    expect(await rowsOfKind(issue.id, 'pr_linked')).toHaveLength(1);
  });

  it('non-pull_request event, other action, and unknown repository → 204 ignore, no row', async () => {
    const { project } = await seedProjectAndRepo();
    await seedIssue15(project.id);

    const otherEvent = await postWebhook(PR_OPENED_RAW, { event: 'push' });
    expect(otherEvent.status).toBe(204);

    const edited = variant(PR_OPENED_RAW, (p) => {
      p.action = 'edited';
    });
    expect((await postWebhook(edited)).status).toBe(204);

    const unknownRepo = variant(PR_OPENED_RAW, (p) => {
      p.repository.id = 999999;
    });
    expect((await postWebhook(unknownRepo)).status).toBe(204);

    expect(await testDb.select().from(pullRequests)).toHaveLength(0);
    expect(await testDb.select().from(issuePullRequests)).toHaveLength(0);
  });

  it('synchronize updates the same PR row without duplicating link/activity', async () => {
    const { project } = await seedProjectAndRepo();
    const issue = await seedIssue15(project.id);

    expect((await postWebhook(PR_OPENED_RAW)).status).toBe(200);
    const sync = variant(PR_OPENED_RAW, (p) => {
      p.action = 'synchronize';
      p.pull_request.title = 'Fix auth (IS-15), take 2';
    });
    expect((await postWebhook(sync)).status).toBe(200);

    const rows = await testDb.select().from(pullRequests);
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe('Fix auth (IS-15), take 2');
    expect(rows[0].state).toBe('open');
    expect(await testDb.select().from(issuePullRequests)).toHaveLength(1);
    expect(await rowsOfKind(issue.id, 'pr_linked')).toHaveLength(1);
  });

  it('oversized body (>5 MiB cap) → 413 whether correctly signed or unsigned', async () => {
    const oversized = 'x'.repeat(5 * 1024 * 1024 + 1);
    expect((await postWebhook(oversized)).status).toBe(413);
    expect((await postWebhook(oversized, { signature: null })).status).toBe(413);
    expect(await testDb.select().from(pullRequests)).toHaveLength(0);
  });

  it('merged PR transitions the branch issue but not a body-only follow-up mention (TB-10)', async () => {
    const { project } = await seedProjectAndRepo();
    const issue15 = await seedIssue15(project.id, 'in_progress');
    const issue16 = await seedIssue16(project.id);

    const body =
      'Fixes IS-15 by tightening the session check. Follow-up filed as IS-16.';
    const opened = variant(PR_OPENED_RAW, (p) => {
      p.pull_request.body = body;
    });
    const merged = variant(PR_MERGED_RAW, (p) => {
      p.pull_request.body = body;
    });

    expect((await postWebhook(opened)).status).toBe(200);
    // Both keys link for visibility at open; neither has moved yet.
    expect(await testDb.select().from(issuePullRequests)).toHaveLength(2);
    expect(await issueStatus(issue15.id)).toBe('in_progress');
    expect(await issueStatus(issue16.id)).toBe('backlog');

    expect((await postWebhook(merged)).status).toBe(200);

    const [pr] = await testDb.select().from(pullRequests);
    expect(pr.state).toBe('merged');
    // Branch-named IS-15 records the merge; managed completion is delivery acceptance.
    expect(await issueStatus(issue15.id)).toBe('in_progress');
    expect(await rowsOfKind(issue15.id, 'pr_merged')).toHaveLength(1);
    // ...while the body-only follow-up mention IS-16 stays linked but put.
    expect(await issueStatus(issue16.id)).toBe('backlog');
    expect(await rowsOfKind(issue16.id, 'pr_linked')).toHaveLength(1);
    expect(await rowsOfKind(issue16.id, 'pr_merged')).toHaveLength(0);

    const links = await testDb.select().from(issuePullRequests);
    expect(links.map((l) => l.issueId).sort((a, b) => a - b)).toEqual([
      issue15.id,
      issue16.id,
    ]);
    expect(links.every((l) => l.pullRequestId === pr.id)).toBe(true);
  });

  it("merged with on_pr_merged='none' → branch issue status unchanged but pr_merged recorded once; mere mention gets none (TB-12)", async () => {
    const { project } = await seedProjectAndRepo('none');
    const issue15 = await seedIssue15(project.id, 'in_progress');
    const issue16 = await seedIssue16(project.id);
    await createIssuesService(testDb).updateIssue(issue16.id, { status: 'in_progress' });

    const applyPayload = (raw: string) =>
      variant(raw, (p) => {
        p.pull_request.title = 'Fix the session check';
        p.pull_request.body = 'Follow-up filed as IS-16.';
        p.pull_request.head.ref = 'IS-15-fix-auth';
      });

    expect((await postWebhook(applyPayload(PR_OPENED_RAW))).status).toBe(200);
    // Both keys link for visibility at open.
    expect(await testDb.select().from(issuePullRequests)).toHaveLength(2);

    expect((await postWebhook(applyPayload(PR_MERGED_RAW))).status).toBe(200);
    // Redelivery must not duplicate the activity.
    expect((await postWebhook(applyPayload(PR_MERGED_RAW))).status).toBe(200);

    const [pr] = await testDb.select().from(pullRequests);
    expect(pr.state).toBe('merged');

    // `none` must not move status, but the merge is still visible.
    expect(await issueStatus(issue15.id)).toBe('in_progress');
    const merged = await rowsOfKind(issue15.id, 'pr_merged');
    expect(merged).toHaveLength(1);
    expect(merged[0].payload).toEqual({ pullRequestId: pr.id, url: pr.url });

    // A plain body mention links but is not transition-eligible: no move,
    // no pr_merged (TB-10 semantics preserved).
    expect(await issueStatus(issue16.id)).toBe('in_progress');
    expect(await rowsOfKind(issue16.id, 'pr_linked')).toHaveLength(1);
    expect(await rowsOfKind(issue16.id, 'pr_merged')).toHaveLength(0);
  });

  it("merged with on_pr_merged='none' → closing-reference issue records pr_merged without moving (TB-12)", async () => {
    const { project } = await seedProjectAndRepo('none');
    const issue15 = await seedIssue15(project.id, 'in_progress');

    const applyPayload = (raw: string) =>
      variant(raw, (p) => {
        p.pull_request.title = 'Fix the session check';
        p.pull_request.body = 'Fixes IS-15 by tightening the session check.';
        p.pull_request.head.ref = 'fix-session-check';
      });

    expect((await postWebhook(applyPayload(PR_OPENED_RAW))).status).toBe(200);
    expect((await postWebhook(applyPayload(PR_MERGED_RAW))).status).toBe(200);

    expect(await issueStatus(issue15.id)).toBe('in_progress');
    expect(await rowsOfKind(issue15.id, 'pr_merged')).toHaveLength(1);
  });

  it('closing reference transitions without a branch key; plain title mention only links (TB-10)', async () => {
    const { project } = await seedProjectAndRepo();
    const issue15 = await seedIssue15(project.id, 'in_progress');
    const issue16 = await seedIssue16(project.id);
    await createIssuesService(testDb).updateIssue(issue16.id, {
      status: 'in_progress',
    });

    const applyPayload = (raw: string) =>
      variant(raw, (p) => {
        p.pull_request.title = 'Fix the session check (IS-15)';
        p.pull_request.body = 'Resolves IS-16.';
        p.pull_request.head.ref = 'fix-session-check';
      });

    expect((await postWebhook(applyPayload(PR_OPENED_RAW))).status).toBe(200);
    expect((await postWebhook(applyPayload(PR_MERGED_RAW))).status).toBe(200);

    // Title/body linking is kept: both issues are linked to the PR.
    expect(await testDb.select().from(issuePullRequests)).toHaveLength(2);
    expect(await rowsOfKind(issue15.id, 'pr_linked')).toHaveLength(1);
    expect(await rowsOfKind(issue16.id, 'pr_linked')).toHaveLength(1);

    // Only the closing reference records pr_merged; the plain title mention does not.
    expect(await issueStatus(issue16.id)).toBe('in_progress');
    expect(await rowsOfKind(issue16.id, 'pr_merged')).toHaveLength(1);
    expect(await issueStatus(issue15.id)).toBe('in_progress');
    expect(await rowsOfKind(issue15.id, 'pr_merged')).toHaveLength(0);
  });

  it('closed without merge → PR closed, issue status untouched, no pr_merged', async () => {
    const { project } = await seedProjectAndRepo();
    const issue = await seedIssue15(project.id, 'in_progress');

    expect((await postWebhook(PR_OPENED_RAW)).status).toBe(200);
    const closed = variant(PR_MERGED_RAW, (p) => {
      p.pull_request.merged = false;
    });
    expect((await postWebhook(closed)).status).toBe(200);

    const [pr] = await testDb.select().from(pullRequests);
    expect(pr.state).toBe('closed');
    expect(await issueStatus(issue.id)).toBe('in_progress');
    expect(await rowsOfKind(issue.id, 'pr_merged')).toHaveLength(0);
  });

  it('cross-source regression (1E): title Fixes IS-15 + plain body IS-16 mention transitions only IS-15 on merge', async () => {
    const { project } = await seedProjectAndRepo();
    const issue15 = await seedIssue15(project.id, 'in_progress');
    const issue16 = await seedIssue16(project.id);
    await createIssuesService(testDb).updateIssue(issue16.id, { status: 'in_progress' });

    const applyPayload = (raw: string) =>
      variant(raw, (p) => {
        p.pull_request.title = 'Fixes IS-15';
        p.pull_request.body = 'IS-16 is tracked separately.';
        p.pull_request.head.ref = 'fix-session-check';
      });

    expect((await postWebhook(applyPayload(PR_OPENED_RAW))).status).toBe(200);
    expect(await testDb.select().from(issuePullRequests)).toHaveLength(2);

    expect((await postWebhook(applyPayload(PR_MERGED_RAW))).status).toBe(200);

    expect(await issueStatus(issue15.id)).toBe('in_progress');
    expect(await rowsOfKind(issue15.id, 'pr_merged')).toHaveLength(1);
    // IS-16 is linked for visibility but is not a closing reference.
    expect(await issueStatus(issue16.id)).toBe('in_progress');
    expect(await rowsOfKind(issue16.id, 'pr_linked')).toHaveLength(1);
    expect(await rowsOfKind(issue16.id, 'pr_merged')).toHaveLength(0);
  });

  it('late open/synchronize after merged is ignored: stored PR stays merged, no downgrade, no new links (1E)', async () => {
    const { project } = await seedProjectAndRepo();
    const issue15 = await seedIssue15(project.id, 'in_progress');
    const issue16 = await seedIssue16(project.id);

    expect((await postWebhook(PR_OPENED_RAW)).status).toBe(200);
    expect((await postWebhook(PR_MERGED_RAW)).status).toBe(200);
    expect(await issueStatus(issue15.id)).toBe('in_progress');

    const staleSync = variant(PR_OPENED_RAW, (p) => {
      p.action = 'synchronize';
      p.pull_request.title = 'Fix auth (IS-15), stale take';
      p.pull_request.body = 'Follow-up filed as IS-16.';
      p.pull_request.state = 'open';
      p.pull_request.merged = false;
    });
    expect((await postWebhook(staleSync)).status).toBe(200);

    const rows = await testDb.select().from(pullRequests);
    expect(rows).toHaveLength(1);
    expect(rows[0].state).toBe('merged');
    expect(rows[0].title).toBe('Fix auth (IS-15)');
    expect(await issueStatus(issue15.id)).toBe('in_progress');
    expect(await rowsOfKind(issue15.id, 'pr_merged')).toHaveLength(1);
    expect(await rowsOfKind(issue15.id, 'pr_linked')).toHaveLength(1);
    // The stale payload's new mention must not create a link either.
    expect(await testDb.select().from(issuePullRequests)).toHaveLength(1);
    expect(await rowsOfKind(issue16.id, 'pr_linked')).toHaveLength(0);
    expect(await rowsOfKind(issue16.id, 'pr_merged')).toHaveLength(0);
  });

  it('concurrent identical merged deliveries create one pr_merged and one pr_linked (1E)', async () => {
    const { project } = await seedProjectAndRepo();
    const issue = await seedIssue15(project.id, 'in_progress');

    expect((await postWebhook(PR_OPENED_RAW)).status).toBe(200);
    const results = await Promise.all([
      postWebhook(PR_MERGED_RAW),
      postWebhook(PR_MERGED_RAW),
      postWebhook(PR_MERGED_RAW),
    ]);
    for (const res of results) expect(res.status).toBe(200);

    expect(await testDb.select().from(pullRequests)).toHaveLength(1);
    expect(await testDb.select().from(issuePullRequests)).toHaveLength(1);
    expect(await issueStatus(issue.id)).toBe('in_progress');
    expect(await rowsOfKind(issue.id, 'pr_merged')).toHaveLength(1);
    expect(await rowsOfKind(issue.id, 'pr_linked')).toHaveLength(1);
  });

  it('merged delivery with head.sha stores a verified observation; without one, none (4B)', async () => {
    const { project } = await seedProjectAndRepo();
    await seedIssue15(project.id, 'in_progress');

    // The stock fixture carries no head.sha: legacy merge handling is
    // unaffected, but no observation can be verified from it.
    expect((await postWebhook(PR_MERGED_RAW)).status).toBe(200);
    expect(await testDb.select().from(pullRequestMergeObservations)).toHaveLength(0);

    const withHead = variant(PR_MERGED_RAW, (p) => {
      p.pull_request.head.sha = 'A'.repeat(40);
      p.pull_request.merge_commit_sha = 'b'.repeat(40);
    });
    expect((await postWebhook(withHead)).status).toBe(200);
    const rows = await testDb.select().from(pullRequestMergeObservations);
    expect(rows).toHaveLength(1);
    // Stored lowercased from head.sha — never the merge commit SHA.
    expect(rows[0].headSha).toBe('a'.repeat(40));
    expect(rows[0].observedAt).toBeInstanceOf(Date);

    // Redelivery preserves the first observation wholesale.
    const changedHead = variant(PR_MERGED_RAW, (p) => {
      p.pull_request.head.sha = 'c'.repeat(40);
    });
    expect((await postWebhook(changedHead)).status).toBe(200);
    const after = await testDb.select().from(pullRequestMergeObservations);
    expect(after).toHaveLength(1);
    expect(after[0].headSha).toBe('a'.repeat(40));
    expect(after[0].id).toBe(rows[0].id);
  });

  it('observation is stored even when no issue is linked (4B)', async () => {
    const { project } = await seedProjectAndRepo();
    await seedIssue15(project.id);

    const raw = variant(PR_MERGED_RAW, (p) => {
      p.pull_request.title = 'Unrelated fix';
      p.pull_request.body = 'No keys here.';
      p.pull_request.head.ref = 'unrelated-branch';
      p.pull_request.head.sha = 'd'.repeat(40);
    });
    expect((await postWebhook(raw)).status).toBe(200);

    expect(await testDb.select().from(issuePullRequests)).toHaveLength(0);
    const rows = await testDb.select().from(pullRequestMergeObservations);
    expect(rows).toHaveLength(1);
    expect(rows[0].headSha).toBe('d'.repeat(40));
    const [pr] = await testDb.select().from(pullRequests);
    expect(rows[0].pullRequestId).toBe(pr.id);
  });
});
