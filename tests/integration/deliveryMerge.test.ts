import { createHmac } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { and, asc, eq } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import {
  activities,
  agentRuns,
  apiTokens,
  comments,
  deliveries,
  deliveryArtifacts,
  issues as issuesTable,
  issueQuestions,
  prMergeRuleReceipts,
  projects,
  pullRequestMergeObservations,
  pullRequests,
  repositories,
  users,
  workOrders,
} from '../../src/server/db/schema.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { ApiError } from '../../src/server/lib/errors.js';
import type { GitHubAppClient } from '../../src/server/github/client.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createAutomationsService } from '../../src/server/services/automations.js';
import { createDeliveriesService } from '../../src/server/services/deliveries.js';
import { createInboxService } from '../../src/server/services/inbox.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createProjectsService } from '../../src/server/services/projects.js';
import { createPullRequestsService } from '../../src/server/services/pullRequests.js';
import { createReconcileDeliveryService } from '../../src/server/services/reconcileDelivery.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';
import type {
  DeliverySubmission,
  OnPrMerged,
  WorkOrderSnapshot,
} from '../../src/shared/contracts.js';

const url = process.env.TEST_DATABASE_URL;
const SECRET = 'test-webhook-secret';

const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const HEAD_C = 'c'.repeat(40);
const HEAD_A2 = 'd'.repeat(40);
const MERGE_COMMIT = 'e'.repeat(40);

type App = ReturnType<typeof createApp>;
let app: App;

function sign(raw: string): string {
  return 'sha256=' + createHmac('sha256', SECRET).update(Buffer.from(raw, 'utf8')).digest('hex');
}

interface WebhookSpec {
  repo: typeof repositories.$inferSelect;
  number: number;
  action?: 'opened' | 'reopened' | 'synchronize' | 'closed';
  merged?: boolean;
  headSha?: string;
  mergeCommitSha?: string;
  branch?: string;
  title?: string;
  body?: string;
}

async function deliver(spec: WebhookSpec): Promise<Response> {
  const action = spec.action ?? 'closed';
  const merged = spec.merged ?? action === 'closed';
  const payload = {
    action,
    repository: { id: spec.repo.githubRepoId, full_name: spec.repo.githubFullName },
    pull_request: {
      number: spec.number,
      title: spec.title ?? 'Fix it',
      body: spec.body ?? '',
      html_url: `https://github.com/${spec.repo.githubFullName}/pull/${spec.number}`,
      state: action === 'closed' ? 'closed' : 'open',
      merged,
      merge_commit_sha: spec.mergeCommitSha ?? MERGE_COMMIT,
      head: { ref: spec.branch ?? 'fix-branch', sha: spec.headSha ?? HEAD_A },
      user: { login: 'dev' },
    },
  };
  const raw = JSON.stringify(payload);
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

async function orderRow(orderId: number) {
  const [row] = await testDb.select().from(workOrders).where(eq(workOrders.id, orderId));
  return row;
}

async function issueRow(issueId: number) {
  const [row] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, issueId));
  return row;
}

async function observationRows() {
  return testDb.select().from(pullRequestMergeObservations).orderBy(asc(pullRequestMergeObservations.id));
}

async function prMergedActivities(issueId: number) {
  const rows = await testDb.select().from(activities).where(eq(activities.issueId, issueId));
  return rows.filter((a) => a.kind === 'pr_merged');
}

interface SetupOptions {
  onPrMerged?: OnPrMerged;
  requiresHumanReview?: boolean;
  onlyA?: boolean;
  headA?: string;
  headB?: string;
  checkResults?: Array<'pass' | 'fail' | 'unknown'>;
}

