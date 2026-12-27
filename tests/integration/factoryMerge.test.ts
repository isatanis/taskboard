import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { and, asc, eq } from 'drizzle-orm';
import { setupTestDb, testDb, truncateAll, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import {
  apiTokens,
  comments as commentsTable,
  factoryCycles as factoryCyclesTable,
  projects,
  pullRequestMergeRequests,
  pullRequests,
  repositories,
  reviewRequests as reviewRequestsTable,
  users,
  workOrders as workOrdersTable,
} from '../../src/server/db/schema.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createDeliveriesService } from '../../src/server/services/deliveries.js';
import { createFactoryMergeService } from '../../src/server/services/factoryMerge.js';
import { recordNoChecksWait } from '../../src/server/services/mergeWait.js';
import { createFactoryProfilesService } from '../../src/server/services/factoryProfiles.js';
import { createSkillPacksService } from '../../src/server/services/skillPacks.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { createWorkQueueService } from '../../src/server/services/workQueue.js';
import { createGitHubAppClient } from '../../src/server/github/client.js';
import type {
  GitHubAppClient,
  GitHubCheckRun,
  GitHubCombinedStatus,
  GitHubPullRequestInfo,
} from '../../src/server/github/client.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';
import type {
  AgentModelProfile,
  WorkIssueViewResponse,
  WorkOrderSnapshot,
  WorkOverviewResponse,
} from '../../src/shared/contracts.js';

const url = process.env.TEST_DATABASE_URL;
const SECRET = 'test-webhook-secret';
const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery staple';
const HEAD = 'a'.repeat(40);

const fixture = (name: string) =>
  readFileSync(new URL(`../fixtures/github/${name}`, import.meta.url), 'utf8');

const PROFILE: AgentModelProfile = {
  profileId: 'profile-A',
  provider: 'openai',
  model: 'gpt-5.2-2026-01-01',
  reasoningEffort: 'high',
  allowedKinds: ['implement', 'research', 'review'],
  pricingSupported: true,
};
const EXACT_A: WorkOrderSnapshot['modelPolicy'] = {
  mode: 'exact',
  profileId: 'profile-A',
  provider: 'openai',
  model: 'gpt-5.2-2026-01-01',
  reasoningEffort: 'high',
  pricingSupported: true,
};

type App = ReturnType<typeof createApp>;
let app: App;

function sign(raw: string): string {
  return 'sha256=' + createHmac('sha256', SECRET).update(Buffer.from(raw, 'utf8')).digest('hex');
}

async function postWebhook(event: string, raw: string, signature = sign(raw)) {
  return app.request('/webhooks/github', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': event,
      'x-hub-signature-256': signature,
    },
    body: raw,
  });
}

interface FakeState {
  runs: GitHubCheckRun[];
  combined: GitHubCombinedStatus;
  pr: GitHubPullRequestInfo;
  prAfterMergeFailure?: GitHubPullRequestInfo;
  mergeError?: { status: number };
  merges: Array<{ fullName: string; number: number; sha: string; method: string }>;
}

function fakeGithub(over: Partial<FakeState> = {}) {
  const state: FakeState = {
    runs: [run()],
    combined: { state: 'pending', totalCount: 0, statuses: [] },
    pr: {
      title: 't',
      state: 'open',
      branch: 'IS-1-managed-task',
      authorLogin: 'dev',
      htmlUrl: 'https://github.com/owner/repo-a/pull/11',
      headSha: HEAD,
      mergeableState: 'clean',
    },
    merges: [],
    ...over,
  };
  let reviewCount = 0;
  const client: GitHubAppClient = {
    async listInstallationRepositories() {
      return [];
    },
    async getPullRequest() {
      if (state.mergeError && state.prAfterMergeFailure && state.merges.length > 0) {
        return state.prAfterMergeFailure;
      }
      return state.pr;
    },
    async listPullRequestFiles() {
      throw new Error('not used in this test');
    },
    async createPullRequestReview() {
      reviewCount += 1;
      return { id: 5_000 + reviewCount, htmlUrl: 'https://github.com/owner/repo-a/pull/11#r1' };
    },
    async listCheckRuns() {
      return { totalCount: state.runs.length, runs: state.runs };
    },
    async getCombinedStatus() {
      return state.combined;
    },
    async mergePullRequest(fullName, number, input) {
      state.merges.push({ fullName, number, sha: input.sha, method: input.method });
      if (state.mergeError) throw Object.assign(new Error('refused'), state.mergeError);
      return { merged: true, sha: 'b'.repeat(40) };
    },
    async connectionStatus() {
      return { configured: true, installations: [] };
    },
  };
  return { state, client };
}