async function setup(opts: SetupOptions = {}) {
  const [project] = await testDb
    .insert(projects)
    .values({
      name: 'Managed',
      slug: 'managed',
      keyPrefix: 'IS',
      executionMode: 'managed',
      onPrMerged: opts.onPrMerged ?? 'done',
    })
    .returning();
  const [repoA] = await testDb
    .insert(repositories)
    .values({ name: 'A', slug: 'repo-a', githubFullName: 'owner/repo-a', githubRepoId: 111_001, defaultBranch: 'main' })
    .returning();
  const [repoB] = await testDb
    .insert(repositories)
    .values({ name: 'B', slug: 'repo-b', githubFullName: 'owner/repo-b', githubRepoId: 222_002, defaultBranch: 'main' })
    .returning();
  const [repoC] = await testDb
    .insert(repositories)
    .values({ name: 'C', slug: 'repo-c', githubFullName: 'owner/repo-c', githubRepoId: 333_003, defaultBranch: 'main' })
    .returning();

  const issuesSvc = createIssuesService(testDb);
  const issue = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Managed task' });
  const [user] = await testDb
    .insert(users)
    .values({ email: `approver-${randomUUID()}@example.com`, passwordHash: 'hash' })
    .returning();

  const requiredArtifactRoles: WorkOrderSnapshot['requiredArtifactRoles'] = [
    { role: 'patch-a', kind: 'pr', repositoryId: repoA!.id },
    ...(opts.onlyA ? [] : [{ role: 'patch-b', kind: 'pr' as const, repositoryId: repoB!.id }]),
    { role: 'report', kind: 'report' },
  ];
  const snapshot: WorkOrderSnapshot = {
    objective: 'Ship A and B',
    description: '',
    criteria: [
      { id: 'c1', text: 'A landed' },
      { id: 'c2', text: 'B landed' },
    ],
    allowedRepositoryIds: [repoA!.id, repoB!.id, repoC!.id],
    requiredCapabilities: [],
    requiredArtifactRoles,
    requiresHumanReview: opts.requiresHumanReview ?? false,
    maxAttempts: 3,
    initialBaseCommits: [],
  };
  const [issueNow] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, issue.id));
  const order = await createWorkOrdersService(testDb).approve(
    issue.id,
    issueNow!.scopeVersion,
    snapshot,
    `user:${user!.id}`,
    randomUUID(),
  );

  const rawToken = `tb_merge-${randomUUID()}`;
  const [token] = await testDb
    .insert(apiTokens)
    .values({ name: 'merge-agent', tokenHash: hashToken(rawToken) })
    .returning();
  const agent = await createAgentsService(testDb).registerAgent({
    tokenId: token!.id,
    displayName: 'Merge Agent',
    kind: 'interactive',
    capacity: 1,
    allowedProjectIds: [project.id],
    allowedRepositoryIds: [repoA!.id, repoB!.id, repoC!.id],
    capabilityLabels: [],
  });
  const [run] = await testDb
    .insert(agentRuns)
    .values({
      orderId: order.id,
      issueId: issue.id,
      agentId: agent.id,
      ownerTokenId: token!.id,
      attempt: 1,
      state: 'running',
      agentDisplayName: 'Merge Agent',
      expiresAt: new Date(Date.now() + 60 * 60_000),
    })
    .returning();
  // Simulate the acquisition winner transaction (order running, issue
  // in_progress) that start_work would have committed for this run.
  await testDb.update(workOrders).set({ state: 'running' }).where(eq(workOrders.id, order.id));
  await testDb
    .update(issuesTable)
    .set({ status: 'in_progress' })
    .where(eq(issuesTable.id, issue.id));

  const results = opts.checkResults ?? ['pass', 'pass'];
  const submission: DeliverySubmission = {
    summary: 'Shipped',
    checks: [
      { criterionId: 'c1', result: results[0]!, evidence: 'e1' },
      { criterionId: 'c2', result: results[1]!, evidence: 'e2' },
    ],
    artifacts: [
      {
        role: 'patch-a',
        kind: 'pr',
        value: 'https://github.com/owner/repo-a/pull/11',
        repositoryId: repoA!.id,
        headSha: opts.headA ?? HEAD_A,
      },
      ...(opts.onlyA
        ? []
        : [
            {
              role: 'patch-b',
              kind: 'pr' as const,
              value: 'https://github.com/owner/repo-b/pull/11',
              repositoryId: repoB!.id,
              headSha: opts.headB ?? HEAD_B,
            },
          ]),
      { role: 'report', kind: 'report', value: 'Report body' },
    ],
  };

  async function submit() {
    return createDeliveriesService(testDb).submit(
      { tokenId: token!.id, tokenName: token!.name },
      { runId: run!.id, requestId: randomUUID() },
      submission,
    );
  }

  return {
    project: project!,
    repoA: repoA!,
    repoB: repoB!,
    repoC: repoC!,
    issue,
    user: user!,
    order,
    token: token!,
    run: run!,
    submission,
    submit,
  };
}

/** Closing-reference merged webhook for repo A pull 11 (classification-eligible). */
async function mergeA(s: Awaited<ReturnType<typeof setup>>, headSha = HEAD_A) {
  const res = await deliver({
    repo: s.repoA,
    number: 11,
    headSha,
    branch: `${s.issue.key}-fix-a`,
    title: `Fixes ${s.issue.key}`,
    body: `Fixes ${s.issue.key} in A.`,
  });
  expect(res.status).toBe(200);
  return res;
}

async function mergeB(s: Awaited<ReturnType<typeof setup>>, headSha = HEAD_B) {
  const res = await deliver({
    repo: s.repoB,
    number: 11,
    headSha,
    branch: `${s.issue.key}-fix-b`,
    title: `Fixes ${s.issue.key}`,
    body: `Fixes ${s.issue.key} in B.`,
  });
  expect(res.status).toBe(200);
  return res;
}

async function expectAccepted(s: Awaited<ReturnType<typeof setup>>) {
  expect(await orderRow(s.order.id)).toMatchObject({ state: 'accepted' });
  expect((await orderRow(s.order.id)).acceptedAt).toBeInstanceOf(Date);
  expect((await issueRow(s.issue.id)).status).toBe('done');
}

async function expectPending(s: Awaited<ReturnType<typeof setup>>) {
  expect((await orderRow(s.order.id)).state).toBe('submitted');
  expect((await issueRow(s.issue.id)).status).toBe('review');
}

describe.skipIf(!url)('delivery merge reconciliation (4B)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb, githubWebhookSecret: SECRET });
  });

  it('replay A,B,submit converges to auto-accept (merges before submit)', async () => {
    const s = await setup();
    await mergeA(s);
    await mergeB(s);
    // Observations exist before any delivery binds the PRs.
    expect(await observationRows()).toHaveLength(2);

    const submitted = await s.submit();
    expect(submitted.issueStatus).toBe('review');
    await expectAccepted(s);
    expect(await prMergedActivities(s.issue.id)).toHaveLength(2);
  });

  it('replay submit,A,B converges (pending after A, accepted after B)', async () => {
    const s = await setup();
    await s.submit();
    await mergeA(s);
    await expectPending(s);
    await mergeB(s);
    await expectAccepted(s);
  });

  it('replay A,submit,A-redelivery,B converges; redelivery alone does not fake B', async () => {
    const s = await setup();
    await mergeA(s);
    await s.submit();
    await expectPending(s);
    await mergeA(s); // redelivery: PR fact already exists, still 1/2
    await expectPending(s);
    expect(await observationRows()).toHaveLength(1);
    await mergeB(s);
    await expectAccepted(s);
    expect(await prMergedActivities(s.issue.id)).toHaveLength(2);
  });

  it('replay B,submit,close-unmerged-A remains pending (closed without merge)', async () => {
    const s = await setup();
    await mergeB(s);
    await s.submit();
    const res = await deliver({
      repo: s.repoA,
      number: 11,
      action: 'closed',
      merged: false,
      headSha: HEAD_A,
      branch: `${s.issue.key}-fix-a`,
      body: `Fixes ${s.issue.key} in A.`,
    });
    expect(res.status).toBe(200);
    await expectPending(s);
    const [prA] = await testDb
      .select()
      .from(pullRequests)
      .where(eq(pullRequests.repositoryId, s.repoA.id));
    expect(prA!.state).toBe('closed');
    expect(await observationRows()).toHaveLength(1); // only B
    const outcome = await createReconcileDeliveryService(testDb).reconcileDelivery(s.order.id);
    expect(outcome).toMatchObject({ requiredPrCount: 2, verifiedRequiredPrCount: 1 });
    expect(outcome.blockedReasons).toContain('required_pr_unverified');
  });

  it('wrong headSha never certifies, and merge_commit_sha is never compared', async () => {
    const s = await setup({ onlyA: true });
    await s.submit();
    const res = await deliver({
      repo: s.repoA,
      number: 11,
      headSha: HEAD_A2,
      mergeCommitSha: HEAD_A, // trap: equals the artifact head, must be ignored
      branch: `${s.issue.key}-fix-a`,
      body: `Fixes ${s.issue.key}.`,
    });
    expect(res.status).toBe(200);
    await expectPending(s);
    const outcome = await createReconcileDeliveryService(testDb).reconcileDelivery(s.order.id);
    expect(outcome.verifiedRequiredPrCount).toBe(0);
  });

  it('headSha comparison is case-insensitive (uppercase artifact, lowercase webhook)', async () => {
    const s = await setup({ onlyA: true, headA: HEAD_A.toUpperCase() });
    await s.submit();
    await mergeA(s, HEAD_A.toLowerCase());
    await expectAccepted(s);
    const [obs] = await observationRows();
    expect(obs!.headSha).toBe(HEAD_A.toLowerCase());
  });

  it('force-push after submit: merged head differs from submitted head, stays pending', async () => {
    const s = await setup({ onlyA: true });
    await s.submit();
    const sync = await deliver({
      repo: s.repoA,
      number: 11,
      action: 'synchronize',
      merged: false,
      headSha: HEAD_A2,
      branch: `${s.issue.key}-fix-a`,
    });
    expect(sync.status).toBe(200);
    expect(await observationRows()).toHaveLength(0);
    await mergeA(s, HEAD_A2);
    await expectPending(s);
    const [obs] = await observationRows();
    expect(obs!.headSha).toBe(HEAD_A2);
  });

  it('webhook replay after acceptance preserves the first observation and single effects', async () => {
    const s = await setup({ onlyA: true });
    await s.submit();
    await mergeA(s);
    await expectAccepted(s);
    const [first] = await observationRows();
    const acceptedAt = (await orderRow(s.order.id)).acceptedAt;

    await mergeA(s); // replay
    await expectAccepted(s);
    const rows = await observationRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.observedAt.getTime()).toBe(first!.observedAt.getTime());
    expect((await orderRow(s.order.id)).acceptedAt?.getTime()).toBe(acceptedAt?.getTime());
    expect(await prMergedActivities(s.issue.id)).toHaveLength(1);

    // Stale open after merged must not overwrite the observation.
    const stale = await deliver({
      repo: s.repoA,
      number: 11,
      action: 'reopened',
      merged: false,
      headSha: HEAD_A2,
      branch: `${s.issue.key}-fix-a`,
      body: 'Reopened stale payload',
    });
    expect(stale.status).toBe(200);
    const after = await observationRows();
    expect(after).toHaveLength(1);
    expect(after[0]!.headSha).toBe(first!.headSha);
    const [pr] = await testDb.select().from(pullRequests);
    expect(pr!.state).toBe('merged');
  });

  it('observation is written on a valid webhook even with no issue linked yet', async () => {
    const s = await setup({ onlyA: true });
    const res = await deliver({
      repo: s.repoA,
      number: 77,
      headSha: HEAD_A,
      branch: 'IS-99-unrelated',
      title: 'Unrelated work',
      body: 'No existing issue keys here.',
    });
    expect(res.status).toBe(200);
    const rows = await observationRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.headSha).toBe(HEAD_A);
    expect(rows[0]!.observedAt).toBeInstanceOf(Date);
    const [pr] = await testDb
      .select()
      .from(pullRequests)
      .where(eq(pullRequests.number, 77));
    expect(pr!.state).toBe('merged');
    expect(rows[0]!.pullRequestId).toBe(pr!.id);
    void s;
  });

  it('PR display enrichment alone is not a verified observation', async () => {
    const s = await setup({ onlyA: true });
    await s.submit();
    const client: GitHubAppClient = {
      async listInstallationRepositories() {
        return [];
      },
      async getPullRequest(fullName, number) {
        return {
          title: 'Enriched merged PR',
          state: 'merged' as const,
          branch: `${s.issue.key}-fix-a`,
          authorLogin: 'dev',
          htmlUrl: `https://github.com/${fullName}/pull/${number}`,
        };
      },
      async createPullRequestReview() {
        throw new Error('not used in this test');
      },
      async listCheckRuns() {
        throw new Error('not used in this test');
      },
      async getCombinedStatus() {
        throw new Error('not used in this test');
      },
      async mergePullRequest() {
        throw new Error('not used in this test');
      },
      async connectionStatus() {
        return { configured: true, installations: [] };
      },
    };
    const prs = createPullRequestsService(testDb, { githubClient: client });
    const enriched = await prs.linkPullRequestByUrl(s.issue.key, {
      url: 'https://github.com/owner/repo-a/pull/11',
      repositoryId: s.repoA.id,
    });
    expect(enriched.state).toBe('merged'); // display state only
    expect(await observationRows()).toHaveLength(0);
    const outcome = await createReconcileDeliveryService(testDb).reconcileDelivery(s.order.id);
    expect(outcome.verifiedRequiredPrCount).toBe(0);
    await expectPending(s);
  });

  it('classification (closing ref) certifies when the explicit binding is lost; plain mention does not', async () => {
    // Closing-reference variant.
    const closing = await setup({ onlyA: true, requiresHumanReview: true });
    await deliver({
      repo: closing.repoA,
      number: 11,
      headSha: HEAD_A,
      branch: 'fix-a',
      title: 'Fix A',
      body: `Fixes ${closing.issue.key} in A.`,
    });
    expect(await prMergedActivities(closing.issue.id)).toHaveLength(1);
    await closing.submit();
    await testDb
      .update(deliveryArtifacts)
      .set({ pullRequestId: null })
      .where(eq(deliveryArtifacts.role, 'patch-a'));
    const closingOutcome = await createReconcileDeliveryService(testDb).reconcileDelivery(
      closing.order.id,
    );
    expect(closingOutcome.verifiedRequiredPrCount).toBe(1);
    expect(closingOutcome.blockedReasons).toContain('human_review_required');
  });

  it('plain mention + manual link alone never certify a required PR', async () => {
    const s = await setup({ onlyA: true, requiresHumanReview: true });
    await deliver({
      repo: s.repoA,
      number: 11,
      headSha: HEAD_A,
      branch: 'fix-a',
      title: 'Fix A',
      body: `See ${s.issue.key} for context.`,
    });
    // Linked for visibility, but a plain mention records no pr_merged.
    expect(await prMergedActivities(s.issue.id)).toHaveLength(0);
    await s.submit();
    // Manual link of the same merged PR is also not a binding.
    await createPullRequestsService(testDb).linkPullRequest(s.issue.key, {
      repositoryId: s.repoA.id,
      number: 11,
      url: 'https://github.com/owner/repo-a/pull/11',
      state: 'merged',
    });
    await testDb
      .update(deliveryArtifacts)
      .set({ pullRequestId: null })
      .where(eq(deliveryArtifacts.role, 'patch-a'));
    const outcome = await createReconcileDeliveryService(testDb).reconcileDelivery(s.order.id);
    expect(outcome.verifiedRequiredPrCount).toBe(0);
    expect(outcome.blockedReasons).toContain('required_pr_unverified');
  });

  it('explicit artifact binding certifies even when the webhook mention was plain', async () => {
    const s = await setup({ onlyA: true });
    await deliver({
      repo: s.repoA,
      number: 11,
      headSha: HEAD_A,
      branch: 'fix-a',
      title: 'Fix A',
      body: `See ${s.issue.key} for context.`,
    });
    expect(await prMergedActivities(s.issue.id)).toHaveLength(0);
    await s.submit(); // explicit binding + matching head certifies at submit
    await expectAccepted(s);
    expect(await prMergedActivities(s.issue.id)).toHaveLength(0);
  });

  it('multi-repo identity: same PR number in different repositories is distinct; wrong number does not certify', async () => {
    const s = await setup(); // A11 + B11 both required
    await s.submit();
    await mergeB(s);
    await expectPending(s);
    // Repo A pull 12 with the right head must not certify repo A pull 11.
    await deliver({
      repo: s.repoA,
      number: 12,
      headSha: HEAD_A,
      branch: `${s.issue.key}-fix-a12`,
      body: `Fixes ${s.issue.key} in A12.`,
    });
    await expectPending(s);
    const mid = await createReconcileDeliveryService(testDb).reconcileDelivery(s.order.id);
    expect(mid).toMatchObject({ requiredPrCount: 2, verifiedRequiredPrCount: 1 });
    await mergeA(s);
    await expectAccepted(s);
    expect(await observationRows()).toHaveLength(3); // B11, A12, A11
  });

  it('extra linked PR C merged for context neither satisfies nor blocks the A/B gate', async () => {
    const s = await setup();
    await deliver({
      repo: s.repoC,
      number: 13,
      headSha: HEAD_C,
      branch: `${s.issue.key}-docs`,
      body: `Fixes ${s.issue.key} docs.`,
    });
    await s.submit();
    await expectPending(s);
    const outcome = await createReconcileDeliveryService(testDb).reconcileDelivery(s.order.id);
    expect(outcome).toMatchObject({ requiredPrCount: 2, verifiedRequiredPrCount: 0 });
    await mergeA(s);
    await mergeB(s);
    await expectAccepted(s);
  });

  it('simultaneous identical merged deliveries converge exactly once', async () => {
    const s = await setup({ onlyA: true });
    await s.submit();
    const results = await Promise.all([mergeA(s), mergeA(s), mergeA(s)]);
    for (const res of results) expect(res.status).toBe(200);
    await expectAccepted(s);
    expect(await observationRows()).toHaveLength(1);
    expect(await prMergedActivities(s.issue.id)).toHaveLength(1);
  });

  it('gate: requiresHumanReview blocks auto-accept even with full verified evidence', async () => {
    const s = await setup({ onlyA: true, requiresHumanReview: true });
    await s.submit();
    await mergeA(s);
    await expectPending(s);
    const outcome = await createReconcileDeliveryService(testDb).reconcileDelivery(s.order.id);
    expect(outcome.verifiedRequiredPrCount).toBe(1);
    expect(outcome.blockedReasons).toContain('human_review_required');
  });

  it('gate: complete evidence auto-accepts even when onPrMerged is none or review', async () => {
    for (const onPrMerged of ['none', 'review'] as const) {
      await truncateAll(testDb);
      app = createApp({ db: testDb, githubWebhookSecret: SECRET });
      const s = await setup({ onlyA: true, onPrMerged });
      await s.submit();
      await mergeA(s);
      await expectAccepted(s);
    }
  });

  it('gate: later onPrMerged changes do not hold a complete auto-accept delivery', async () => {
    const tightened = await setup({ onlyA: true, onPrMerged: 'done' });
    await createProjectsService(testDb).updateProject(tightened.project.id, { onPrMerged: 'review' });
    await tightened.submit();
    await mergeA(tightened);
    await expectAccepted(tightened);

    await truncateAll(testDb);
    app = createApp({ db: testDb, githubWebhookSecret: SECRET });
    const relaxed = await setup({ onlyA: true, onPrMerged: 'review' });
    await createProjectsService(testDb).updateProject(relaxed.project.id, { onPrMerged: 'done' });
    await relaxed.submit();
    await mergeA(relaxed);
    await expectAccepted(relaxed);
  });

  it('gate: failing check blocks auto-accept despite verified PR', async () => {
    const s = await setup({ onlyA: true, checkResults: ['fail', 'pass'] });
    await s.submit();
    await mergeA(s);
    await expectPending(s);
    const outcome = await createReconcileDeliveryService(testDb).reconcileDelivery(s.order.id);
    expect(outcome.blockedReasons).toContain('checks_not_passing');
  });

  it('gate: open decision blocks auto-accept and the merge does not withdraw it', async () => {
    const s = await setup({ onlyA: true });
    await s.submit();
    const [question] = await testDb
      .insert(issueQuestions)
      .values({ issueId: s.issue.id, authorKind: 'user', questionMd: 'Which region?' })
      .returning();
    await mergeA(s);
    await expectPending(s);
    const outcome = await createReconcileDeliveryService(testDb).reconcileDelivery(s.order.id);
    expect(outcome.blockedReasons).toContain('open_decision');
    const [after] = await testDb
      .select()
      .from(issueQuestions)
      .where(eq(issueQuestions.id, question!.id));
    expect(after!.status).toBe('open');
  });

  it('gate: scope version drift blocks auto-accept', async () => {
    const s = await setup({ onlyA: true });
    await s.submit();
    await testDb
      .update(issuesTable)
      .set({ scopeVersion: 99 })
      .where(eq(issuesTable.id, s.issue.id));
    await mergeA(s);
    await expectPending(s);
    const outcome = await createReconcileDeliveryService(testDb).reconcileDelivery(s.order.id);
    expect(outcome.blockedReasons).toContain('scope_changed');
  });

  it('terminal: cancelled order is never auto-accepted by a later merge', async () => {
    const s = await setup({ onlyA: true });
    await s.submit();
    await createWorkOrdersService(testDb).cancel(s.order.id, `user:${s.user.id}`, randomUUID());
    await mergeA(s);
    expect((await orderRow(s.order.id)).state).toBe('cancelled');
    expect((await issueRow(s.issue.id)).status).toBe('cancelled');
    expect(await prMergedActivities(s.issue.id)).toHaveLength(0);
    const outcome = await createReconcileDeliveryService(testDb).reconcileDelivery(s.order.id);
    expect(outcome.accepted).toBe(false);
  });

  it('non-PR (research) outcome auto-accepts when evidence is complete', async () => {
    const [project] = await testDb
      .insert(projects)
      .values({
        name: 'Research',
        slug: 'research',
        keyPrefix: 'IS',
        executionMode: 'managed',
        onPrMerged: 'done',
      })
      .returning();
    const issue = await insertUnqueuedIssue(testDb, {
      projectId: project!.id,
      title: 'Investigate',
    });
    const [user] = await testDb
      .insert(users)
      .values({ email: `r-${randomUUID()}@example.com`, passwordHash: 'hash' })
      .returning();
    const snapshot: WorkOrderSnapshot = {
      objective: 'Investigate',
      description: '',
      criteria: [{ id: 'c1', text: 'Finding recorded' }],
      allowedRepositoryIds: [],
      requiredCapabilities: [],
      requiredArtifactRoles: [{ role: 'report', kind: 'report' }],
      requiresHumanReview: false,
      maxAttempts: 3,
      initialBaseCommits: [],
    };
    const [issueNow] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, issue.id));
    const order = await createWorkOrdersService(testDb).approve(
      issue.id,
      issueNow!.scopeVersion,
      snapshot,
      `user:${user!.id}`,
      randomUUID(),
    );
    const [token] = await testDb
      .insert(apiTokens)
      .values({ name: 'research-agent', tokenHash: hashToken(`tb_r-${randomUUID()}`) })
      .returning();
    const agent = await createAgentsService(testDb).registerAgent({
      tokenId: token!.id,
      displayName: 'Research Agent',
      kind: 'interactive',
      capacity: 1,
      allowedProjectIds: [project!.id],
      allowedRepositoryIds: [],
      capabilityLabels: [],
    });
    const [run] = await testDb
      .insert(agentRuns)
      .values({
        orderId: order.id,
        issueId: issue.id,
        agentId: agent.id,
        ownerTokenId: token!.id,
        attempt: 1,
        state: 'running',
        agentDisplayName: 'Research Agent',
        expiresAt: new Date(Date.now() + 60 * 60_000),
      })
      .returning();
    await testDb.update(workOrders).set({ state: 'running' }).where(eq(workOrders.id, order.id));
    await testDb
      .update(issuesTable)
      .set({ status: 'in_progress' })
      .where(eq(issuesTable.id, issue.id));
    await createDeliveriesService(testDb).submit(
      { tokenId: token!.id, tokenName: token!.name },
      { runId: run!.id, requestId: randomUUID() },
      {
        summary: 'Findings',
        checks: [{ criterionId: 'c1', result: 'pass', evidence: 'e' }],
        artifacts: [{ role: 'report', kind: 'report', value: 'Report' }],
      },
    );
    const outcome = await createReconcileDeliveryService(testDb).reconcileDelivery(order.id);
    expect(outcome.accepted).toBe(true);
    expect(outcome.requiredPrCount).toBe(0);
    expect((await issueRow(issue.id)).status).toBe('done');
  });

  it('explicit admin retry (reconcileProject) converges facts committed without a reconcile pass', async () => {
    const s = await setup({ onlyA: true });
    await s.submit();
    // Simulate webhook facts committed but the reconcile pass interrupted:
    // PR stored merged + verified observation planted, no webhook reconcile.
    const prs = createPullRequestsService(testDb);
    const [existingPr] = await testDb.select().from(pullRequests);
    await prs.upsertGithubPullRequest({
      repositoryId: s.repoA.id,
      number: 11,
      url: 'https://github.com/owner/repo-a/pull/11',
      state: 'merged',
      title: 'Fix A',
      branch: `${s.issue.key}-fix-a`,
    });
    const observation = await prs.recordVerifiedMergeObservation({
      pullRequestId: existingPr!.id,
      headSha: HEAD_A,
    });
    expect(observation?.headSha).toBe(HEAD_A);
    await expectPending(s);

    const result = await createReconcileDeliveryService(testDb).reconcileProject(s.project.id);
    expect(result.accepted).toBe(1);
    await expectAccepted(s);
  });

  it('Fix C (I7): reconcileProject cursor pages past a blocked first 25 and eventually reconciles order 26+', { timeout: 20_000 }, async () => {
    const [project] = await testDb
      .insert(projects)
      .values({
        name: 'Paged',
        slug: 'paged',
        keyPrefix: 'IS',
        executionMode: 'managed',
        onPrMerged: 'done',
      })
      .returning();
    const [repo] = await testDb
      .insert(repositories)
      .values({
        name: 'A',
        slug: 'repo-a',
        githubFullName: 'owner/repo-a',
        githubRepoId: 111_001,
        defaultBranch: 'main',
      })
      .returning();
    const [user] = await testDb
      .insert(users)
      .values({ email: `approver-${randomUUID()}@example.com`, passwordHash: 'hash' })
      .returning();
    const [token] = await testDb
      .insert(apiTokens)
      .values({ name: 'paged-agent', tokenHash: hashToken(`tb_${randomUUID()}`) })
      .returning();
    const agent = await createAgentsService(testDb).registerAgent({
      tokenId: token!.id,
      displayName: 'Paged Agent',
      kind: 'interactive',
      capacity: 1,
      allowedProjectIds: [project!.id],
      allowedRepositoryIds: [repo!.id],
      capabilityLabels: [],
    });
    const issuesSvc = createIssuesService(testDb);
    const ordersSvc = createWorkOrdersService(testDb);
    const deliveriesSvc = createDeliveriesService(testDb);

    // 30 submitted orders in one project: the first 25 require human
    // review (auto-blocked forever), orders 26-30 become acceptable
    // once their PR merge observations are planted below.
    const orders: Array<{ id: number; issueId: number }> = [];
    for (let i = 0; i < 30; i += 1) {
      const issue = await insertUnqueuedIssue(testDb, {
        projectId: project!.id,
        title: `Paged ${i}`,
      });
      const snapshot: WorkOrderSnapshot = {
        objective: 'Ship it',
        description: '',
        criteria: [{ id: 'c1', text: 'Works' }],
        allowedRepositoryIds: [repo!.id],
        requiredCapabilities: [],
        requiredArtifactRoles: [{ role: 'patch', kind: 'pr', repositoryId: repo!.id }],
        requiresHumanReview: i < 25,
        maxAttempts: 3,
        initialBaseCommits: [],
      };
      const [issueNow] = await testDb
        .select()
        .from(issuesTable)
        .where(eq(issuesTable.id, issue.id));
      const order = await ordersSvc.approve(
        issue.id,
        issueNow!.scopeVersion,
        snapshot,
        `user:${user!.id}`,
        randomUUID(),
      );
      const [run] = await testDb
        .insert(agentRuns)
        .values({
          orderId: order.id,
          issueId: issue.id,
          agentId: agent.id,
          ownerTokenId: token!.id,
          attempt: 1,
          state: 'running',
          agentDisplayName: 'Paged Agent',
          expiresAt: new Date(Date.now() + 60 * 60_000),
        })
        .returning();
      await testDb.update(workOrders).set({ state: 'running' }).where(eq(workOrders.id, order.id));
      await testDb
        .update(issuesTable)
        .set({ status: 'in_progress' })
        .where(eq(issuesTable.id, issue.id));
      await deliveriesSvc.submit(
        { tokenId: token!.id, tokenName: token!.name },
        { runId: run!.id, requestId: randomUUID() },
        {
          summary: 'Shipped',
          checks: [{ criterionId: 'c1', result: 'pass', evidence: 'e' }],
          artifacts: [
            {
              role: 'patch',
              kind: 'pr',
              value: `https://github.com/owner/repo-a/pull/${100 + i}`,
              repositoryId: repo!.id,
              headSha: HEAD_A,
            },
          ],
        },
      );
      expect((await orderRow(order.id)).state).toBe('submitted');
      orders.push({ id: order.id, issueId: issue.id });
    }

    const reconciler = createReconcileDeliveryService(testDb);
    // The first 25 stay human-review-blocked.
    const firstVerdict = await reconciler.evaluateDelivery(orders[0]!.id);
    expect(firstVerdict.blockedReasons).toContain('human_review_required');
    // Order 26 is unverified until its evidence completes.
    const beforeEvidence = await reconciler.evaluateDelivery(orders[25]!.id);
    expect(beforeEvidence.blockedReasons).toContain('required_pr_unverified');

    // Evidence completes for orders 26-30 only (merged PR + verified
    // observation per order, the explicit-binding path).
    const prs = createPullRequestsService(testDb);
    for (let i = 25; i < 30; i += 1) {
      const pr = await prs.upsertGithubPullRequest({
        repositoryId: repo!.id,
        number: 100 + i,
        url: `https://github.com/owner/repo-a/pull/${100 + i}`,
        state: 'merged',
        title: `Fix ${i}`,
        branch: `fix-${i}`,
      });
      await prs.recordVerifiedMergeObservation({ pullRequestId: pr.id, headSha: HEAD_A });
    }
    const readyVerdict = await reconciler.evaluateDelivery(orders[25]!.id);
    expect(readyVerdict.blockedReasons).toEqual([]);

    // Page 1 scans the blocked head (bounded at 25) and hands back a
    // cursor; order 26+ is not reached yet.
    const page1 = await reconciler.reconcileProject(project!.id);
    expect(page1.scanned).toBe(25);
    expect(page1.accepted).toBe(0);
    expect(page1.nextCursor).toBe(orders[24]!.id);
    expect((await orderRow(orders[25]!.id)).state).toBe('submitted');

    // Page 2 resumes after the cursor and reconciles 26-30.
    const page2 = await reconciler.reconcileProject(project!.id, undefined, page1.nextCursor);
    expect(page2.scanned).toBe(5);
    expect(page2.accepted).toBe(5);
    expect(page2.nextCursor).toBeNull();
    for (let i = 25; i < 30; i += 1) {
      expect((await orderRow(orders[i]!.id)).state).toBe('accepted');
      expect((await issueRow(orders[i]!.issueId)).status).toBe('done');
    }
    for (let i = 0; i < 25; i += 1) {
      expect((await orderRow(orders[i]!.id)).state).toBe('submitted');
    }

    // Restarting from the beginning rescans the still-blocked head;
    // exactly one full page remains, so the scan end is proven and
    // the cursor is null. A cursor past the last submitted order
    // scans nothing.
    const restart = await reconciler.reconcileProject(project!.id);
    expect(restart.scanned).toBe(25);
    expect(restart.accepted).toBe(0);
    expect(restart.nextCursor).toBeNull();
    const pastEnd = await reconciler.reconcileProject(project!.id, 25, orders[29]!.id);
    expect(pastEnd).toMatchObject({ scanned: 0, accepted: 0, nextCursor: null });

    // An invalid cursor is refused, never silently treated as page 1.
    const badCursor = await reconciler.reconcileProject(project!.id, 25, 0).catch((e) => e);
    expect(badCursor).toBeInstanceOf(ApiError);
    expect((badCursor as ApiError).status).toBe(400);
  });

  it('managed pr_merged automation: receipted once, set_status skipped, effects together', async () => {
    const s = await setup({ onlyA: true, requiresHumanReview: true });
    const automations = createAutomationsService(testDb);
    await automations.createAutomation({
      name: 'Managed merged note',
      trigger: { type: 'pr_merged' },
      actions: [
        { type: 'set_status', status: 'done' },
        { type: 'add_label', label: 'merged-pr' },
        { type: 'post_comment', bodyMd: 'PR merged (automation).' },
      ],
    });
    await s.submit();
    await mergeA(s);

    // set_status is skipped for managed work; label/comment applied once.
    expect((await issueRow(s.issue.id)).status).toBe('review');
    expect((await issueRow(s.issue.id)).labels).toContain('merged-pr');
    const systemComments = (
      await testDb.select().from(comments).where(eq(comments.issueId, s.issue.id))
    ).filter((c) => c.authorKind === 'system');
    expect(systemComments).toHaveLength(1);
    const acts = await testDb.select().from(activities).where(eq(activities.issueId, s.issue.id));
    const applied = acts.filter((a) => a.kind === 'automation_applied');
    expect(applied).toHaveLength(1);
    expect(applied[0]!.payload).toMatchObject({ trigger: 'pr_merged' });
    expect(
      (applied[0]!.payload as { skippedActionTypes?: string[] }).skippedActionTypes,
    ).toContain('set_status');
    expect(await testDb.select().from(prMergeRuleReceipts)).toHaveLength(1);

    await mergeA(s); // redelivery: no refire
    const after = await testDb.select().from(activities).where(eq(activities.issueId, s.issue.id));
    expect(after.filter((a) => a.kind === 'automation_applied')).toHaveLength(1);
    expect(await testDb.select().from(prMergeRuleReceipts)).toHaveLength(1);
  });

  it('inbox derives exactly one item per pr_merged pair and one agent_completion after auto-accept', async () => {
    const s = await setup();
    await mergeA(s);
    await mergeB(s);
    await s.submit();
    await expectAccepted(s);
    const items = (await createInboxService(testDb).listInbox('newest')).filter(
      (i) => i.issue.id === s.issue.id,
    );
    expect(items.filter((i) => i.kind === 'pr_merged')).toHaveLength(2);
    expect(items.filter((i) => i.kind === 'agent_completion')).toHaveLength(1);
  });

  it('reconcileDelivery on an unknown order is a 404', async () => {
    await expect(
      createReconcileDeliveryService(testDb).reconcileDelivery(999_999),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('delivery rows stay immutable evidence for the reconciled order', async () => {
    const s = await setup({ onlyA: true });
    await s.submit();
    await mergeA(s);
    await expectAccepted(s);
    const [delivery] = await testDb.select().from(deliveries);
    expect(delivery!.orderId).toBe(s.order.id);
    const arts = await testDb
      .select()
      .from(deliveryArtifacts)
      .where(and(eq(deliveryArtifacts.deliveryId, delivery!.id), eq(deliveryArtifacts.kind, 'pr')));
    expect(arts).toHaveLength(1);
  });
});