function run(over: Partial<GitHubCheckRun> = {}): GitHubCheckRun {
  return { name: 'build', status: 'completed', conclusion: 'success', outputTitle: null, outputSummary: null, ...over };
}

async function setup(opts: { autoMerge?: boolean; cycleCap?: number; noProfile?: boolean } = {}) {
  const [project] = await testDb
    .insert(projects)
    .values({ name: 'Managed', slug: 'managed', keyPrefix: 'IS', executionMode: 'managed', onPrMerged: 'done' })
    .returning();
  const [repo] = await testDb
    .insert(repositories)
    .values({ name: 'A', slug: 'repo-a', githubFullName: 'owner/repo-a', githubRepoId: 111_001, defaultBranch: 'main' })
    .returning();
  if (!opts.noProfile) {
    const pack = await createSkillPacksService(testDb).register({
      name: 'agent-skills',
      gitUrl: 'https://github.com/isatanis/agent-skills.git',
      pinSha: 'b'.repeat(40),
    });
    await createFactoryProfilesService(testDb).upsert(project!.id, {
      skillPackId: pack.id,
      skillPinSha: pack.pinSha,
      alwaysOnRulePath: 'skills/agent-onboard/agent-autonomy.md',
      roleSkillIds: { implementer: ['pre-pr-gate'], reviewer: ['team-pr-review'], qa: [] },
      cycleCap: opts.cycleCap ?? 5,
      autoMerge: opts.autoMerge ?? true,
    });
  }
  const [user] = await testDb.select().from(users).orderBy(asc(users.id)).limit(1);
  const ownerKey = `user:${user!.id}`;
  const issue = await insertUnqueuedIssue(testDb, { projectId: project!.id, title: 'Managed task' });
  const snapshot: WorkOrderSnapshot = {
    objective: 'Ship the fix',
    description: '',
    criteria: [
      { id: 'c1', text: 'Fix landed' },
      { id: 'c2', text: 'Report written' },
    ],
    allowedRepositoryIds: [repo!.id],
    requiredCapabilities: [],
    requiredArtifactRoles: [
      { role: 'patch-a', kind: 'pr', repositoryId: repo!.id },
      { role: 'report', kind: 'report' },
    ],
    requiresHumanReview: false,
    requiresIndependentReview: true,
    maxAttempts: 3,
    initialBaseCommits: [],
    modelPolicy: EXACT_A,
  };
  const order = await createWorkOrdersService(testDb).approve(
    issue.id,
    issue.scopeVersion,
    snapshot,
    ownerKey,
    randomUUID(),
    'implement',
  );

  async function seedAgent(displayName: string) {
    const [token] = await testDb
      .insert(apiTokens)
      .values({ name: `tok-${randomUUID()}`, tokenHash: hashToken(`tb_${randomUUID()}`) })
      .returning();
    const agent = await createAgentsService(testDb).registerAgent({
      tokenId: token!.id,
      displayName,
      kind: 'runner',
      enabled: true,
      capacity: 1,
      allowedProjectIds: [project!.id],
      allowedRepositoryIds: [repo!.id],
      capabilityLabels: [],
      modelProfile: PROFILE,
    });
    return { agent, owner: { tokenId: token!.id, tokenName: token!.name } };
  }
  const implementer = await seedAgent('Implementer');
  const reviewer = await seedAgent('Independent reviewer');

  const acquired = await createWorkQueueService(testDb).acquire(implementer.owner, {
    agentId: implementer.agent.id,
    issueKey: issue.key,
    requestId: randomUUID(),
  });
  const work = acquired.work!;

  async function submitWork(githubClient?: GitHubAppClient) {
    return createDeliveriesService(testDb, { githubClient }).submit(
      implementer.owner,
      { runId: work.runId, requestId: randomUUID() },
      {
        summary: 'Shipped the fix',
        checks: [
          { criterionId: 'c1', result: 'pass', evidence: 'pr opened' },
          { criterionId: 'c2', result: 'pass', evidence: 'report attached' },
        ],
        artifacts: [
          {
            role: 'patch-a',
            kind: 'pr' as const,
            value: 'https://github.com/owner/repo-a/pull/11',
            repositoryId: repo!.id,
            headSha: HEAD,
          },
          { role: 'report', kind: 'report' as const, value: 'Report body' },
        ],
      },
    );
  }

  /** The reviewer takes the review queued for the submitted delivery. */
  async function acquireReview() {
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await testDb.query.issues.findFirst({
      where: (t, { eq: e }) => e(t.id, row!.reviewIssueId),
    });
    const acquiredReview = await createWorkQueueService(testDb).acquire(reviewer.owner, {
      agentId: reviewer.agent.id,
      issueKey: reviewIssue!.key,
      requestId: randomUUID(),
    });
    return acquiredReview.work!;
  }

  async function passReview(runId: number, github: GitHubAppClient) {
    return createDeliveriesService(testDb, { githubClient: github }).submit(
      reviewer.owner,
      { runId, requestId: randomUUID() },
      {
        summary: 'Independent review verdict: pass',
        checks: [
          { criterionId: 'c1', result: 'pass', evidence: 'reviewed' },
          { criterionId: 'c2', result: 'pass', evidence: 'reviewed' },
        ],
        artifacts: [
          {
            role: 'verdict',
            kind: 'report' as const,
            value: JSON.stringify({ verdict: 'pass', summary: 'Looks right', findings: [] }),
          },
        ],
      },
    );
  }

  /** Submit the delivery, then have the reviewer decide `pass`, with the fake GitHub injected. */
  async function submitAndPass(github: GitHubAppClient) {
    await submitWork();
    const review = await acquireReview();
    return passReview(review.runId, github);
  }

  return { project: project!, repo: repo!, issue, order, implementer, reviewer, submitWork, submitAndPass, acquireReview, passReview };
}

async function orderStates(issueId: number) {
  const rows = await testDb
    .select()
    .from(workOrdersTable)
    .where(eq(workOrdersTable.issueId, issueId))
    .orderBy(asc(workOrdersTable.id));
  return rows.map((row) => ({ id: row.id, state: row.state, holdReason: row.holdReason }));
}

async function systemComments(issueId: number, prefix: string) {
  const rows = await testDb
    .select()
    .from(commentsTable)
    .where(and(eq(commentsTable.issueId, issueId), eq(commentsTable.authorKind, 'system')));
  return rows.filter((row) => row.bodyMd.startsWith(prefix));
}

describe.skipIf(!url)('factory merge and CI repair', () => {
  beforeAll(async () => {
    await setupTestDb();
  });
  afterAll(closeTestDb);

  let github: ReturnType<typeof fakeGithub>;
  beforeEach(async () => {
    await truncateAll(testDb);
    github = fakeGithub();
    app = createApp({ db: testDb, githubWebhookSecret: SECRET, githubClient: github.client });
    const res = await app.request('/api/v1/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    });
    expect(res.status).toBe(201);
  });

  it('squash-merges once with the claimed head sha after a pass review and green checks', async () => {
    github.state.runs = [run()];
    const s = await setup();
    await s.submitAndPass(github.client);

    expect(github.state.merges).toEqual([
      { fullName: 'owner/repo-a', number: 11, sha: HEAD, method: 'squash' },
    ]);
    const [claim] = await testDb.select().from(pullRequestMergeRequests);
    expect(claim).toMatchObject({ headSha: HEAD, outcome: 'merged', errorClass: null });

    // A redelivered check_suite or another trigger never merges the same head twice.
    const res = await postWebhook('check_suite', fixture('check-suite-success.json'));
    expect(res.status).toBe(200);
    expect(github.state.merges).toHaveLength(1);
  });

  async function ownerView(issueId: number) {
    const login = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    });
    const cookie = login.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    const issue = await app.request(`/api/v1/work/issues/${String(issueId)}`, { headers: { cookie } });
    const overview = await app.request('/api/v1/work/overview', { headers: { cookie } });
    return {
      issue: (await issue.json()) as WorkIssueViewResponse,
      overview: (await overview.json()) as WorkOverviewResponse,
    };
  }

  it('does not merge a commit with no checks, says why, and merges once checks pass', async () => {
    github.state.runs = [];
    const s = await setup();
    await s.submitAndPass(github.client);
    const service = createFactoryMergeService(testDb, { githubClient: github.client });
    expect(await service.sweepProject(s.project.id)).toEqual({ scanned: 1, merged: 0 });
    expect(github.state.merges).toHaveLength(0);
    const waiting = await ownerView(s.issue.id);
    expect(waiting.issue.mergeWaitReason).toBe('no_checks');
    expect(waiting.overview.sections.needsAttention.items).toEqual([
      expect.objectContaining({ issueId: s.issue.id, attentionKind: 'owner_review' }),
    ]);

    // Checks that register and run clear the reason before they pass.
    github.state.runs = [run({ status: 'in_progress', conclusion: null })];
    await postWebhook('check_suite', fixture('check-suite-success.json'));
    expect((await ownerView(s.issue.id)).issue.mergeWaitReason).toBeNull();

    github.state.runs = [run()];
    await postWebhook('check_suite', fixture('check-suite-success.json'));
    expect(github.state.merges).toHaveLength(1);
    const [claim] = await testDb.select().from(pullRequestMergeRequests);
    expect(claim).toMatchObject({ outcome: 'merged' });
  });

  it('merges a waiting head when a commit status later succeeds', async () => {
    github.state.runs = [];
    const s = await setup();
    await s.submitAndPass(github.client);
    expect(github.state.merges).toHaveLength(0);

    const event = (state: string) =>
      JSON.stringify({ state, sha: HEAD, repository: { id: 111_001 } });
    expect((await postWebhook('status', event('pending'))).status).toBe(204);
    github.state.combined = { state: 'success', totalCount: 1, statuses: [] };
    expect((await postWebhook('status', event('success'))).status).toBe(200);
    expect(github.state.merges).toHaveLength(1);
  });

  it('still repairs a conflicting branch that gets no checks', async () => {
    github.state.runs = [];
    github.state.pr = { ...github.state.pr, mergeableState: 'dirty' };
    const s = await setup();
    await s.submitAndPass(github.client);

    expect(github.state.merges).toHaveLength(0);
    expect((await orderStates(s.issue.id)).map((o) => o.state)).toEqual(['superseded', 'queued']);
  });

  /** A submitted, review-passed delivery that no evaluation has merged yet. */
  async function passedAndWaiting() {
    github.state.runs = [run({ status: 'in_progress', conclusion: null })];
    const s = await setup();
    await s.submitAndPass(github.client);
    github.state.runs = [];
    return s;
  }

  function deferredService() {
    const sleeps: number[] = [];
    const scheduled: Array<{ task: () => Promise<unknown>; ms: number }> = [];
    const service = createFactoryMergeService(testDb, {
      githubClient: github.client,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      schedule: (task, ms) => {
        scheduled.push({ task, ms });
      },
    });
    return { service, sleeps, scheduled };
  }

  it('looks again at a conflicting head whose mergeability is not computed yet', async () => {
    const s = await passedAndWaiting();
    github.state.pr = { ...github.state.pr, mergeableState: 'unknown' };
    const { service, sleeps, scheduled } = deferredService();

    expect(await service.evaluateOrder(s.order.id)).toBe('no_checks');
    expect(sleeps).toEqual([1_000, 2_000]);
    expect(scheduled.map((entry) => entry.ms)).toEqual([30_000]);

    github.state.pr = { ...github.state.pr, mergeableState: 'dirty' };
    await scheduled[0]!.task();
    expect((await orderStates(s.issue.id)).map((o) => o.state)).toEqual(['superseded', 'queued']);
    expect(scheduled).toHaveLength(1);
  });

  it('stops looking after a bounded number of unknown mergeability reads', async () => {
    const s = await passedAndWaiting();
    github.state.pr = { ...github.state.pr, mergeableState: null };
    const { service, scheduled } = deferredService();

    await service.evaluateOrder(s.order.id);
    for (let i = 0; i < scheduled.length && i < 10; i++) await scheduled[i]!.task();
    expect(scheduled.map((entry) => entry.ms)).toEqual([30_000, 120_000, 600_000]);
    expect((await orderStates(s.issue.id)).map((o) => o.state)).toEqual(['submitted']);
  });

  it('takes over a wait recorded just before the merge claim', async () => {
    const s = await passedAndWaiting();
    github.state.runs = [run()];
    const service = createFactoryMergeService(testDb, {
      githubClient: {
        ...github.client,
        async getPullRequest() {
          const [pr] = await testDb.select().from(pullRequests);
          await recordNoChecksWait(testDb, { pullRequestId: pr!.id, headSha: HEAD }, new Date());
          return github.state.pr;
        },
      },
    });

    expect(await service.evaluateOrder(s.order.id)).toBe('merged');
    expect(await testDb.select().from(pullRequestMergeRequests)).toEqual([
      expect.objectContaining({ outcome: 'merged' }),
    ]);
  });

  it('does not repair a failed head the pull request has already left', async () => {
    github.state.runs = [run({ name: 'ci', conclusion: 'failure' })];
    github.state.pr = { ...github.state.pr, headSha: 'c'.repeat(40) };
    const s = await setup();
    await s.submitWork();
    expect((await postWebhook('check_suite', fixture('check-suite-failure.json'))).status).toBe(200);

    expect((await orderStates(s.issue.id)).map((o) => o.state)).toEqual(['submitted']);
    expect(await testDb.select().from(factoryCyclesTable)).toHaveLength(0);
  });

  it.each([
    ['closed unmerged', 'closed', 'closed', HEAD],
    ['moved to another head', 'synchronize', 'open', 'c'.repeat(40)],
  ])('drops the no-checks note once the pull request is %s', async (_, action, state, sha) => {
    github.state.runs = [];
    const s = await setup();
    await s.submitAndPass(github.client);
    expect((await ownerView(s.issue.id)).issue.mergeWaitReason).toBe('no_checks');

    const res = await postWebhook(
      'pull_request',
      JSON.stringify({
        action,
        repository: { id: 111_001 },
        pull_request: {
          number: 11,
          html_url: 'https://github.com/owner/repo-a/pull/11',
          title: 't',
          state,
          merged: false,
          head: { ref: 'IS-1-managed-task', sha },
          user: { login: 'dev' },
        },
      }),
    );
    expect(res.status).toBe(200);
    expect((await ownerView(s.issue.id)).issue.mergeWaitReason).toBeNull();
    expect(await testDb.select().from(pullRequestMergeRequests)).toHaveLength(0);
  });

  it('waits while checks are pending and merges on the later successful check_suite', async () => {
    github.state.runs = [run({ status: 'in_progress', conclusion: null })];
    const s = await setup();
    await s.submitAndPass(github.client);
    expect(github.state.merges).toHaveLength(0);
    expect(await testDb.select().from(pullRequestMergeRequests)).toHaveLength(0);

    github.state.runs = [run()];
    const res = await postWebhook('check_suite', fixture('check-suite-success.json'));
    expect(res.status).toBe(200);
    expect(github.state.merges).toHaveLength(1);
    expect(github.state.merges[0]!.sha).toBe(HEAD);
    expect(await orderStates(s.issue.id)).toEqual([
      expect.objectContaining({ state: 'submitted' }),
    ]);
  });

  it('does not merge when autoMerge is off, without a profile, or without a review pass', async () => {
    const off = await setup({ autoMerge: false });
    await off.submitAndPass(github.client);
    expect(github.state.merges).toHaveLength(0);

    await truncateAll(testDb);
    await app.request('/api/v1/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    });
    const noProfile = await setup({ noProfile: true });
    await noProfile.submitAndPass(github.client);
    expect(github.state.merges).toHaveLength(0);

    await truncateAll(testDb);
    await app.request('/api/v1/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    });
    const unreviewed = await setup();
    await unreviewed.submitWork();
    await postWebhook('check_suite', fixture('check-suite-success.json'));
    expect(github.state.merges).toHaveLength(0);
  });

  it('queues one CI repair on a failed check_suite and ignores a redelivery', async () => {
    github.state.runs = [
      run({ name: 'unit', conclusion: 'failure', outputTitle: '2 tests failed', outputSummary: 'a.test.ts > breaks' }),
    ];
    const s = await setup();
    await s.submitWork();

    const raw = fixture('check-suite-failure.json');
    expect((await postWebhook('check_suite', raw)).status).toBe(200);
    expect((await postWebhook('check_suite', raw)).status).toBe(200);

    const states = await orderStates(s.issue.id);
    expect(states.map((o) => o.state)).toEqual(['superseded', 'queued']);
    const cycles = await testDb.select().from(factoryCyclesTable);
    expect(cycles).toHaveLength(1);
    expect(cycles[0]).toMatchObject({ kind: 'ci', headSha: HEAD, state: 'repairing' });
    const summary = await systemComments(s.issue.id, 'CI failed on');
    expect(summary).toHaveLength(1);
    expect(summary[0]!.bodyMd).toBe(`CI failed on ${HEAD.slice(0, 7)}: unit.`);
    expect(github.state.merges).toHaveLength(0);

    const acquired = await createWorkQueueService(testDb).acquire(s.implementer.owner, {
      agentId: s.implementer.agent.id,
      issueKey: s.issue.key,
      requestId: randomUUID(),
    });
    const prompt = acquired.work!.prompt;
    expect(prompt).toContain(`CI failures on ${HEAD.slice(0, 7)}`);
    expect(prompt).toContain('unit: 2 tests failed');
    expect(prompt).toContain('a.test.ts > breaks');
    expect(prompt).toContain('do not open a new one');
  });

  it('holds the order for the owner when the CI repair reaches the cycle cap', async () => {
    github.state.runs = [run({ conclusion: 'failure' })];
    const s = await setup({ cycleCap: 1 });
    await s.submitWork();
    await postWebhook('check_suite', fixture('check-suite-failure.json'));

    expect(await orderStates(s.issue.id)).toEqual([
      expect.objectContaining({ state: 'held', holdReason: 'factory_cycle_cap' }),
    ]);
    const [cycle] = await testDb.select().from(factoryCyclesTable);
    expect(cycle).toMatchObject({ kind: 'ci', state: 'held' });
    const summary = await systemComments(s.issue.id, 'CI failed on');
    expect(summary).toHaveLength(1);
    expect(summary[0]!.bodyMd).toContain('held for the owner');
  });

  it('turns a refused merge on a conflicting branch into one rebase revision', async () => {
    github.state.mergeError = { status: 405 };
    github.state.prAfterMergeFailure = { ...github.state.pr, mergeableState: 'dirty' };
    const s = await setup();
    await s.submitAndPass(github.client);

    expect(github.state.merges).toHaveLength(1);
    expect((await orderStates(s.issue.id)).map((o) => o.state)).toEqual(['superseded', 'queued']);
    const [cycle] = await testDb.select().from(factoryCyclesTable);
    expect(cycle).toMatchObject({ kind: 'conflict', headSha: HEAD });
    const [claim] = await testDb.select().from(pullRequestMergeRequests);
    expect(claim!.outcome).toBe('conflict');
    expect(await systemComments(s.issue.id, 'Merge conflict on')).toHaveLength(1);

    const acquired = await createWorkQueueService(testDb).acquire(s.implementer.owner, {
      agentId: s.implementer.agent.id,
      issueKey: s.issue.key,
      requestId: randomUUID(),
    });
    expect(acquired.work!.prompt).toContain('Rebase `IS-1-managed-task` on `main` and resolve conflicts');
  });

  it('records other merge errors once and retries them only from the reconcile sweep', async () => {
    github.state.mergeError = { status: 403 };
    const s = await setup();
    await s.submitAndPass(github.client);

    const [claim] = await testDb.select().from(pullRequestMergeRequests);
    expect(claim).toMatchObject({ outcome: 'error', errorClass: 'github_403' });
    expect(await systemComments(s.issue.id, 'Auto-merge of')).toHaveLength(1);
    expect((await orderStates(s.issue.id)).map((o) => o.state)).toEqual(['submitted']);

    // Webhook triggers never retry an errored head.
    await postWebhook('check_suite', fixture('check-suite-success.json'));
    expect(github.state.merges).toHaveLength(1);

    github.state.mergeError = undefined;
    const swept = await createFactoryMergeService(testDb, { githubClient: github.client }).sweepProject(
      s.project.id,
    );
    expect(swept).toEqual({ scanned: 1, merged: 1 });
    expect(github.state.merges).toHaveLength(2);
    expect(await systemComments(s.issue.id, 'Auto-merge of')).toHaveLength(1);
  });

  it('the reconcile sweep merges a ready delivery once', async () => {
    github.state.runs = [run({ status: 'queued', conclusion: null })];
    const s = await setup();
    await s.submitAndPass(github.client);
    expect(github.state.merges).toHaveLength(0);

    github.state.runs = [run()];
    const service = createFactoryMergeService(testDb, { githubClient: github.client });
    expect(await service.sweepProject(s.project.id)).toEqual({ scanned: 1, merged: 1 });
    expect(await service.sweepProject(s.project.id)).toEqual({ scanned: 1, merged: 0 });
    expect(github.state.merges).toHaveLength(1);
  });

  it('does nothing without a GitHub client and never breaks the flow', async () => {
    const s = await setup();
    const unconfigured = createApp({
      db: testDb,
      githubWebhookSecret: SECRET,
      githubClient: createGitHubAppClient(null),
    });
    await s.submitAndPass({ ...github.client, mergePullRequest: undefined } as unknown as GitHubAppClient);
    const raw = fixture('check-suite-success.json');
    const res = await unconfigured.request('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'check_suite',
        'x-hub-signature-256': sign(raw),
      },
      body: raw,
    });
    expect(res.status).toBe(200);
    expect(github.state.merges).toHaveLength(0);
    expect(
      await createFactoryMergeService(testDb, { githubClient: null }).sweepProject(s.project.id),
    ).toEqual({ scanned: 0, merged: 0 });
    expect(await testDb.select().from(pullRequestMergeRequests)).toHaveLength(0);
    expect((await orderStates(s.issue.id)).map((o) => o.state)).toEqual(['submitted']);
  });

  describe('a conflict known before the review', () => {
    const dirty = () => {
      github.state.pr = { ...github.state.pr, mergeableState: 'dirty' };
    };
    const states = async (issueId: number) => (await orderStates(issueId)).map((o) => o.state);
    const reviewRows = () => testDb.select().from(reviewRequestsTable);
    /** Submitted while GitHub was not asked, with its review queued. */
    async function submitted(opts: Parameters<typeof setup>[0] = {}) {
      const s = await setup(opts);
      await s.submitWork();
      return s;
    }
    const mergedElsewhere = () =>
      postWebhook(
        'pull_request',
        JSON.stringify({
          action: 'closed',
          repository: { id: 111_001 },
          pull_request: {
            number: 99,
            html_url: 'https://github.com/owner/repo-a/pull/99',
            title: 'other work',
            state: 'closed',
            merged: true,
            merge_commit_sha: 'e'.repeat(40),
            head: { ref: 'other', sha: 'd'.repeat(40) },
            user: { login: 'dev' },
          },
        }),
      );

    it('repairs at submission and disposes the queued review', async () => {
      dirty();
      const s = await setup();
      await s.submitWork(github.client);

      expect(await states(s.issue.id)).toEqual(['superseded', 'queued']);
      expect(await reviewRows()).toEqual([expect.objectContaining({ state: 'cancelled' })]);
      expect(await testDb.select().from(factoryCyclesTable)).toEqual([
        expect.objectContaining({ kind: 'conflict', headSha: HEAD, state: 'repairing' }),
      ]);
      expect(await systemComments(s.issue.id, 'Merge conflict on')).toHaveLength(1);
      expect(github.state.merges).toHaveLength(0);
    });

    it('repairs the submitted delivery after another pull request merges', async () => {
      const s = await setup();
      await s.submitWork(github.client);
      expect(await states(s.issue.id)).toEqual(['submitted']);

      dirty();
      expect((await mergedElsewhere()).status).toBe(200);
      await vi.waitFor(async () => expect(await states(s.issue.id)).toEqual(['superseded', 'queued']));
      expect(await reviewRows()).toEqual([expect.objectContaining({ state: 'cancelled' })]);
    });

    it('looks once more after a merge, when GitHub still reported the old state', async () => {
      const s = await submitted();
      const { service, scheduled } = deferredService();
      expect(await service.handleRepositoryMerged(s.repo.id)).toBe(1);
      expect(await states(s.issue.id)).toEqual(['submitted']);
      expect(scheduled.map((entry) => entry.ms)).toEqual([30_000]);

      dirty();
      await scheduled[0]!.task();
      expect(await states(s.issue.id)).toEqual(['superseded', 'queued']);
      expect(scheduled).toHaveLength(1);
    });

    it('lets a running review finish and repairs on its verdict', async () => {
      const s = await submitted();
      const review = await s.acquireReview();
      dirty();
      const service = createFactoryMergeService(testDb, { githubClient: github.client });

      expect(await service.handleRepositoryMerged(s.repo.id)).toBe(1);
      expect(await states(s.issue.id)).toEqual(['submitted']);
      expect(await testDb.select().from(pullRequestMergeRequests)).toHaveLength(0);

      github.state.runs = [];
      await s.passReview(review.runId, github.client);
      expect(await states(s.issue.id)).toEqual(['superseded', 'queued']);
    });

    it('queues one repair under concurrent triggers', async () => {
      const s = await submitted();
      dirty();
      const service = createFactoryMergeService(testDb, { githubClient: github.client });

      const outcomes = await Promise.all([
        service.repairKnownConflict(s.order.id),
        service.repairKnownConflict(s.order.id),
        service.repairKnownConflict(s.order.id),
      ]);
      expect(outcomes.sort()).toEqual(['repaired', 'skipped', 'skipped']);
      expect(await testDb.select().from(factoryCyclesTable)).toHaveLength(1);
      expect(await systemComments(s.issue.id, 'Merge conflict on')).toHaveLength(1);
    });

    it('looks again while mergeability is unknown, a bounded number of times', async () => {
      const s = await submitted();
      github.state.pr = { ...github.state.pr, mergeableState: 'unknown' };
      const { service, sleeps, scheduled } = deferredService();

      await service.repairKnownConflict(s.order.id);
      expect(sleeps).toEqual([1_000, 2_000]);
      for (let i = 0; i < scheduled.length && i < 10; i++) await scheduled[i]!.task();
      expect(scheduled.map((entry) => entry.ms)).toEqual([30_000, 120_000, 600_000]);
      expect(await states(s.issue.id)).toEqual(['submitted']);

      await service.repairKnownConflict(s.order.id);
      dirty();
      await scheduled.at(-1)!.task();
      expect(await states(s.issue.id)).toEqual(['superseded', 'queued']);
    });

    it('holds the order when the repair reaches the cycle cap', async () => {
      dirty();
      const s = await setup({ cycleCap: 1 });
      await s.submitWork(github.client);
      expect(await orderStates(s.issue.id)).toEqual([
        expect.objectContaining({ state: 'held', holdReason: 'factory_cycle_cap' }),
      ]);
    });

    it.each([
      ['auto-merge is off', { autoMerge: false }, {}],
      ['there is no factory profile', { noProfile: true }, {}],
      ['the head has moved', {}, { headSha: 'c'.repeat(40) }],
    ])('leaves the delivery alone when %s', async (_, opts, pr) => {
      github.state.pr = { ...github.state.pr, mergeableState: 'dirty', ...pr };
      const s = await setup(opts);
      await s.submitWork(github.client);
      expect(await states(s.issue.id)).toEqual(['submitted']);
      expect(await testDb.select().from(factoryCyclesTable)).toHaveLength(0);
    });

    it('records the submission when GitHub fails', async () => {
      const s = await setup();
      await s.submitWork({
        ...github.client,
        async getPullRequest() {
          throw Object.assign(new Error('boom'), { status: 500 });
        },
      });
      expect(await states(s.issue.id)).toEqual(['submitted']);
      expect(await reviewRows()).toEqual([expect.objectContaining({ state: 'pending' })]);
    });
  });

  it('verifies the HMAC before reading a check_suite payload', async () => {
    const raw = fixture('check-suite-success.json');
    expect((await postWebhook('check_suite', raw, 'sha256=' + '0'.repeat(64))).status).toBe(401);
    expect((await postWebhook('check_suite', JSON.stringify({ action: 'requested' }))).status).toBe(204);
    expect(
      (await postWebhook('check_suite', JSON.stringify({ action: 'completed', check_suite: {} }))).status,
    ).toBe(204);
  });
});
