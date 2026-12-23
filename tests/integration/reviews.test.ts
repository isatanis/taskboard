import { createHmac, randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { and, asc, desc, eq } from 'drizzle-orm';
import { setupTestDb, testDb, truncateAll, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import {
  agentRuns,
  agents as agentsTable,
  apiTokens,
  comments as commentsTable,
  deliveries as deliveriesTable,
  deliveryArtifacts as deliveryArtifactsTable,
  factoryCycles as factoryCyclesTable,
  issueLinks as issueLinksTable,
  issues as issuesTable,
  issueQuestions,
  projects,
  repositories,
  reviewRequests as reviewRequestsTable,
  users,
  workEvents,
  workOrders as workOrdersTable,
} from '../../src/server/db/schema.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createDeliveriesService } from '../../src/server/services/deliveries.js';
import { createFactoryProfilesService } from '../../src/server/services/factoryProfiles.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createSkillPacksService } from '../../src/server/services/skillPacks.js';
import { createReconcileDeliveryService } from '../../src/server/services/reconcileDelivery.js';
import { createReviewsService } from '../../src/server/services/reviews.js';
import { createReviewPublishingService } from '../../src/server/services/reviewPublishing.js';
import { createRunsService } from '../../src/server/services/runs.js';
import { createWorkOverviewService } from '../../src/server/services/workOverview.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { createWorkQueueService } from '../../src/server/services/workQueue.js';
import { ApiError } from '../../src/server/lib/errors.js';
import { deriveWorkBranch } from '../../src/server/lib/workBranch.js';
import { buildOutcomeInstructions } from '../../runner/src/outcome.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';
import type {
  AgentModelProfile,
  ReviewVerdict,
  WorkOrderSnapshot,
} from '../../src/shared/contracts.js';

const url = process.env.TEST_DATABASE_URL;
const SECRET = 'test-webhook-secret';
const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery staple';
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const HEAD_C = 'c'.repeat(40);

type App = ReturnType<typeof createApp>;
let app: App;
let session: { cookie: string; csrf: string };
let ownerKey: string;

const PROFILE_IMPLEMENTER: AgentModelProfile = {
  profileId: 'profile-A',
  provider: 'openai',
  model: 'gpt-5.2-2026-01-01',
  reasoningEffort: 'high',
  // Includes `review` deliberately: the same-agent refusal must come
  // from independence enforcement, not from the profile kind gate.
  allowedKinds: ['implement', 'research', 'review'],
  pricingSupported: true,
};

const PROFILE_REVIEWER: AgentModelProfile = {
  ...PROFILE_IMPLEMENTER,
  allowedKinds: ['implement', 'research', 'review'],
};

const PROFILE_A_NO_REVIEW: AgentModelProfile = {
  ...PROFILE_IMPLEMENTER,
  allowedKinds: ['implement', 'research'],
};

const EXACT_A: WorkOrderSnapshot['modelPolicy'] = {
  mode: 'exact',
  profileId: 'profile-A',
  provider: 'openai',
  model: 'gpt-5.2-2026-01-01',
  reasoningEffort: 'high',
  pricingSupported: true,
};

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
  const [user] = await testDb.select().from(users).orderBy(asc(users.id)).limit(1);
  ownerKey = `user:${user!.id}`;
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

async function expectApiError(promise: Promise<unknown>, status: number) {
  const err = await promise.catch((e) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).status).toBe(status);
  return err as ApiError;
}

function sign(raw: string): string {
  return 'sha256=' + createHmac('sha256', SECRET).update(Buffer.from(raw, 'utf8')).digest('hex');
}

async function deliverMerge(repo: typeof repositories.$inferSelect, issueKey: string, headSha: string) {
  const payload = {
    action: 'closed',
    repository: { id: repo.githubRepoId, full_name: repo.githubFullName },
    pull_request: {
      number: 11,
      title: `Fixes ${issueKey}`,
      body: `Fixes ${issueKey}.`,
      html_url: `https://github.com/${repo.githubFullName}/pull/11`,
      state: 'closed',
      merged: true,
      merge_commit_sha: 'e'.repeat(40),
      head: { ref: `${issueKey}-fix`, sha: headSha },
      user: { login: 'dev' },
    },
  };
  const raw = JSON.stringify(payload);
  const res = await app.request('/webhooks/github', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'pull_request',
      'x-hub-signature-256': sign(raw),
    },
    body: raw,
  });
  expect(res.status).toBe(200);
  return res;
}

async function issueRow(issueId: number) {
  const [row] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, issueId));
  return row!;
}

async function orderRow(orderId: number) {
  const [row] = await testDb.select().from(workOrdersTable).where(eq(workOrdersTable.id, orderId));
  return row!;
}

async function reviewRow(id: number) {
  const [row] = await testDb
    .select()
    .from(reviewRequestsTable)
    .where(eq(reviewRequestsTable.id, id));
  return row!;
}

async function acceptedEventCount(orderId: number) {
  const rows = await testDb
    .select()
    .from(workEvents)
    .where(and(eq(workEvents.orderId, orderId), eq(workEvents.kind, 'order_accepted')));
  return rows.length;
}

interface SetupOptions {
  onPrMerged?: 'none' | 'review' | 'done';
  requiresHumanReview?: boolean;
  requiresIndependentReview?: boolean;
  modelPolicy?: WorkOrderSnapshot['modelPolicy'];
  headSha?: string;
  checkResults?: Array<'pass' | 'fail' | 'unknown'>;
  withFactoryProfile?: boolean;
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

  if (opts.withFactoryProfile) {
    const pack = await createSkillPacksService(testDb).register({
      name: 'agent-skills',
      gitUrl: 'https://github.com/isatanis/agent-skills.git',
      pinSha: 'b'.repeat(40),
    });
    await createFactoryProfilesService(testDb).upsert(project!.id, {
      skillPackId: pack.id,
      skillPinSha: pack.pinSha,
      alwaysOnRulePath: 'skills/agent-onboard/agent-autonomy.md',
      roleSkillIds: {
        implementer: ['pre-pr-gate'],
        reviewer: ['team-pr-review'],
        qa: [],
      },
      cycleCap: 5,
    });
  }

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
    requiresHumanReview: opts.requiresHumanReview ?? false,
    requiresIndependentReview: opts.requiresIndependentReview ?? true,
    maxAttempts: 3,
    initialBaseCommits: [],
    modelPolicy: opts.modelPolicy === undefined ? EXACT_A : opts.modelPolicy,
  };
  const order = await createWorkOrdersService(testDb).approve(
    issue.id,
    issue.scopeVersion,
    snapshot,
    ownerKey,
    randomUUID(),
    'implement',
  );

  async function seedAgentRow(displayName: string, profile: AgentModelProfile) {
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
      modelProfile: profile,
    });
    return { token: token!, agent, owner: { tokenId: token!.id, tokenName: token!.name } };
  }

  const implementer = await seedAgentRow('Implementer', PROFILE_IMPLEMENTER);
  const reviewer = await seedAgentRow('Independent reviewer', PROFILE_REVIEWER);

  const queue = createWorkQueueService(testDb);
  const acquired = await queue.acquire(implementer.owner, {
    agentId: implementer.agent.id,
    issueKey: issue.key,
    requestId: randomUUID(),
  });
  expect(acquired.work).not.toBeNull();
  const work = acquired.work!;

  const results = opts.checkResults ?? (['pass', 'pass'] as Array<'pass' | 'fail' | 'unknown'>);
  async function submitWork(headSha: string = opts.headSha ?? HEAD_A, requestId = randomUUID()) {
    return createDeliveriesService(testDb).submit(
      implementer.owner,
      { runId: work.runId, requestId },
      {
        summary: 'Shipped the fix',
        checks: [
          { criterionId: 'c1', result: results[0]!, evidence: 'pr opened' },
          { criterionId: 'c2', result: results[1]!, evidence: 'report attached' },
        ],
        artifacts: [
          {
            role: 'patch-a',
            kind: 'pr' as const,
            value: 'https://github.com/owner/repo-a/pull/11',
            repositoryId: repo!.id,
            headSha,
          },
          { role: 'report', kind: 'report' as const, value: 'Report body' },
        ],
      },
    );
  }

  return {
    project: project!,
    repo: repo!,
    issue,
    order,
    snapshot,
    implementer,
    reviewer,
    queue,
    work,
    submitWork,
    seedAgentRow,
  };
}

async function submitVerdict(opts: {
  reviewerOwner: { tokenId: number; tokenName: string };
  reviewerAgentId: number;
  reviewKey: string;
  verdict: ReviewVerdict;
  findings?: Array<{ criterionId?: string; path?: string; line?: number; message: string }>;
  requestId?: string;
  deliveriesDeps?: Parameters<typeof createDeliveriesService>[1];
}) {
  const queue = createWorkQueueService(testDb);
  const acquired = await queue.acquire(opts.reviewerOwner, {
    agentId: opts.reviewerAgentId,
    issueKey: opts.reviewKey,
    requestId: randomUUID(),
  });
  expect(acquired.work).not.toBeNull();
  const work = acquired.work!;
  const submitted = await createDeliveriesService(testDb, opts.deliveriesDeps).submit(
    opts.reviewerOwner,
    { runId: work.runId, requestId: opts.requestId ?? randomUUID() },
    {
      summary: `Independent review verdict: ${opts.verdict}`,
      checks: [
        { criterionId: 'c1', result: opts.verdict === 'pass' ? 'pass' : 'fail', evidence: 'reviewed' },
        { criterionId: 'c2', result: 'pass', evidence: 'reviewed' },
      ],
      artifacts: [
        {
          role: 'verdict',
          kind: 'report' as const,
          value: JSON.stringify({
            verdict: opts.verdict,
            summary: `Verdict ${opts.verdict} after inspecting the exact revision`,
            findings: opts.findings ?? [],
          }),
        },
      ],
    },
  );
  return { work, submitted };
}

describe.skipIf(!url)('independent reviews (7C)', () => {
  beforeAll(async () => {
    await setupTestDb();
    app = createApp({ db: testDb, githubWebhookSecret: SECRET });
  });
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    await setupSession();
  });

  it('a delivery requiring independent review is not completed by a verified PR merge or self-approval', async () => {
    const s = await setup({ requiresHumanReview: false, requiresIndependentReview: true });
    const submitted = await s.submitWork();
    expect(submitted.issueStatus).toBe('review');
    expect((await orderRow(s.order.id)).state).toBe('submitted');

    // The verified merge alone must not complete it: the independent
    // review gate is missing even though every 4B gate passes.
    await deliverMerge(s.repo, s.issue.key, HEAD_A);
    expect((await orderRow(s.order.id)).state).toBe('submitted');
    expect((await issueRow(s.issue.id)).status).toBe('review');
    const evaluated = await createReconcileDeliveryService(testDb).evaluateDelivery(s.order.id);
    expect(evaluated.blockedReasons).toContain('independent_review_required');
    expect(evaluated.blockedReasons).not.toContain('required_pr_unverified');
    expect(evaluated.verifiedRequiredPrCount).toBe(1);

    // Self-approval by the delivering agent's token is refused, and the
    // owner's manual acceptance is blocked too — revision, not override.
    const reconcile = createReconcileDeliveryService(testDb);
    await expectApiError(
      reconcile.acceptDelivery({
        orderId: s.order.id,
        ownerKey: `token:${s.implementer.token.id}`,
        requestId: randomUUID(),
        expectedDeliveryId: submitted.deliveryId,
      }),
      403,
    );
    const manualErr = await expectApiError(
      reconcile.acceptDelivery({
        orderId: s.order.id,
        ownerKey,
        requestId: randomUUID(),
        expectedDeliveryId: submitted.deliveryId,
      }),
      409,
    );
    expect(manualErr.message).toContain('independent_review_required');
    expect((await orderRow(s.order.id)).state).toBe('submitted');
    expect(await acceptedEventCount(s.order.id)).toBe(0);
  });

  it('preapproval creates a distinct related review issue on the original issue staying submitted', async () => {
    const s = await setup({ requiresIndependentReview: true });
    await s.submitWork();

    const rows = await testDb.select().from(reviewRequestsTable);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.state).toBe('pending');
    expect(row.authorization).toBe('preapproved');
    expect(row.implementerAgentId).toBe(s.implementer.agent.id);
    expect(row.revisionDigest).toMatch(/^[0-9a-f]{64}$/);

    const reviewIssue = await issueRow(row.reviewIssueId);
    expect(reviewIssue.descriptionMd).toContain('\n\n## Criteria\n\n- [');
    expect(reviewIssue.descriptionMd).toContain('\n\n## Delivery summary\n\n> ');
    expect(reviewIssue.key).not.toBe(s.issue.key);
    expect(reviewIssue.parentId).toBeNull();
    expect(reviewIssue.projectId).toBe(s.project.id);
    expect((await orderRow(s.order.id)).state).toBe('submitted');
    expect((await issueRow(s.issue.id)).status).toBe('review');

    const reviewOrder = await orderRow(row.reviewOrderId!);
    expect(reviewOrder.kind).toBe('review');
    expect(reviewOrder.issueId).toBe(row.reviewIssueId);

    const links = await testDb.select().from(issueLinksTable);
    expect(links).toHaveLength(1);
    expect(links[0]!.kind).toBe('related_to');
    expect(new Set([links[0]!.sourceId, links[0]!.targetId])).toEqual(
      new Set([s.issue.id, row.reviewIssueId]),
    );

    // Completing the review issue can never roll up into the source:
    // it is not a sub-issue and has no parent.
    expect(reviewIssue.parentId).toBeNull();
  });

  it('the delivering agent cannot acquire the review (same-agent / self-review rejection)', async () => {
    const s = await setup({ requiresIndependentReview: true });
    await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);

    const err = await expectApiError(
      s.queue.acquire(s.implementer.owner, {
        agentId: s.implementer.agent.id,
        issueKey: reviewIssue.key,
        requestId: randomUUID(),
      }),
      409,
    );
    expect(err.message).toMatch(/same|independent|implementer/i);
    const runs = await testDb
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.orderId, row!.reviewOrderId!));
    expect(runs).toHaveLength(0);

    // An unnamed poll by the implementer never surfaces review work either.
    const poll = await s.queue.acquire(s.implementer.owner, {
      agentId: s.implementer.agent.id,
      requestId: randomUUID(),
    });
    expect(poll.work).toBeNull();
  });

  it('a same-agent verdict submitted by a directly inserted run is refused and records nothing', async () => {
    const s = await setup({ requiresIndependentReview: true });
    await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);

    // Bypass acquisition with a hand-inserted live run for the implementer
    // on the review order (simulating a stolen/buggy session): the submit
    // fence must still refuse the verdict.
    const [run] = await testDb
      .insert(agentRuns)
      .values({
        orderId: row!.reviewOrderId!,
        issueId: row!.reviewIssueId,
        agentId: s.implementer.agent.id,
        ownerTokenId: s.implementer.token.id,
        attempt: 1,
        state: 'running',
        agentDisplayName: 'Implementer',
        expiresAt: new Date(Date.now() + 60 * 60_000),
      })
      .returning();
    await testDb.update(workOrdersTable).set({ state: 'running' }).where(eq(workOrdersTable.id, row!.reviewOrderId!));
    await testDb.update(issuesTable).set({ status: 'in_progress' }).where(eq(issuesTable.id, row!.reviewIssueId));

    const err = await createDeliveriesService(testDb)
      .submit(
        s.implementer.owner,
        { runId: run!.id, requestId: randomUUID() },
        {
          summary: 'Self review pass',
          checks: [
            { criterionId: 'c1', result: 'pass', evidence: 'self' },
            { criterionId: 'c2', result: 'pass', evidence: 'self' },
          ],
          artifacts: [
            {
              role: 'verdict',
              kind: 'report',
              value: JSON.stringify({ verdict: 'pass', summary: 'self pass', findings: [] }),
            },
          ],
        },
      )
      .catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).message).toMatch(/same|independent|implementer/i);
    expect((await reviewRow(row!.id)).state).toBe('pending');
    expect((await reviewRow(row!.id)).verdict).toBeNull();
    const reviewDeliveries = await testDb
      .select()
      .from(deliveriesTable)
      .where(eq(deliveriesTable.orderId, row!.reviewOrderId!));
    expect(reviewDeliveries).toHaveLength(0);
  });

  it('a passing verdict meets only the independent-review gate: unverified PR still blocks, merge then accepts', async () => {
    const s = await setup({ requiresHumanReview: false, requiresIndependentReview: true });
    const submitted = await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);

    const { submitted: verdictDelivery } = await submitVerdict({
      reviewerOwner: s.reviewer.owner,
      reviewerAgentId: s.reviewer.agent.id,
      reviewKey: reviewIssue.key,
      verdict: 'pass',
    });
    expect(verdictDelivery.deliveryId).toBeGreaterThan(0);

    const decided = await reviewRow(row!.id);
    expect(decided.state).toBe('decided');
    expect(decided.verdict).toBe('pass');
    expect(decided.reviewerAgentId).toBe(s.reviewer.agent.id);
    expect(decided.reviewerAgentId).not.toBe(s.implementer.agent.id);
    // The verdict is a fact on the review, not acceptance of the source.
    expect((await orderRow(s.order.id)).state).toBe('submitted');
    expect(await acceptedEventCount(s.order.id)).toBe(0);
    const decidedEvents = await testDb
      .select()
      .from(workEvents)
      .where(and(eq(workEvents.orderId, row!.reviewOrderId!), eq(workEvents.kind, 'review_decided')));
    expect(decidedEvents).toHaveLength(1);

    // required_pr_unverified remains: the pass must not bypass it.
    const reconcile = createReconcileDeliveryService(testDb);
    const beforeMerge = await reconcile.evaluateDelivery(s.order.id);
    expect(beforeMerge.blockedReasons).not.toContain('independent_review_required');
    expect(beforeMerge.blockedReasons).toContain('required_pr_unverified');
    expect(beforeMerge.acceptBlockedReasons).toContain('required_pr_unverified');
    await expectApiError(
      reconcile.acceptDelivery({
        orderId: s.order.id,
        ownerKey,
        requestId: randomUUID(),
        expectedDeliveryId: submitted.deliveryId,
      }),
      409,
    );
    expect((await orderRow(s.order.id)).state).toBe('submitted');

    // Once the verified merge lands, every gate is met and the ordinary
    // auto-acceptance path completes the source (not the verdict itself).
    await deliverMerge(s.repo, s.issue.key, HEAD_A);
    expect((await orderRow(s.order.id)).state).toBe('accepted');
    expect((await issueRow(s.issue.id)).status).toBe('done');
  });

  it('a passing verdict does not bypass human review where the snapshot requires it', async () => {
    const s = await setup({ requiresHumanReview: true, requiresIndependentReview: true });
    const submitted = await s.submitWork();
    await deliverMerge(s.repo, s.issue.key, HEAD_A);
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);
    await submitVerdict({
      reviewerOwner: s.reviewer.owner,
      reviewerAgentId: s.reviewer.agent.id,
      reviewKey: reviewIssue.key,
      verdict: 'pass',
    });

    const reconcile = createReconcileDeliveryService(testDb);
    const evaluated = await reconcile.evaluateDelivery(s.order.id);
    expect(evaluated.blockedReasons).toContain('human_review_required');
    expect(evaluated.blockedReasons).not.toContain('independent_review_required');
    expect((await orderRow(s.order.id)).state).toBe('submitted');

    const accepted = await reconcile.acceptDelivery({
      orderId: s.order.id,
      ownerKey,
      requestId: randomUUID(),
      expectedDeliveryId: submitted.deliveryId,
    });
    expect(accepted.orderState).toBe('accepted');
    expect((await issueRow(s.issue.id)).status).toBe('done');
  });

  it('two racing review requests create exactly one review issue and request row', async () => {
    const s = await setup({ requiresIndependentReview: false });
    const submitted = await s.submitWork();
    const reviews = createReviewsService(testDb);
    const results = await Promise.allSettled([
      reviews.requestReview(submitted.deliveryId, ownerKey, randomUUID(), {}),
      reviews.requestReview(submitted.deliveryId, ownerKey, randomUUID(), {}),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(ApiError);
    expect(((rejected[0] as PromiseRejectedResult).reason as ApiError).status).toBe(409);

    const rows = await testDb.select().from(reviewRequestsTable);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.authorization).toBe('owner_at_review');

    // A sequential third attempt while pending also conflicts.
    await expectApiError(
      reviews.requestReview(submitted.deliveryId, ownerKey, randomUUID(), {}),
      409,
    );
    expect(await testDb.select().from(reviewRequestsTable)).toHaveLength(1);
  });

  it('changed head invalidates a recorded pass before acceptance', async () => {
    const s = await setup({ requiresHumanReview: false, requiresIndependentReview: true });
    const submitted = await s.submitWork();
    await deliverMerge(s.repo, s.issue.key, HEAD_A);
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);
    await submitVerdict({
      reviewerOwner: s.reviewer.owner,
      reviewerAgentId: s.reviewer.agent.id,
      reviewKey: reviewIssue.key,
      verdict: 'pass',
    });

    // The PR head moves after the review: the artifact's claimed head no
    // longer matches the reviewed digest, so the pass is stale.
    await testDb
      .update(deliveryArtifactsTable)
      .set({ headSha: HEAD_B })
      .where(eq(deliveryArtifactsTable.deliveryId, submitted.deliveryId));

    const reconcile = createReconcileDeliveryService(testDb);
    const evaluated = await reconcile.evaluateDelivery(s.order.id);
    expect(evaluated.blockedReasons).toContain('independent_review_stale');
    const err = await expectApiError(
      reconcile.acceptDelivery({
        orderId: s.order.id,
        ownerKey,
        requestId: randomUUID(),
        expectedDeliveryId: submitted.deliveryId,
      }),
      409,
    );
    expect(err.message).toMatch(/independent_review_stale|stale/i);
    expect((await orderRow(s.order.id)).state).toBe('submitted');
  });

  it('changed head before the verdict is refused at recording time', async () => {
    const s = await setup({ requiresIndependentReview: true });
    const submitted = await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);

    const queue = createWorkQueueService(testDb);
    const acquired = await queue.acquire(s.reviewer.owner, {
      agentId: s.reviewer.agent.id,
      issueKey: reviewIssue.key,
      requestId: randomUUID(),
    });
    expect(acquired.work).not.toBeNull();

    // Head moves between request and decision.
    await testDb
      .update(deliveryArtifactsTable)
      .set({ headSha: HEAD_B })
      .where(eq(deliveryArtifactsTable.deliveryId, submitted.deliveryId));

    const err = await createDeliveriesService(testDb)
      .submit(
        s.reviewer.owner,
        { runId: acquired.work!.runId, requestId: randomUUID() },
        {
          summary: 'Review verdict: pass',
          checks: [
            { criterionId: 'c1', result: 'pass', evidence: 'reviewed' },
            { criterionId: 'c2', result: 'pass', evidence: 'reviewed' },
          ],
          artifacts: [
            {
              role: 'verdict',
              kind: 'report',
              value: JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] }),
            },
          ],
        },
      )
      .catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).message).toMatch(/stale|revision|digest/i);
    expect((await reviewRow(row!.id)).state).not.toBe('decided');
    expect((await reviewRow(row!.id)).verdict).toBeNull();
  });

  it('missing exact profile: no derived policy refuses creation as a manual requirement; an explicit exact policy works', async () => {
    const s = await setup({
      requiresIndependentReview: false,
      modelPolicy: { mode: 'allowed', profileIds: ['profile-A'] },
    });
    const submitted = await s.submitWork();
    const reviews = createReviewsService(testDb);

    const err = await expectApiError(
      reviews.requestReview(submitted.deliveryId, ownerKey, randomUUID(), {}),
      409,
    );
    expect(err.message).toMatch(/manual|exact|profile/i);
    expect(await testDb.select().from(reviewRequestsTable)).toHaveLength(0);

    const created = await reviews.requestReview(submitted.deliveryId, ownerKey, randomUUID(), {
      modelPolicy: EXACT_A,
    });
    expect(created.state).toBe('pending');
    const reviewOrder = await orderRow(created.reviewOrderId!);
    expect(reviewOrder.snapshot.modelPolicy).toMatchObject({ mode: 'exact', profileId: 'profile-A' });
  });

  it('stamps the source factory snapshot onto the review order and skill index', async () => {
    const s = await setup({ requiresIndependentReview: true, withFactoryProfile: true });
    expect(s.order.snapshot.skillPin).toEqual({ packId: expect.any(Number), sha: 'b'.repeat(40) });
    expect(s.order.snapshot.roleSkillIds?.reviewer).toEqual(['team-pr-review']);
    expect(s.order.snapshot.alwaysOnRulePath).toBe('skills/agent-onboard/agent-autonomy.md');
    await createAgentsService(testDb).updateAgent(s.reviewer.agent.id, { factoryRole: 'reviewer' });
    // A later profile default must not rewrite the review issue away from
    // the source approval's snapshotted start mode.
    await createFactoryProfilesService(testDb).upsert(s.project.id, {
      roleSkillIds: {
        implementer: ['pre-pr-gate'],
        reviewer: ['team-pr-review'],
        qa: [],
      },
      defaultStartMode: 'human_gated',
    });
    await s.submitWork();

    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewOrder = await orderRow(row!.reviewOrderId!);
    expect(reviewOrder.snapshot.skillPin).toEqual(s.order.snapshot.skillPin);
    expect(reviewOrder.snapshot.roleSkillIds).toEqual(s.order.snapshot.roleSkillIds);
    expect(reviewOrder.snapshot.startMode).toBe(s.order.snapshot.startMode);
    expect(reviewOrder.snapshot.factoryCycleCap).toBe(s.order.snapshot.factoryCycleCap);
    expect(reviewOrder.snapshot.alwaysOnRulePath).toBe(s.order.snapshot.alwaysOnRulePath);

    const reviewIssue = await issueRow(row!.reviewIssueId);
    expect(reviewIssue.startMode).toBe(s.order.snapshot.startMode);
    const acquired = await s.queue.acquire(s.reviewer.owner, {
      agentId: s.reviewer.agent.id,
      issueKey: reviewIssue.key,
      requestId: randomUUID(),
    });
    expect(acquired.work?.projectSlug).toBe(s.project.slug);
    expect(acquired.work?.factoryRole).toBe('reviewer');
    expect(acquired.work?.skillIndex?.skillIds).toContain('team-pr-review');
    expect(acquired.work?.skillIndex?.pinSha).toBe('b'.repeat(40));
    expect(acquired.work?.skillIndex?.role).toBe('reviewer');
  });

  it('a null-role reviewer whose profile allows refine and review acquires the review and gets its skills', async () => {
    const s = await setup({ requiresIndependentReview: true, withFactoryProfile: true });
    await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);
    await createAgentsService(testDb).updateAgent(s.reviewer.agent.id, {
      modelProfile: { ...PROFILE_REVIEWER, allowedKinds: ['refine', 'review'] },
    });
    const [reviewerRow] = await testDb
      .select()
      .from(agentsTable)
      .where(eq(agentsTable.id, s.reviewer.agent.id));
    expect(reviewerRow!.factoryRole).toBeNull();

    const acquired = await s.queue.acquire(s.reviewer.owner, {
      agentId: s.reviewer.agent.id,
      issueKey: reviewIssue.key,
      requestId: randomUUID(),
    });
    expect(acquired.work?.kind).toBe('review');
    expect(acquired.work?.skillIndex).toMatchObject({
      role: 'reviewer',
      skillIds: ['team-pr-review'],
    });
  });

  it('a reviewer whose profile excludes the review kind never receives the work and manual requirement is shown', async () => {
    const s = await setup({ requiresIndependentReview: true });
    await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);

    // A different agent with the same tuple but no `review` allowed kind.
    const [token] = await testDb
      .insert(apiTokens)
      .values({ name: 'no-review', tokenHash: hashToken(`tb_${randomUUID()}`) })
      .returning();
    const noReview = await createAgentsService(testDb).registerAgent({
      tokenId: token!.id,
      displayName: 'No review kinds',
      kind: 'runner',
      enabled: true,
      capacity: 1,
      allowedProjectIds: [s.project.id],
      allowedRepositoryIds: [s.repo.id],
      capabilityLabels: [],
      modelProfile: PROFILE_A_NO_REVIEW,
    });
    const noReviewOwner = { tokenId: token!.id, tokenName: token!.name };
    const err = await expectApiError(
      s.queue.acquire(noReviewOwner, {
        agentId: noReview.id,
        issueKey: reviewIssue.key,
        requestId: randomUUID(),
      }),
      409,
    );
    expect(err.message).toMatch(/profile|review/i);
    void s.reviewer;
  });

  it('an implementer factory role is not an eligible independent reviewer', async () => {
    const s = await setup({ requiresIndependentReview: true });
    await createAgentsService(testDb).updateAgent(s.implementer.agent.id, {
      factoryRole: 'implementer',
    });
    await createAgentsService(testDb).updateAgent(s.reviewer.agent.id, {
      factoryRole: 'implementer',
    });
    await s.submitWork();
    const view = await createReconcileDeliveryService(testDb).getIssueWork(s.issue.id);
    expect(view.independentReview?.state).toBe('pending');
    expect(view.independentReviewManualRequired).toBe(true);

    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);
    await expectApiError(
      s.queue.acquire(s.reviewer.owner, {
        agentId: s.reviewer.agent.id,
        issueKey: reviewIssue.key,
        requestId: randomUUID(),
      }),
      409,
    );

    const overview = await createWorkOverviewService(testDb).getOverview();
    const waiting = overview.sections.needsAttention.items.find(
      (item) => item.issueId === reviewIssue.id,
    );
    expect(waiting?.attentionKind).toBe('model_profile_unavailable');
  });

  it('manual review requirement is reported while no eligible independent reviewer is registered', async () => {
    const s = await setup({ requiresIndependentReview: true });
    await s.submitWork();
    const reconcile = createReconcileDeliveryService(testDb);

    // With the reviewer registered, the pending review has an eligible owner.
    let view = await reconcile.getIssueWork(s.issue.id);
    expect(view.independentReview?.state).toBe('pending');
    expect(view.independentReviewManualRequired).toBe(false);

    // Remove the reviewer registration (agent token revoked + disabled):
    // the requirement falls back to manual review, never a lowered policy.
    await testDb.update(agentsTable).set({ enabled: false }).where(eq(agentsTable.id, s.reviewer.agent.id));
    view = await reconcile.getIssueWork(s.issue.id);
    expect(view.independentReviewManualRequired).toBe(true);
  });

  it('changes_requested auto-revises the source order, blocks acceptance, and a later owner revision still works', async () => {
    const s = await setup({ requiresIndependentReview: true });
    const submitted = await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);
    await submitVerdict({
      reviewerOwner: s.reviewer.owner,
      reviewerAgentId: s.reviewer.agent.id,
      reviewKey: reviewIssue.key,
      verdict: 'changes_requested',
      findings: [
        { criterionId: 'c1', path: 'src/fix.ts', message: 'Null dereference on empty filter set' },
      ],
    });

    const decided = await reviewRow(row!.id);
    expect(decided.verdict).toBe('changes_requested');
    expect(decided.findings).toHaveLength(1);
    expect(decided.findings[0]).toMatchObject({ criterionId: 'c1', path: 'src/fix.ts' });

    const sourceOrders = await testDb
      .select()
      .from(workOrdersTable)
      .where(eq(workOrdersTable.issueId, s.issue.id));
    expect(sourceOrders).toHaveLength(2);
    expect(sourceOrders.find((order) => order.id === s.order.id)?.state).toBe('superseded');
    expect(sourceOrders.find((order) => order.state === 'queued')?.snapshot.objective).toBe(
      s.snapshot.objective,
    );
    const replacement = sourceOrders.find((order) => order.state === 'queued')!;
    expect(replacement.snapshot.factoryCycleCap).toBe(s.order.snapshot.factoryCycleCap ?? 5);
    expect((await issueRow(s.issue.id)).status).toBe('todo');

    const systemComments = await testDb
      .select()
      .from(commentsTable)
      .where(and(eq(commentsTable.issueId, s.issue.id), eq(commentsTable.authorKind, 'system')));
    // One short summary: the findings stay out of the visible timeline.
    const reviewComments = systemComments.filter((comment) =>
      comment.bodyMd.startsWith('Independent review (delivery'),
    );
    expect(reviewComments).toHaveLength(1);
    expect(reviewComments[0]!.bodyMd).toContain('changes_requested, 1 finding(s)');
    expect(systemComments.some((comment) => comment.bodyMd.includes('Null dereference'))).toBe(false);

    const cycles = await testDb
      .select()
      .from(factoryCyclesTable)
      .where(eq(factoryCyclesTable.sourceIssueId, s.issue.id));
    expect(cycles).toHaveLength(1);
    expect(cycles[0]).toMatchObject({
      cycleNumber: 1,
      deliveryId: submitted.deliveryId,
      reviewRequestId: row!.id,
      state: 'repairing',
    });

    const reconcile = createReconcileDeliveryService(testDb);
    await expectApiError(
      reconcile.acceptDelivery({
        orderId: s.order.id,
        ownerKey,
        requestId: randomUUID(),
        expectedDeliveryId: submitted.deliveryId,
      }),
      409,
    );
    await expectApiError(
      reconcile.acceptDelivery({
        orderId: replacement.id,
        ownerKey,
        requestId: randomUUID(),
        expectedDeliveryId: submitted.deliveryId,
      }),
      409,
    );

    // A later submitted replacement can still be owner-revised.
    const acquired = await s.queue.acquire(s.implementer.owner, {
      agentId: s.implementer.agent.id,
      issueKey: s.issue.key,
      requestId: randomUUID(),
    });
    expect(acquired.work?.orderId).toBe(replacement.id);
    const second = await createDeliveriesService(testDb).submit(
      s.implementer.owner,
      { runId: acquired.work!.runId, requestId: randomUUID() },
      {
        summary: 'Shipped the repaired fix',
        checks: [
          { criterionId: 'c1', result: 'pass', evidence: 'pr opened' },
          { criterionId: 'c2', result: 'pass', evidence: 'report attached' },
        ],
        artifacts: [
          {
            role: 'patch-a',
            kind: 'pr' as const,
            value: 'https://github.com/owner/repo-a/pull/11',
            repositoryId: s.repo.id,
            headSha: HEAD_B,
          },
          { role: 'report', kind: 'report' as const, value: 'Report body' },
        ],
      },
    );
    const issueAfterRepair = await issueRow(s.issue.id);
    const ownerReplacement = await createWorkOrdersService(testDb).revise(
      replacement.id,
      ownerKey,
      randomUUID(),
      {
        feedbackMd: 'Owner wants a narrower repair after the automatic revision.',
        expectedScopeVersion: issueAfterRepair.scopeVersion,
        expectedDeliveryId: second.deliveryId,
        snapshot: { ...s.snapshot, objective: 'Ship the fix (owner revision)' },
        kind: 'implement',
      },
    );
    expect(ownerReplacement.state).toBe('queued');
    expect(ownerReplacement.id).not.toBe(replacement.id);
    expect((await orderRow(replacement.id)).state).toBe('superseded');
  });

  it('assigns workBranch once and keeps it through an automatic revision and the next acquisition', async () => {
    const s = await setup({ requiresIndependentReview: true });
    const expected = deriveWorkBranch(s.issue.key, 'Managed task');
    expect(expected).toBe(`${s.issue.key}-managed-task`);
    expect(s.work.workBranch).toBe(expected);
    expect((await issueRow(s.issue.id)).workBranch).toBe(expected);
    expect(s.work.prompt).toContain(`use exactly the branch ${expected} in each repository you change`);

    await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);
    const review = await submitVerdict({
      reviewerOwner: s.reviewer.owner,
      reviewerAgentId: s.reviewer.agent.id,
      reviewKey: reviewIssue.key,
      verdict: 'changes_requested',
      findings: [{ criterionId: 'c1', path: 'src/fix.ts', message: 'Null dereference' }],
    });
    // Review work is read-only and never carries a branch.
    expect(review.work.workBranch).toBeNull();
    expect((await issueRow(reviewIssue.id)).workBranch).toBeNull();

    // The title changing later must not rename the branch of a live PR.
    await testDb.update(issuesTable).set({ title: 'Completely different title' }).where(eq(issuesTable.id, s.issue.id));
    const replacement = (
      await testDb.select().from(workOrdersTable).where(eq(workOrdersTable.issueId, s.issue.id))
    ).find((order) => order.state === 'queued')!;
    const second = await s.queue.acquire(s.implementer.owner, {
      agentId: s.implementer.agent.id,
      issueKey: s.issue.key,
      requestId: randomUUID(),
    });
    expect(second.work?.orderId).toBe(replacement.id);
    expect(second.work?.workBranch).toBe(expected);
    expect(second.work?.prompt).toContain(`use exactly the branch ${expected} in each repository you change`);
    expect((await issueRow(s.issue.id)).workBranch).toBe(expected);
  });

  it('five changes_requested cycles hold the fifth source order at factory_cycle_cap', async () => {
    const s = await setup({ requiresIndependentReview: true });
    let currentOrderId = s.order.id;
    const heads = [HEAD_A, HEAD_B, HEAD_C, 'd'.repeat(40), 'e'.repeat(40)];

    for (let cycle = 1; cycle <= 5; cycle += 1) {
      if (cycle === 1) {
        await s.submitWork(heads[0]);
      } else {
        const acquired = await s.queue.acquire(s.implementer.owner, {
          agentId: s.implementer.agent.id,
          issueKey: s.issue.key,
          requestId: randomUUID(),
        });
        expect(acquired.work?.orderId).toBe(currentOrderId);
        await createDeliveriesService(testDb).submit(
          s.implementer.owner,
          { runId: acquired.work!.runId, requestId: randomUUID() },
          {
            summary: `Shipped cycle ${String(cycle)}`,
            checks: [
              { criterionId: 'c1', result: 'pass', evidence: 'pr opened' },
              { criterionId: 'c2', result: 'pass', evidence: 'report attached' },
            ],
            artifacts: [
              {
                role: 'patch-a',
                kind: 'pr' as const,
                value: 'https://github.com/owner/repo-a/pull/11',
                repositoryId: s.repo.id,
                headSha: heads[cycle - 1],
              },
              { role: 'report', kind: 'report' as const, value: `Report body ${String(cycle)}` },
            ],
          },
        );
      }

      const pending = (await testDb.select().from(reviewRequestsTable)).find(
        (request) => request.sourceOrderId === currentOrderId && request.state === 'pending',
      );
      expect(pending).toBeDefined();
      const reviewIssue = await issueRow(pending!.reviewIssueId);
      await submitVerdict({
        reviewerOwner: s.reviewer.owner,
        reviewerAgentId: s.reviewer.agent.id,
        reviewKey: reviewIssue.key,
        verdict: 'changes_requested',
        findings: [{ criterionId: 'c1', message: `Cycle ${String(cycle)} still failing` }],
      });

      const sourceOrders = await testDb
        .select()
        .from(workOrdersTable)
        .where(eq(workOrdersTable.issueId, s.issue.id));
      if (cycle < 5) {
        expect(sourceOrders).toHaveLength(cycle + 1);
        const queued = sourceOrders.find((order) => order.state === 'queued');
        expect(queued).toBeDefined();
        expect((await orderRow(currentOrderId)).state).toBe('superseded');
        currentOrderId = queued!.id;
      } else {
        expect(sourceOrders).toHaveLength(5);
        expect(sourceOrders.some((order) => order.state === 'queued')).toBe(false);
        const held = await orderRow(currentOrderId);
        expect(held.state).toBe('held');
        expect(held.holdReason).toBe('factory_cycle_cap');
        expect((await issueRow(s.issue.id)).status).toBe('review');
      }
    }

    const cycles = await testDb
      .select()
      .from(factoryCyclesTable)
      .where(eq(factoryCyclesTable.sourceIssueId, s.issue.id));
    expect(cycles).toHaveLength(5);
    expect(cycles.map((cycle) => cycle.cycleNumber).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
    expect(cycles.find((cycle) => cycle.cycleNumber === 5)?.state).toBe('held');

    const overview = await createWorkOverviewService(testDb).getOverview();
    const item = overview.sections.needsAttention.items.find((row) => row.issueId === s.issue.id);
    expect(item?.attentionKind).toBe('held');
    expect(item?.blocker).toBe('factory_cycle_cap');
  });

  it('an owner revision after four factory repairs starts a new cycle cap', async () => {
    const s = await setup({ requiresIndependentReview: true });
    let currentOrderId = s.order.id;
    const heads = [HEAD_A, HEAD_B, HEAD_C, 'd'.repeat(40), 'e'.repeat(40), 'f'.repeat(40)];

    for (let cycle = 1; cycle <= 4; cycle += 1) {
      if (cycle === 1) {
        await s.submitWork(heads[0]);
      } else {
        const acquired = await s.queue.acquire(s.implementer.owner, {
          agentId: s.implementer.agent.id,
          issueKey: s.issue.key,
          requestId: randomUUID(),
        });
        expect(acquired.work?.orderId).toBe(currentOrderId);
        await createDeliveriesService(testDb).submit(
          s.implementer.owner,
          { runId: acquired.work!.runId, requestId: randomUUID() },
          {
            summary: `Shipped cycle ${String(cycle)}`,
            checks: [
              { criterionId: 'c1', result: 'pass', evidence: 'pr opened' },
              { criterionId: 'c2', result: 'pass', evidence: 'report attached' },
            ],
            artifacts: [
              {
                role: 'patch-a',
                kind: 'pr' as const,
                value: 'https://github.com/owner/repo-a/pull/11',
                repositoryId: s.repo.id,
                headSha: heads[cycle - 1],
              },
              { role: 'report', kind: 'report' as const, value: `Report body ${String(cycle)}` },
            ],
          },
        );
      }

      const pending = (await testDb.select().from(reviewRequestsTable)).find(
        (request) => request.sourceOrderId === currentOrderId && request.state === 'pending',
      );
      expect(pending).toBeDefined();
      const reviewIssue = await issueRow(pending!.reviewIssueId);
      await submitVerdict({
        reviewerOwner: s.reviewer.owner,
        reviewerAgentId: s.reviewer.agent.id,
        reviewKey: reviewIssue.key,
        verdict: 'changes_requested',
        findings: [{ criterionId: 'c1', message: `Cycle ${String(cycle)} still failing` }],
      });

      const sourceOrders = await testDb
        .select()
        .from(workOrdersTable)
        .where(eq(workOrdersTable.issueId, s.issue.id));
      const queued = sourceOrders.find((order) => order.state === 'queued');
      expect(queued).toBeDefined();
      currentOrderId = queued!.id;
    }

    const acquiredFifth = await s.queue.acquire(s.implementer.owner, {
      agentId: s.implementer.agent.id,
      issueKey: s.issue.key,
      requestId: randomUUID(),
    });
    expect(acquiredFifth.work?.orderId).toBe(currentOrderId);
    const fifth = await createDeliveriesService(testDb).submit(
      s.implementer.owner,
      { runId: acquiredFifth.work!.runId, requestId: randomUUID() },
      {
        summary: 'Shipped cycle 5 before owner revision',
        checks: [
          { criterionId: 'c1', result: 'pass', evidence: 'pr opened' },
          { criterionId: 'c2', result: 'pass', evidence: 'report attached' },
        ],
        artifacts: [
          {
            role: 'patch-a',
            kind: 'pr' as const,
            value: 'https://github.com/owner/repo-a/pull/11',
            repositoryId: s.repo.id,
            headSha: heads[4],
          },
          { role: 'report', kind: 'report' as const, value: 'Report body 5' },
        ],
      },
    );

    const issueBeforeRevise = await issueRow(s.issue.id);
    const ownerReplacement = await createWorkOrdersService(testDb).revise(
      currentOrderId,
      ownerKey,
      randomUUID(),
      {
        feedbackMd: 'Owner revises scope after four factory repairs.',
        expectedScopeVersion: issueBeforeRevise.scopeVersion,
        expectedDeliveryId: fifth.deliveryId,
        snapshot: { ...s.snapshot, objective: 'Ship the fix (owner revision after four repairs)' },
        kind: 'implement',
      },
    );
    expect(ownerReplacement.state).toBe('queued');
    expect(ownerReplacement.scopeVersion).toBe(issueBeforeRevise.scopeVersion + 1);
    expect((await issueRow(s.issue.id)).scopeVersion).toBe(issueBeforeRevise.scopeVersion + 1);

    const acquiredRevised = await s.queue.acquire(s.implementer.owner, {
      agentId: s.implementer.agent.id,
      issueKey: s.issue.key,
      requestId: randomUUID(),
    });
    expect(acquiredRevised.work?.orderId).toBe(ownerReplacement.id);
    await createDeliveriesService(testDb).submit(
      s.implementer.owner,
      { runId: acquiredRevised.work!.runId, requestId: randomUUID() },
      {
        summary: 'Shipped the owner revision',
        checks: [
          { criterionId: 'c1', result: 'pass', evidence: 'pr opened' },
          { criterionId: 'c2', result: 'pass', evidence: 'report attached' },
        ],
        artifacts: [
          {
            role: 'patch-a',
            kind: 'pr' as const,
            value: 'https://github.com/owner/repo-a/pull/11',
            repositoryId: s.repo.id,
            headSha: heads[5],
          },
          { role: 'report', kind: 'report' as const, value: 'Report body owner revision' },
        ],
      },
    );

    const pendingAfterRevise = (await testDb.select().from(reviewRequestsTable)).find(
      (request) => request.sourceOrderId === ownerReplacement.id && request.state === 'pending',
    );
    expect(pendingAfterRevise).toBeDefined();
    const reviewAfterRevise = await issueRow(pendingAfterRevise!.reviewIssueId);
    await submitVerdict({
      reviewerOwner: s.reviewer.owner,
      reviewerAgentId: s.reviewer.agent.id,
      reviewKey: reviewAfterRevise.key,
      verdict: 'changes_requested',
      findings: [{ criterionId: 'c1', message: 'Owner revision still needs repair' }],
    });

    const held = await orderRow(ownerReplacement.id);
    expect(held.state).not.toBe('held');
    expect(held.holdReason).not.toBe('factory_cycle_cap');
    expect(held.state).toBe('superseded');
    const afterReviseOrders = await testDb
      .select()
      .from(workOrdersTable)
      .where(eq(workOrdersTable.issueId, s.issue.id));
    const queuedAfterRevise = afterReviseOrders.find((order) => order.state === 'queued');
    expect(queuedAfterRevise).toBeDefined();
    expect(queuedAfterRevise!.scopeVersion).toBe(ownerReplacement.scopeVersion);

    const newScopeCycles = await testDb
      .select()
      .from(factoryCyclesTable)
      .where(
        and(
          eq(factoryCyclesTable.sourceIssueId, s.issue.id),
          eq(factoryCyclesTable.scopeVersion, ownerReplacement.scopeVersion),
        ),
      );
    expect(newScopeCycles).toHaveLength(1);
    expect(newScopeCycles[0]).toMatchObject({ cycleNumber: 1, state: 'repairing' });
  });

  it('after the fifth failed cycle the owner can revise the held order', async () => {
    const s = await setup({ requiresIndependentReview: true });
    let currentOrderId = s.order.id;
    const heads = [HEAD_A, HEAD_B, HEAD_C, 'd'.repeat(40), 'e'.repeat(40)];
    let lastDeliveryId = 0;

    for (let cycle = 1; cycle <= 5; cycle += 1) {
      if (cycle === 1) {
        lastDeliveryId = (await s.submitWork(heads[0])).deliveryId;
      } else {
        const acquired = await s.queue.acquire(s.implementer.owner, {
          agentId: s.implementer.agent.id,
          issueKey: s.issue.key,
          requestId: randomUUID(),
        });
        expect(acquired.work?.orderId).toBe(currentOrderId);
        lastDeliveryId = (
          await createDeliveriesService(testDb).submit(
            s.implementer.owner,
            { runId: acquired.work!.runId, requestId: randomUUID() },
            {
              summary: `Shipped cycle ${String(cycle)}`,
              checks: [
                { criterionId: 'c1', result: 'pass', evidence: 'pr opened' },
                { criterionId: 'c2', result: 'pass', evidence: 'report attached' },
              ],
              artifacts: [
                {
                  role: 'patch-a',
                  kind: 'pr' as const,
                  value: 'https://github.com/owner/repo-a/pull/11',
                  repositoryId: s.repo.id,
                  headSha: heads[cycle - 1],
                },
                { role: 'report', kind: 'report' as const, value: `Report body ${String(cycle)}` },
              ],
            },
          )
        ).deliveryId;
      }

      const pending = (await testDb.select().from(reviewRequestsTable)).find(
        (request) => request.sourceOrderId === currentOrderId && request.state === 'pending',
      );
      expect(pending).toBeDefined();
      const reviewIssue = await issueRow(pending!.reviewIssueId);
      await submitVerdict({
        reviewerOwner: s.reviewer.owner,
        reviewerAgentId: s.reviewer.agent.id,
        reviewKey: reviewIssue.key,
        verdict: 'changes_requested',
        findings: [{ criterionId: 'c1', message: `Cycle ${String(cycle)} still failing` }],
      });

      if (cycle < 5) {
        const sourceOrders = await testDb
          .select()
          .from(workOrdersTable)
          .where(eq(workOrdersTable.issueId, s.issue.id));
        const queued = sourceOrders.find((order) => order.state === 'queued');
        expect(queued).toBeDefined();
        currentOrderId = queued!.id;
      }
    }

    const held = await orderRow(currentOrderId);
    expect(held.state).toBe('held');
    expect(held.holdReason).toBe('factory_cycle_cap');

    const issueNow = await issueRow(s.issue.id);
    const [heldDelivery] = await testDb
      .select()
      .from(deliveriesTable)
      .where(eq(deliveriesTable.orderId, currentOrderId))
      .orderBy(desc(deliveriesTable.id))
      .limit(1);
    expect(heldDelivery?.id).toBe(lastDeliveryId);

    const replacement = await createWorkOrdersService(testDb).revise(
      currentOrderId,
      ownerKey,
      randomUUID(),
      {
        feedbackMd: 'Owner revises the held factory-cap order.',
        expectedScopeVersion: issueNow.scopeVersion,
        expectedDeliveryId: heldDelivery!.id,
        snapshot: { ...s.snapshot, objective: 'Ship the fix (revise after cycle cap)' },
        kind: 'implement',
      },
    );
    expect(replacement.state).toBe('queued');
    expect(replacement.id).not.toBe(currentOrderId);
    expect((await orderRow(currentOrderId)).state).toBe('superseded');
    expect((await issueRow(s.issue.id)).status).toBe('todo');
    const sourceOrders = await testDb
      .select()
      .from(workOrdersTable)
      .where(eq(workOrdersTable.issueId, s.issue.id));
    expect(sourceOrders.find((order) => order.state === 'queued')?.id).toBe(replacement.id);
  });

  it('factory changes_requested reports the review issue actual status after disposal', async () => {
    const s = await setup({ requiresIndependentReview: true });
    await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);
    const { submitted } = await submitVerdict({
      reviewerOwner: s.reviewer.owner,
      reviewerAgentId: s.reviewer.agent.id,
      reviewKey: reviewIssue.key,
      verdict: 'changes_requested',
      findings: [{ criterionId: 'c1', message: 'Needs another pass' }],
    });

    expect((await issueRow(reviewIssue.id)).status).toBe('done');
    expect(submitted.issueStatus).toBe('done');
    expect(submitted.issueStatus).toBe((await issueRow(reviewIssue.id)).status);
  });

  it('inconclusive verdict holds the source order for a human and blocks the gate', async () => {
    const s = await setup({ requiresIndependentReview: false });
    const submitted = await s.submitWork();
    const reviews = createReviewsService(testDb);
    const created = await reviews.requestReview(submitted.deliveryId, ownerKey, randomUUID(), {});
    const reviewIssue = await issueRow(created.reviewIssueId);

    await submitVerdict({
      reviewerOwner: s.reviewer.owner,
      reviewerAgentId: s.reviewer.agent.id,
      reviewKey: reviewIssue.key,
      verdict: 'inconclusive',
    });
    expect((await reviewRow(created.id)).verdict).toBe('inconclusive');
    const held = await orderRow(s.order.id);
    expect(held.state).toBe('held');
    expect(held.holdReason).toBe('factory_review_inconclusive');
    expect((await issueRow(s.issue.id)).status).toBe('review');
    const sourceOrders = await testDb
      .select()
      .from(workOrdersTable)
      .where(eq(workOrdersTable.issueId, s.issue.id));
    expect(sourceOrders).toHaveLength(1);

    const reconcile = createReconcileDeliveryService(testDb);
    const evaluated = await reconcile.evaluateDelivery(s.order.id);
    expect(evaluated.blockedReasons.length).toBeGreaterThan(0);
    await expectApiError(
      reconcile.acceptDelivery({
        orderId: s.order.id,
        ownerKey,
        requestId: randomUUID(),
        expectedDeliveryId: submitted.deliveryId,
      }),
      409,
    );

    // The reviewer answered; the page must not claim none is registered.
    const view = await reconcile.getIssueWork(s.issue.id);
    expect(view.independentReview?.verdict).toBe('inconclusive');
    expect(view.independentReviewManualRequired).toBe(false);
    expect(view.availableActions).toEqual(expect.arrayContaining(['revise', 'cancel']));
    expect(view.availableActions).not.toContain('retry');

    const overview = await createWorkOverviewService(testDb).getOverview();
    const item = overview.sections.needsAttention.items.find((row) => row.issueId === s.issue.id);
    expect(item?.attentionKind).toBe('held');
    expect(item?.blocker).toBe('factory_review_inconclusive');
  });

  it('cancelling a manual-only review request restores ordinary manual acceptance', async () => {
    // Research delivery: manual acceptance needs only the evidence gates.
    const [project] = await testDb
      .insert(projects)
      .values({ name: 'R', slug: 'research', keyPrefix: 'RS', executionMode: 'managed' })
      .returning();
    const issue = await insertUnqueuedIssue(testDb, { projectId: project!.id, title: 'Research question' });
    const snapshot: WorkOrderSnapshot = {
      objective: 'Answer the question',
      description: '',
      criteria: [{ id: 'c1', text: 'Report written' }],
      allowedRepositoryIds: [],
      requiredCapabilities: [],
      requiredArtifactRoles: [{ role: 'report', kind: 'report' }],
      requiresHumanReview: true,
      requiresIndependentReview: false,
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
      'research',
    );
    const [token] = await testDb
      .insert(apiTokens)
      .values({ name: 'impl', tokenHash: hashToken(`tb_${randomUUID()}`) })
      .returning();
    const implementer = await createAgentsService(testDb).registerAgent({
      tokenId: token!.id,
      displayName: 'Researcher',
      kind: 'runner',
      enabled: true,
      capacity: 1,
      allowedProjectIds: [project!.id],
      allowedRepositoryIds: [],
      capabilityLabels: [],
      modelProfile: PROFILE_IMPLEMENTER,
    });
    const implOwner = { tokenId: token!.id, tokenName: token!.name };
    const queue = createWorkQueueService(testDb);
    const acquired = await queue.acquire(implOwner, {
      agentId: implementer.id,
      issueKey: issue.key,
      requestId: randomUUID(),
    });
    expect(acquired.work).not.toBeNull();
    const submitted = await createDeliveriesService(testDb).submit(
      implOwner,
      { runId: acquired.work!.runId, requestId: randomUUID() },
      {
        summary: 'Answer ready',
        checks: [{ criterionId: 'c1', result: 'pass', evidence: 'report' }],
        artifacts: [{ role: 'report', kind: 'report', value: 'findings' }],
      },
    );

    const reviews = createReviewsService(testDb);
    const created = await reviews.requestReview(submitted.deliveryId, ownerKey, randomUUID(), {});
    const reconcile = createReconcileDeliveryService(testDb);
    await expectApiError(
      reconcile.acceptDelivery({
        orderId: order.id,
        ownerKey,
        requestId: randomUUID(),
        expectedDeliveryId: submitted.deliveryId,
      }),
      409,
    );

    await reviews.cancelReview(created.id, ownerKey, randomUUID());
    const accepted = await reconcile.acceptDelivery({
      orderId: order.id,
      ownerKey,
      requestId: randomUUID(),
      expectedDeliveryId: submitted.deliveryId,
    });
    expect(accepted.orderState).toBe('accepted');
  });

  it('cancelled parent: requesting after cancellation and verdict after cancellation are refused', async () => {
    // (a) Request after the source was cancelled.
    const s = await setup({ requiresIndependentReview: false });
    const submitted = await s.submitWork();
    await createWorkOrdersService(testDb).cancel(s.order.id, ownerKey, randomUUID());
    expect((await issueRow(s.issue.id)).status).toBe('cancelled');
    const err = await expectApiError(
      createReviewsService(testDb).requestReview(submitted.deliveryId, ownerKey, randomUUID(), {}),
      409,
    );
    expect(err.message).toMatch(/submitted|cancelled|not/i);

    // (b) Verdict attempted after the parent was cancelled mid-review.
    // Fresh database state: the helper seeds fixed slug/key fixtures.
    await truncateAll(testDb);
    await setupSession();
    const s2 = await setup({ requiresIndependentReview: false });
    const submitted2 = await s2.submitWork();
    const created = await createReviewsService(testDb).requestReview(
      submitted2.deliveryId,
      ownerKey,
      randomUUID(),
      {},
    );
    const reviewIssue = await issueRow(created.reviewIssueId);
    const acquired = await s2.queue.acquire(s2.reviewer.owner, {
      agentId: s2.reviewer.agent.id,
      issueKey: reviewIssue.key,
      requestId: randomUUID(),
    });
    expect(acquired.work).not.toBeNull();
    await createWorkOrdersService(testDb).cancel(s2.order.id, ownerKey, randomUUID());
    const verdictErr = await createDeliveriesService(testDb)
      .submit(
        s2.reviewer.owner,
        { runId: acquired.work!.runId, requestId: randomUUID() },
        {
          summary: 'Review verdict: pass',
          checks: [
            { criterionId: 'c1', result: 'pass', evidence: 'reviewed' },
            { criterionId: 'c2', result: 'pass', evidence: 'reviewed' },
          ],
          artifacts: [
            {
              role: 'verdict',
              kind: 'report',
              value: JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] }),
            },
          ],
        },
      )
      .catch((e) => e);
    expect(verdictErr).toBeInstanceOf(ApiError);
    expect((await reviewRow(created.id)).state).not.toBe('decided');
    const reviewDeliveries = await testDb
      .select()
      .from(deliveriesTable)
      .where(eq(deliveriesTable.orderId, created.reviewOrderId!));
    expect(reviewDeliveries).toHaveLength(0);
  });

  it('blocked reviewer: an open question on the review issue blocks acquisition with no run created', async () => {
    const s = await setup({ requiresIndependentReview: true });
    await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);
    await testDb.insert(issueQuestions).values({
      issueId: row!.reviewIssueId,
      authorKind: 'agent',
      questionMd: 'Which revision should be reviewed?',
    });

    await expectApiError(
      s.queue.acquire(s.reviewer.owner, {
        agentId: s.reviewer.agent.id,
        issueKey: reviewIssue.key,
        requestId: randomUUID(),
      }),
      409,
    );
    const runs = await testDb
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.orderId, row!.reviewOrderId!));
    expect(runs).toHaveLength(0);
  });

  it('stale approval: requesting a review for a superseded delivery is refused; the current delivery works', async () => {
    const s = await setup({ requiresIndependentReview: false });
    const first = await s.submitWork();

    const revisedSnapshot: WorkOrderSnapshot = { ...s.snapshot, objective: 'Ship the fix (revision 2)' };
    const replacement = await createWorkOrdersService(testDb).revise(
      s.order.id,
      ownerKey,
      randomUUID(),
      {
        feedbackMd: 'Please redo with the corrected approach.',
        expectedScopeVersion: s.issue.scopeVersion,
        expectedDeliveryId: first.deliveryId,
        snapshot: revisedSnapshot,
        kind: 'implement',
      },
    );
    const acquired = await s.queue.acquire(s.implementer.owner, {
      agentId: s.implementer.agent.id,
      issueKey: s.issue.key,
      requestId: randomUUID(),
    });
    expect(acquired.work?.orderId).toBe(replacement.id);
    const second = await createDeliveriesService(testDb).submit(
      s.implementer.owner,
      { runId: acquired.work!.runId, requestId: randomUUID() },
      {
        summary: 'Shipped revision 2',
        checks: [
          { criterionId: 'c1', result: 'pass', evidence: 'pr' },
          { criterionId: 'c2', result: 'pass', evidence: 'report' },
        ],
        artifacts: [
          {
            role: 'patch-a',
            kind: 'pr',
            value: 'https://github.com/owner/repo-a/pull/12',
            repositoryId: s.repo.id,
            headSha: HEAD_C,
          },
          { role: 'report', kind: 'report', value: 'Report body 2' },
        ],
      },
    );

    const reviews = createReviewsService(testDb);
    await expectApiError(
      reviews.requestReview(first.deliveryId, ownerKey, randomUUID(), {}),
      409,
    );
    const created = await reviews.requestReview(second.deliveryId, ownerKey, randomUUID(), {});
    expect(created.state).toBe('pending');
    expect(created.deliveryId).toBe(second.deliveryId);
  });

  it('review of a review is forbidden', async () => {
    const s = await setup({ requiresIndependentReview: true });
    await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);
    const { submitted: verdictDelivery } = await submitVerdict({
      reviewerOwner: s.reviewer.owner,
      reviewerAgentId: s.reviewer.agent.id,
      reviewKey: reviewIssue.key,
      verdict: 'pass',
    });
    const err = await expectApiError(
      createReviewsService(testDb).requestReview(verdictDelivery.deliveryId, ownerKey, randomUUID(), {}),
      409,
    );
    expect(err.message).toMatch(/review of|review.*verdict|independent review/i);
  });

  it('replay: request and verdict submissions are receipted exactly once', async () => {
    const s = await setup({ requiresIndependentReview: false });
    const submitted = await s.submitWork();
    const reviews = createReviewsService(testDb);
    const requestId = randomUUID();
    const first = await reviews.requestReview(submitted.deliveryId, ownerKey, requestId, {});
    const replay = await reviews.requestReview(submitted.deliveryId, ownerKey, requestId, {});
    expect(replay.id).toBe(first.id);
    expect(await testDb.select().from(reviewRequestsTable)).toHaveLength(1);

    const reviewIssue = await issueRow(first.reviewIssueId);
    const queue = createWorkQueueService(testDb);
    const acquired = await queue.acquire(s.reviewer.owner, {
      agentId: s.reviewer.agent.id,
      issueKey: reviewIssue.key,
      requestId: randomUUID(),
    });
    expect(acquired.work).not.toBeNull();
    const verdictRequestId = randomUUID();
    const submission = {
      summary: 'Review verdict: pass',
      checks: [
        { criterionId: 'c1', result: 'pass' as const, evidence: 'reviewed' },
        { criterionId: 'c2', result: 'pass' as const, evidence: 'reviewed' },
      ],
      artifacts: [
        {
          role: 'verdict',
          kind: 'report' as const,
          value: JSON.stringify({ verdict: 'pass' as const, summary: 'ok', findings: [] }),
        },
      ],
    };
    const deliveries = createDeliveriesService(testDb);
    const firstSubmit = await deliveries.submit(
      s.reviewer.owner,
      { runId: acquired.work!.runId, requestId: verdictRequestId },
      submission,
    );
    const replaySubmit = await deliveries.submit(
      s.reviewer.owner,
      { runId: acquired.work!.runId, requestId: verdictRequestId },
      submission,
    );
    expect(replaySubmit.deliveryId).toBe(firstSubmit.deliveryId);
    const reviewDeliveries = await testDb
      .select()
      .from(deliveriesTable)
      .where(eq(deliveriesTable.orderId, first.reviewOrderId!));
    expect(reviewDeliveries).toHaveLength(1);
    expect((await reviewRow(first.id)).state).toBe('decided');
  });

  it('reviewer context is bounded evidence for the exact revision, read-only, without the implementer session', async () => {
    const s = await setup({ requiresIndependentReview: true });
    await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);

    const acquired = await s.queue.acquire(s.reviewer.owner, {
      agentId: s.reviewer.agent.id,
      issueKey: reviewIssue.key,
      requestId: randomUUID(),
    });
    expect(acquired.work).not.toBeNull();
    const prompt = acquired.work!.prompt;
    expect(prompt).toContain(s.issue.key);
    expect(prompt).toContain(HEAD_A);
    expect(prompt).toContain('Shipped the fix');
    expect(prompt).toContain('c1');
    expect(prompt).toMatch(/read-only/i);
    expect(prompt).toContain('verdict');
    expect(prompt).not.toContain('proposal');
    // The exact-revision initial base commit is the delivery PR head.
    expect(acquired.work!.repositories[0]?.baseSha).toBe(HEAD_A);
  });

  it('HTTP review-request routes drive the same lifecycle and require a session', async () => {
    const s = await setup({ requiresIndependentReview: false });
    const submitted = await s.submitWork();

    // CSRF-valid but session-less: the mutation passes the CSRF
    // mounted before the work routes, then requires a session.
    const unauthRes = await app.request(
      `/api/v1/work/deliveries/${String(submitted.deliveryId)}/review-requests`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `tb_csrf=${session.csrf}`,
          'x-csrf-token': session.csrf,
        },
        body: JSON.stringify({ requestId: randomUUID() }),
      },
    );
    expect(unauthRes.status).toBe(401);

    const createdRes = await req(
      'POST',
      `/api/v1/work/deliveries/${String(submitted.deliveryId)}/review-requests`,
      { requestId: randomUUID() },
    );
    expect(createdRes.status).toBe(201);
    expect(createdRes.body.state).toBe('pending');
    expect(createdRes.body.reviewKey).toBeTruthy();

    const viewRes = await req('GET', `/api/v1/work/issues/${String(s.issue.id)}`);
    expect(viewRes.status).toBe(200);
    expect(viewRes.body.independentReview?.state).toBe('pending');
    expect(viewRes.body.availableActions).toContain('cancel_review');

    const cancelRes = await req('POST', `/api/v1/work/review-requests/${String(createdRes.body.id)}/cancel`, {
      requestId: randomUUID(),
    });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.state).toBe('cancelled');
  });

  it('runner outcome instructions describe the verdict artifact for review runs', () => {
    const text = buildOutcomeInstructions({ runId: 7, resultPath: '/tmp/outcome.json' });
    expect(text).toContain('verdict');
    expect(text).toMatch(/pass.*changes_requested.*inconclusive|changes_requested/s);
  });

  it('a review-kind delivery can never be accepted or revised as implementation', async () => {
    const s = await setup({ requiresIndependentReview: true });
    await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);
    const { submitted: verdictDelivery } = await submitVerdict({
      reviewerOwner: s.reviewer.owner,
      reviewerAgentId: s.reviewer.agent.id,
      reviewKey: reviewIssue.key,
      verdict: 'pass',
    });
    const reconcile = createReconcileDeliveryService(testDb);
    const err = await expectApiError(
      reconcile.acceptDelivery({
        orderId: row!.reviewOrderId!,
        ownerKey,
        requestId: randomUUID(),
        expectedDeliveryId: verdictDelivery.deliveryId,
      }),
      409,
    );
    expect(err.message).toMatch(/verdict|review/i);
    const reviseErr = await expectApiError(
      createWorkOrdersService(testDb).revise(row!.reviewOrderId!, ownerKey, randomUUID(), {
        feedbackMd: 'rework the review',
        expectedScopeVersion: reviewIssue.scopeVersion,
        expectedDeliveryId: verdictDelivery.deliveryId,
        snapshot: s.snapshot,
        kind: 'implement',
      }),
      409,
    );
    expect(reviseErr.message).toMatch(/verdict|review/i);
  });

  // Fix D I5: an explicit policy must never substitute a different
  // profile for a source whose snapshot already carries a resolvable
  // exact/inherit tuple — equal is accepted, different is 409.
  it('I5: explicit policy differing from the source exact tuple is refused; the equal tuple is accepted', async () => {
    const s = await setup({ requiresIndependentReview: false });
    const submitted = await s.submitWork();
    const reviews = createReviewsService(testDb);

    const explicitB = {
      mode: 'exact' as const,
      profileId: 'profile-B',
      provider: 'anthropic',
      model: 'claude-x-2026-01-01',
      reasoningEffort: 'high',
      pricingSupported: true,
    };
    const err = await expectApiError(
      reviews.requestReview(submitted.deliveryId, ownerKey, randomUUID(), {
        modelPolicy: explicitB,
      }),
      409,
    );
    expect(err.message).toMatch(/never substituted|same exact|must equal|source/i);
    expect(await testDb.select().from(reviewRequestsTable)).toHaveLength(0);

    const created = await reviews.requestReview(submitted.deliveryId, ownerKey, randomUUID(), {
      modelPolicy: EXACT_A,
    });
    expect(created.state).toBe('pending');
    const reviewOrder = await orderRow(created.reviewOrderId!);
    expect(reviewOrder.snapshot.modelPolicy).toMatchObject({
      mode: 'exact',
      profileId: 'profile-A',
      provider: 'openai',
      model: 'gpt-5.2-2026-01-01',
    });
  });

  describe('project reviewModelPolicy', () => {
    const PROFILE_CLAUDE: AgentModelProfile = {
      profileId: 'profile-claude',
      provider: 'anthropic',
      model: 'claude-opus-5',
      reasoningEffort: 'high',
      allowedKinds: ['refine', 'review'],
      pricingSupported: true,
    };
    const EXACT_CLAUDE = {
      mode: 'exact' as const,
      profileId: 'profile-claude',
      provider: 'anthropic',
      model: 'claude-opus-5',
      reasoningEffort: 'high',
      pricingSupported: true,
    };

    async function setReviewPolicy(projectId: number, policy: typeof EXACT_CLAUDE | null) {
      await createFactoryProfilesService(testDb).upsert(projectId, {
        roleSkillIds: { implementer: [], reviewer: [], qa: [] },
        reviewModelPolicy: policy,
      });
    }

    it('auto-created review snapshots the configured Claude tuple; only the Claude agent can acquire it', async () => {
      const s = await setup({ requiresIndependentReview: true });
      const claude = await s.seedAgentRow('Claude reviewer', PROFILE_CLAUDE);
      await setReviewPolicy(s.project.id, EXACT_CLAUDE);
      await s.submitWork();

      const [row] = await testDb.select().from(reviewRequestsTable);
      expect(row!.state).toBe('pending');
      const reviewOrder = await orderRow(row!.reviewOrderId!);
      expect(reviewOrder.snapshot.modelPolicy).toMatchObject({
        mode: 'exact',
        profileId: 'profile-claude',
        provider: 'anthropic',
        model: 'claude-opus-5',
      });
      const reviewIssue = await issueRow(row!.reviewIssueId);

      await expectApiError(
        s.queue.acquire(s.implementer.owner, {
          agentId: s.implementer.agent.id,
          issueKey: reviewIssue.key,
          requestId: randomUUID(),
        }),
        409,
      );
      // The grok-style source tuple (profile-A) is not the review tuple either.
      await expectApiError(
        s.queue.acquire(s.reviewer.owner, {
          agentId: s.reviewer.agent.id,
          issueKey: reviewIssue.key,
          requestId: randomUUID(),
        }),
        409,
      );
      const acquired = await s.queue.acquire(claude.owner, {
        agentId: claude.agent.id,
        issueKey: reviewIssue.key,
        requestId: randomUUID(),
      });
      expect(acquired.work).not.toBeNull();
    });

    it('lets a source with an allowed policy be reviewed when reviewModelPolicy is set', async () => {
      const s = await setup({
        requiresIndependentReview: false,
        modelPolicy: { mode: 'allowed', profileIds: ['profile-A'] },
      });
      await s.seedAgentRow('Claude reviewer', PROFILE_CLAUDE);
      const submitted = await s.submitWork();
      const reviews = createReviewsService(testDb);

      await expectApiError(
        reviews.requestReview(submitted.deliveryId, ownerKey, randomUUID(), {}),
        409,
      );
      await setReviewPolicy(s.project.id, EXACT_CLAUDE);
      const created = await reviews.requestReview(submitted.deliveryId, ownerKey, randomUUID(), {});
      expect(created.state).toBe('pending');
      const reviewOrder = await orderRow(created.reviewOrderId!);
      expect(reviewOrder.snapshot.modelPolicy).toMatchObject({
        mode: 'exact',
        profileId: 'profile-claude',
      });
    });

    it('an unresolvable id-only reviewModelPolicy fails the same approval gate; clearing restores source reuse', async () => {
      const s = await setup({ requiresIndependentReview: false });
      const submitted = await s.submitWork();
      const reviews = createReviewsService(testDb);

      // An id-only policy no agent registers cannot be resolved (a tuple is
      // never guessed), exactly as for any other review approval.
      await createFactoryProfilesService(testDb).upsert(s.project.id, {
        roleSkillIds: { implementer: [], reviewer: [], qa: [] },
        reviewModelPolicy: { mode: 'exact', profileId: 'profile-claude' },
      });
      await expectApiError(
        reviews.requestReview(submitted.deliveryId, ownerKey, randomUUID(), {}),
        409,
      );
      expect(await testDb.select().from(reviewRequestsTable)).toHaveLength(0);

      await setReviewPolicy(s.project.id, null);
      const created = await reviews.requestReview(submitted.deliveryId, ownerKey, randomUUID(), {});
      const reviewOrder = await orderRow(created.reviewOrderId!);
      expect(reviewOrder.snapshot.modelPolicy).toMatchObject({
        mode: 'exact',
        profileId: 'profile-A',
      });
    });

    it('an explicit policy still must equal the source policy even when reviewModelPolicy is set', async () => {
      const s = await setup({ requiresIndependentReview: false });
      await s.seedAgentRow('Claude reviewer', PROFILE_CLAUDE);
      await setReviewPolicy(s.project.id, EXACT_CLAUDE);
      const submitted = await s.submitWork();
      await expectApiError(
        createReviewsService(testDb).requestReview(submitted.deliveryId, ownerKey, randomUUID(), {
          modelPolicy: EXACT_CLAUDE,
        }),
        409,
      );
    });
  });

  // Fix D I9: cancelling a review withdraws only OPEN questions and
  // ends waiting_answer runs too; answered Q&A history is preserved.
  it('I9: cancelReview preserves answered questions, withdraws open ones, and ends a waiting_answer run', async () => {
    const s = await setup({ requiresIndependentReview: false });
    await s.submitWork();
    const reviews = createReviewsService(testDb);
    const [firstDelivery] = await testDb
      .select({ id: deliveriesTable.id })
      .from(deliveriesTable)
      .where(eq(deliveriesTable.orderId, s.order.id));
    const created = await reviews.requestReview(firstDelivery!.id, ownerKey, randomUUID(), {});
    const reviewIssue = await issueRow(created.reviewIssueId);
    const runsSvc = createRunsService(testDb);
    const issuesSvc = createIssuesService(testDb);

    const acq1 = await s.queue.acquire(s.reviewer.owner, {
      agentId: s.reviewer.agent.id,
      issueKey: reviewIssue.key,
      requestId: randomUUID(),
    });
    expect(acq1.work).not.toBeNull();
    const q1 = await runsSvc.ask(
      s.reviewer.owner,
      { runId: acq1.work!.runId, requestId: randomUUID() },
      { questionMd: 'Which revision?', handoffMd: 'Checking the head.' },
    );
    await issuesSvc.answerQuestionById(reviewIssue.id, q1.id, { answerMd: 'The submitted head.' });

    const acq2 = await s.queue.acquire(s.reviewer.owner, {
      agentId: s.reviewer.agent.id,
      issueKey: reviewIssue.key,
      requestId: randomUUID(),
    });
    expect(acq2.work).not.toBeNull();
    expect(acq2.work!.runId).not.toBe(acq1.work!.runId);
    const q2 = await runsSvc.ask(
      s.reviewer.owner,
      { runId: acq2.work!.runId, requestId: randomUUID() },
      { questionMd: 'Second question?', handoffMd: 'Still checking.' },
    );

    await reviews.cancelReview(created.id, ownerKey, randomUUID());

    const questions = await testDb
      .select()
      .from(issueQuestions)
      .where(eq(issueQuestions.issueId, reviewIssue.id))
      .orderBy(asc(issueQuestions.id));
    expect(questions).toHaveLength(2);
    expect(questions[0]).toMatchObject({ id: q1.id, status: 'answered' });
    expect(questions[0]!.answerMd).toBe('The submitted head.');
    expect(questions[1]).toMatchObject({ id: q2.id, status: 'withdrawn' });

    const [run2] = await testDb
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, acq2.work!.runId));
    expect(run2!.state).toBe('cancelled');
  });

  // Fix D I6 (pending): cancelling the source terminally dispositions
  // a pending review — request cancelled, review order cancelled,
  // review issue cancelled, review_invalidated fact recorded — and
  // the queued review can no longer be acquired.
  it('I6: cancelling the source cancels a pending review and blocks its acquisition', async () => {
    const s = await setup({ requiresIndependentReview: false });
    const submitted = await s.submitWork();
    const reviews = createReviewsService(testDb);
    const created = await reviews.requestReview(submitted.deliveryId, ownerKey, randomUUID(), {});
    const reviewIssue = await issueRow(created.reviewIssueId);

    await createWorkOrdersService(testDb).cancel(s.order.id, ownerKey, randomUUID());

    const row = await reviewRow(created.id);
    expect(row.state).toBe('cancelled');
    expect((await orderRow(created.reviewOrderId!)).state).toBe('cancelled');
    expect((await issueRow(created.reviewIssueId)).status).toBe('cancelled');
    const invalidated = await testDb
      .select()
      .from(workEvents)
      .where(
        and(eq(workEvents.orderId, created.reviewOrderId!), eq(workEvents.kind, 'review_invalidated')),
      );
    expect(invalidated).toHaveLength(1);

    await expectApiError(
      s.queue.acquire(s.reviewer.owner, {
        agentId: s.reviewer.agent.id,
        issueKey: reviewIssue.key,
        requestId: randomUUID(),
      }),
      409,
    );
    const poll = await s.queue.acquire(s.reviewer.owner, {
      agentId: s.reviewer.agent.id,
      requestId: randomUUID(),
    });
    expect(poll.work).toBeNull();
  });

  // Fix D I6 (b): acquisition refuses a review order whose source is
  // no longer reviewable even when the review order itself is still
  // queued (defense in depth, independent of disposal hooks).
  it('I6: a queued review whose source left submitted/review is never acquirable', async () => {
    const s = await setup({ requiresIndependentReview: false });
    const submitted = await s.submitWork();
    const reviews = createReviewsService(testDb);
    const created = await reviews.requestReview(submitted.deliveryId, ownerKey, randomUUID(), {});
    const reviewIssue = await issueRow(created.reviewIssueId);

    // Simulate a source terminal transition that bypassed lifecycle
    // hooks: source order cancelled + issue cancelled directly.
    await testDb
      .update(workOrdersTable)
      .set({ state: 'cancelled', endedAt: new Date() })
      .where(eq(workOrdersTable.id, s.order.id));
    await testDb
      .update(issuesTable)
      .set({ status: 'cancelled' })
      .where(eq(issuesTable.id, s.issue.id));

    await expectApiError(
      s.queue.acquire(s.reviewer.owner, {
        agentId: s.reviewer.agent.id,
        issueKey: reviewIssue.key,
        requestId: randomUUID(),
      }),
      409,
    );
    const poll = await s.queue.acquire(s.reviewer.owner, {
      agentId: s.reviewer.agent.id,
      requestId: randomUUID(),
    });
    expect(poll.work).toBeNull();
    const runs = await testDb
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.orderId, created.reviewOrderId!));
    expect(runs).toHaveLength(0);
  });

  // Fix D I6 (decided): a passing verdict keeps its fact, is not an
  // awaiting-owner overview item, and the review order ends
  // (superseded) when the source is manually accepted.
  it('I6: decided pass is excluded from owner-review overview and ends when the source is accepted', async () => {
    const s = await setup({ requiresHumanReview: true, requiresIndependentReview: true });
    const submitted = await s.submitWork();
    await deliverMerge(s.repo, s.issue.key, HEAD_A);
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);
    await submitVerdict({
      reviewerOwner: s.reviewer.owner,
      reviewerAgentId: s.reviewer.agent.id,
      reviewKey: reviewIssue.key,
      verdict: 'pass',
    });
    expect((await reviewRow(row!.id)).state).toBe('decided');

    // Decided review delivery: not an awaiting-owner overview item.
    const overview = await createWorkOverviewService(testDb).getOverview();
    const allItems = Object.values(overview.sections).flatMap((page) => page.items);
    expect(allItems.some((item) => item.issueId === row!.reviewIssueId)).toBe(false);

    const accepted = await createReconcileDeliveryService(testDb).acceptDelivery({
      orderId: s.order.id,
      ownerKey,
      requestId: randomUUID(),
      expectedDeliveryId: submitted.deliveryId,
    });
    expect(accepted.orderState).toBe('accepted');

    // Verdict fact retained and queryable; review order ended.
    const decided = await reviewRow(row!.id);
    expect(decided.state).toBe('decided');
    expect(decided.verdict).toBe('pass');
    expect(decided.reviewerAgentId).toBe(s.reviewer.agent.id);
    expect((await orderRow(row!.reviewOrderId!)).state).toBe('superseded');
    expect((await issueRow(row!.reviewIssueId)).status).toBe('done');
    const overviewAfter = await createWorkOverviewService(testDb).getOverview();
    const itemsAfter = Object.values(overviewAfter.sections).flatMap((page) => page.items);
    expect(itemsAfter.some((item) => item.issueId === row!.reviewIssueId)).toBe(false);
    const decidedEvents = await testDb
      .select()
      .from(workEvents)
      .where(and(eq(workEvents.orderId, row!.reviewOrderId!), eq(workEvents.kind, 'review_decided')));
    expect(decidedEvents).toHaveLength(1);
  });

  // Fix D I6 (decided + revise): revising the source supersedes it and
  // ends the decided review order while retaining the verdict fact.
  it('I6: revising the source ends a decided changes_requested review order, verdict retained', async () => {
    const s = await setup({ requiresIndependentReview: true });
    await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);
    await submitVerdict({
      reviewerOwner: s.reviewer.owner,
      reviewerAgentId: s.reviewer.agent.id,
      reviewKey: reviewIssue.key,
      verdict: 'changes_requested',
      findings: [{ criterionId: 'c1', path: 'src/fix.ts', message: 'Broken' }],
    });

    const decided = await reviewRow(row!.id);
    expect(decided.state).toBe('decided');
    expect(decided.verdict).toBe('changes_requested');
    expect((await orderRow(s.order.id)).state).toBe('superseded');
    expect((await orderRow(row!.reviewOrderId!)).state).toBe('superseded');
  });

  // Fix E 7a, revised by Fix I: a decided review whose order already
  // ended via generic supersede relinquished ownership of the review
  // issue at that moment (it fell back to backlog). Later source
  // disposal retains the verdict fact but must NOT complete the issue
  // — the owner triages a backlog issue left behind by a superseded
  // review order; authority now sits with current issue state, not
  // with the historical review.
  it('7a: decided review issue stays backlog on source disposal after generic supersede of the review order', async () => {
    const s = await setup({ requiresIndependentReview: true });
    await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);
    await submitVerdict({
      reviewerOwner: s.reviewer.owner,
      reviewerAgentId: s.reviewer.agent.id,
      reviewKey: reviewIssue.key,
      verdict: 'pass',
    });
    expect((await reviewRow(row!.id)).state).toBe('decided');

    // Generic supersede of the review order itself: order ends, the
    // review issue falls back to backlog (decided fact untouched).
    await createWorkOrdersService(testDb).supersede(row!.reviewOrderId!, ownerKey, randomUUID());
    expect((await orderRow(row!.reviewOrderId!)).state).toBe('superseded');
    expect((await issueRow(row!.reviewIssueId)).status).toBe('backlog');
    expect((await reviewRow(row!.id)).state).toBe('decided');

    // Source disposal (supersede the submitted source order) runs the
    // shared review disposal: the review order already ended, so the
    // issue is left in backlog for owner triage (Fix I) — but the
    // verdict fact is retained exactly as recorded.
    await createWorkOrdersService(testDb).supersede(s.order.id, ownerKey, randomUUID());
    expect((await issueRow(row!.reviewIssueId)).status).toBe('backlog');
    const decided = await reviewRow(row!.id);
    expect(decided.state).toBe('decided');
    expect(decided.verdict).toBe('pass');
  });

  // Fix F (I6 partial): approving a replacement order on the review
  // issue after its review order ended makes the replacement the
  // issue's owner; later source disposal must not force the issue
  // terminal underneath it.
  async function approveReplacementOrder(
    s: Awaited<ReturnType<typeof setup>>,
    reviewIssueId: number,
  ) {
    const current = await issueRow(reviewIssueId);
    return createWorkOrdersService(testDb).approve(
      reviewIssueId,
      current.scopeVersion,
      { ...s.snapshot, objective: 'Replacement work on the same issue' },
      ownerKey,
      randomUUID(),
      'implement',
    );
  }

  async function expectReplacementAcquirable(
    s: Awaited<ReturnType<typeof setup>>,
    replacement: { id: number },
    reviewIssueKey: string,
  ) {
    expect((await orderRow(replacement.id)).state).toBe('queued');
    const acquired = await s.queue.acquire(s.implementer.owner, {
      agentId: s.implementer.agent.id,
      issueKey: reviewIssueKey,
      requestId: randomUUID(),
    });
    expect(acquired.work).not.toBeNull();
    expect(acquired.work!.orderId).toBe(replacement.id);
  }

  // Fix F (decided branch): verdict → generic supersede of the review
  // order → replacement approved on the review issue → source
  // superseded. Disposal used to complete the review issue (`done`)
  // despite the live replacement — a false completion.
  it('F: decided disposal does not complete a review issue owned by a replacement order', async () => {
    const s = await setup({ requiresIndependentReview: true });
    await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);
    await submitVerdict({
      reviewerOwner: s.reviewer.owner,
      reviewerAgentId: s.reviewer.agent.id,
      reviewKey: reviewIssue.key,
      verdict: 'pass',
    });
    expect((await reviewRow(row!.id)).state).toBe('decided');

    await createWorkOrdersService(testDb).supersede(row!.reviewOrderId!, ownerKey, randomUUID());
    expect((await issueRow(row!.reviewIssueId)).status).toBe('backlog');

    const replacement = await approveReplacementOrder(s, row!.reviewIssueId);
    expect((await issueRow(row!.reviewIssueId)).status).toBe('todo');

    await createWorkOrdersService(testDb).supersede(s.order.id, ownerKey, randomUUID());

    // The replacement owns the issue: disposal leaves its status and
    // order untouched, and the verdict fact is retained.
    expect((await issueRow(row!.reviewIssueId)).status).toBe('todo');
    const decided = await reviewRow(row!.id);
    expect(decided.state).toBe('decided');
    expect(decided.verdict).toBe('pass');
    await expectReplacementAcquirable(s, replacement, reviewIssue.key);
  });

  // Fix F (pending branch): an orphaned pending review (its order
  // generically superseded) plus a replacement order on the review
  // issue — source disposal still cancels the request exactly once
  // with its event, but must not cancel the replacement-owned issue.
  it('F: pending disposal does not cancel a review issue owned by a replacement order', async () => {
    const s = await setup({ requiresIndependentReview: true });
    await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);
    expect((await reviewRow(row!.id)).state).toBe('pending');

    await createWorkOrdersService(testDb).supersede(row!.reviewOrderId!, ownerKey, randomUUID());
    expect((await issueRow(row!.reviewIssueId)).status).toBe('backlog');
    expect((await reviewRow(row!.id)).state).toBe('pending');

    const replacement = await approveReplacementOrder(s, row!.reviewIssueId);
    expect((await issueRow(row!.reviewIssueId)).status).toBe('todo');

    await createWorkOrdersService(testDb).supersede(s.order.id, ownerKey, randomUUID());

    expect((await issueRow(row!.reviewIssueId)).status).toBe('todo');
    expect((await reviewRow(row!.id)).state).toBe('cancelled');
    const invalidated = await testDb
      .select()
      .from(workEvents)
      .where(
        and(eq(workEvents.orderId, row!.reviewOrderId!), eq(workEvents.kind, 'review_invalidated')),
      );
    expect(invalidated).toHaveLength(1);
    await expectReplacementAcquirable(s, replacement, reviewIssue.key);
  });

  // Fix H helper: approve a replacement on the former review issue
  // with NO independent-review requirement, run it to acceptance via
  // a verified merge, and assert the review issue completed (`done`)
  // through that accepted replacement order.
  async function approveAndCompleteReplacement(
    s: Awaited<ReturnType<typeof setup>>,
    reviewIssueId: number,
    reviewIssueKey: string,
  ) {
    const current = await issueRow(reviewIssueId);
    const replacement = await createWorkOrdersService(testDb).approve(
      reviewIssueId,
      current.scopeVersion,
      {
        ...s.snapshot,
        objective: 'Replacement work on the same issue',
        requiresIndependentReview: false,
      },
      ownerKey,
      randomUUID(),
      'implement',
    );
    const acquired = await s.queue.acquire(s.implementer.owner, {
      agentId: s.implementer.agent.id,
      issueKey: reviewIssueKey,
      requestId: randomUUID(),
    });
    expect(acquired.work).not.toBeNull();
    const submitted = await createDeliveriesService(testDb).submit(
      s.implementer.owner,
      { runId: acquired.work!.runId, requestId: randomUUID() },
      {
        summary: 'Replacement shipped',
        checks: [
          { criterionId: 'c1', result: 'pass', evidence: 'replacement pr opened' },
          { criterionId: 'c2', result: 'pass', evidence: 'replacement report attached' },
        ],
        artifacts: [
          {
            role: 'patch-a',
            kind: 'pr' as const,
            value: 'https://github.com/owner/repo-a/pull/11',
            repositoryId: s.repo.id,
            headSha: HEAD_B,
          },
          { role: 'report', kind: 'report' as const, value: 'Replacement report' },
        ],
      },
    );
    await deliverMerge(s.repo, reviewIssueKey, HEAD_B);
    expect((await orderRow(replacement.id)).state).toBe('accepted');
    expect((await issueRow(reviewIssueId)).status).toBe('done');
    return { replacement, submitted };
  }

  // Fix F (cancelReview): the explicit owner cancellation has the
  // same ownership guard — the request cancels, but a replacement
  // order owning the review issue is not cancelled underneath.
  it('F: cancelReview does not cancel a review issue owned by a replacement order', async () => {
    const s = await setup({ requiresIndependentReview: true });
    await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);
    expect((await reviewRow(row!.id)).state).toBe('pending');

    await createWorkOrdersService(testDb).supersede(row!.reviewOrderId!, ownerKey, randomUUID());
    expect((await issueRow(row!.reviewIssueId)).status).toBe('backlog');

    const replacement = await approveReplacementOrder(s, row!.reviewIssueId);
    expect((await issueRow(row!.reviewIssueId)).status).toBe('todo');

    await createReviewsService(testDb).cancelReview(row!.id, ownerKey, randomUUID());

    expect((await issueRow(row!.reviewIssueId)).status).toBe('todo');
    expect((await reviewRow(row!.id)).state).toBe('cancelled');
    await expectReplacementAcquirable(s, replacement, reviewIssue.key);
  });

  // Fix H hole 1 (through-acceptance): a replacement implementation
  // order requiring independent review on a former review issue must
  // be reviewable end to end. The historical binding for the old
  // source order is an orphaned `pending` request whose review order
  // already ended; it must not block creating the replacement's own
  // review (auto-created on submit, the shared lockDeliveryContext
  // path also used by explicit requestReview).
  it('H: replacement requiring independent review on an ex-review issue reaches acceptance', async () => {
    const s = await setup({ requiresIndependentReview: true });
    await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);
    expect((await reviewRow(row!.id)).state).toBe('pending');

    // Orphan the historical review: its order ends, the request stays
    // pending, and a replacement (snapshot still requiring
    // independent review) is approved on the same review issue.
    await createWorkOrdersService(testDb).supersede(row!.reviewOrderId!, ownerKey, randomUUID());
    expect((await issueRow(row!.reviewIssueId)).status).toBe('backlog');
    expect((await reviewRow(row!.id)).state).toBe('pending');

    const replacement = await approveReplacementOrder(s, row!.reviewIssueId);
    expect((await issueRow(row!.reviewIssueId)).status).toBe('todo');
    expect(replacement.snapshot.requiresIndependentReview).toBe(true);

    const acquired = await s.queue.acquire(s.implementer.owner, {
      agentId: s.implementer.agent.id,
      issueKey: reviewIssue.key,
      requestId: randomUUID(),
    });
    expect(acquired.work).not.toBeNull();
    expect(acquired.work!.orderId).toBe(replacement.id);
    const submitted = await createDeliveriesService(testDb).submit(
      s.implementer.owner,
      { runId: acquired.work!.runId, requestId: randomUUID() },
      {
        summary: 'Replacement shipped',
        checks: [
          { criterionId: 'c1', result: 'pass', evidence: 'replacement pr opened' },
          { criterionId: 'c2', result: 'pass', evidence: 'replacement report attached' },
        ],
        artifacts: [
          {
            role: 'patch-a',
            kind: 'pr' as const,
            value: 'https://github.com/owner/repo-a/pull/11',
            repositoryId: s.repo.id,
            headSha: HEAD_B,
          },
          { role: 'report', kind: 'report' as const, value: 'Replacement report' },
        ],
      },
    );
    expect(submitted.issueStatus).toBe('review');

    // The submission's preapproved path created the replacement's OWN
    // review binding on a fresh review issue — not blocked by the
    // historical binding from the previous source order.
    const allRows = await testDb.select().from(reviewRequestsTable);
    const replacementReview = allRows.find((r) => r.sourceOrderId === replacement.id);
    expect(replacementReview).toBeDefined();
    expect(replacementReview!.deliveryId).toBe(submitted.deliveryId);
    expect(replacementReview!.state).toBe('pending');
    expect(replacementReview!.reviewIssueId).not.toBe(row!.reviewIssueId);
    const replacementReviewIssue = await issueRow(replacementReview!.reviewIssueId);

    await submitVerdict({
      reviewerOwner: s.reviewer.owner,
      reviewerAgentId: s.reviewer.agent.id,
      reviewKey: replacementReviewIssue.key,
      verdict: 'pass',
    });
    expect((await reviewRow(replacementReview!.id)).state).toBe('decided');
    expect((await reviewRow(replacementReview!.id)).verdict).toBe('pass');

    await deliverMerge(s.repo, reviewIssue.key, HEAD_B);
    expect((await orderRow(replacement.id)).state).toBe('accepted');
    expect((await issueRow(row!.reviewIssueId)).status).toBe('done');
    // The historical request belonged to the old source order, which
    // never ended here, so it is untouched by the replacement's
    // acceptance disposal.
    expect((await reviewRow(row!.id)).state).toBe('pending');
  });

  // Fix H hole 2 (cancelReview): a replacement without an
  // independent-review requirement completes and is accepted (issue
  // `done`); cancelling the historical pending review afterwards
  // must cancel the request but never flip the completed issue to
  // `cancelled`. Fix F's live-order lookup misses this because an
  // accepted order is ended, not live.
  it('H: cancelReview after accepted replacement does not flip a done issue to cancelled', async () => {
    const s = await setup({ requiresIndependentReview: true });
    await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);
    expect((await reviewRow(row!.id)).state).toBe('pending');

    await createWorkOrdersService(testDb).supersede(row!.reviewOrderId!, ownerKey, randomUUID());
    expect((await issueRow(row!.reviewIssueId)).status).toBe('backlog');
    expect((await reviewRow(row!.id)).state).toBe('pending');

    const { replacement } = await approveAndCompleteReplacement(
      s,
      row!.reviewIssueId,
      reviewIssue.key,
    );

    await createReviewsService(testDb).cancelReview(row!.id, ownerKey, randomUUID());

    expect((await reviewRow(row!.id)).state).toBe('cancelled');
    expect((await issueRow(row!.reviewIssueId)).status).toBe('done');
    expect((await orderRow(replacement.id)).state).toBe('accepted');
  });

  // Fix H hole 2 (disposal audit): the pending disposal branch is
  // driven later by the ORIGINAL source order ending, after the
  // replacement on the review issue was already accepted. The
  // request still cancels exactly once, but the done issue must not
  // be flipped to cancelled.
  it('H: source disposal after accepted replacement does not flip a done issue to cancelled', async () => {
    const s = await setup({ requiresIndependentReview: true });
    await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);
    expect((await reviewRow(row!.id)).state).toBe('pending');

    await createWorkOrdersService(testDb).supersede(row!.reviewOrderId!, ownerKey, randomUUID());
    expect((await issueRow(row!.reviewIssueId)).status).toBe('backlog');
    expect((await reviewRow(row!.id)).state).toBe('pending');

    const { replacement } = await approveAndCompleteReplacement(
      s,
      row!.reviewIssueId,
      reviewIssue.key,
    );

    await createWorkOrdersService(testDb).supersede(s.order.id, ownerKey, randomUUID());

    expect((await reviewRow(row!.id)).state).toBe('cancelled');
    const invalidated = await testDb
      .select()
      .from(workEvents)
      .where(
        and(eq(workEvents.orderId, row!.reviewOrderId!), eq(workEvents.kind, 'review_invalidated')),
      );
    expect(invalidated).toHaveLength(1);
    expect((await issueRow(row!.reviewIssueId)).status).toBe('done');
    expect((await orderRow(replacement.id)).state).toBe('accepted');
  });

  // Fix I helper: repurpose the former review issue for unrelated
  // owner work — a real scope edit (title/description/criteria), so
  // `scopeVersion` advances exactly once and the issue stays a
  // backlog draft with no live order.
  async function repurposeReviewIssue(reviewIssueId: number) {
    const before = await issueRow(reviewIssueId);
    await createIssuesService(testDb).updateIssue(reviewIssueId, {
      title: 'Repurposed draft',
      descriptionMd: 'Unrelated owner work',
      acceptanceCriteriaMd: '- [x1] Unrelated criterion',
    });
    const repurposed = await issueRow(reviewIssueId);
    expect(repurposed.status).toBe('backlog');
    expect(repurposed.scopeVersion).toBe(before.scopeVersion + 1);
    expect(repurposed.title).toBe('Repurposed draft');
    return repurposed;
  }

  // Fix I (decided, round-3 scenario): passing verdict → review order
  // superseded (issue → backlog) → owner edits the issue scope for
  // unrelated work → source order superseded. Disposal used to mark
  // the repurposed draft `done` with no evidence or acceptance;
  // under the ownership rule the review order already ended, so
  // disposal retains the verdict fact but must not move the issue.
  it('I: decided disposal does not complete a repurposed review issue whose review order already ended', async () => {
    const s = await setup({ requiresIndependentReview: true });
    await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewIssue = await issueRow(row!.reviewIssueId);
    await submitVerdict({
      reviewerOwner: s.reviewer.owner,
      reviewerAgentId: s.reviewer.agent.id,
      reviewKey: reviewIssue.key,
      verdict: 'pass',
    });
    expect((await reviewRow(row!.id)).state).toBe('decided');

    await createWorkOrdersService(testDb).supersede(row!.reviewOrderId!, ownerKey, randomUUID());
    expect((await orderRow(row!.reviewOrderId!)).state).toBe('superseded');
    expect((await issueRow(row!.reviewIssueId)).status).toBe('backlog');

    const repurposed = await repurposeReviewIssue(row!.reviewIssueId);

    await createWorkOrdersService(testDb).supersede(s.order.id, ownerKey, randomUUID());

    const after = await issueRow(row!.reviewIssueId);
    expect(after.status).toBe('backlog');
    expect(after.scopeVersion).toBe(repurposed.scopeVersion);
    expect(after.title).toBe('Repurposed draft');
    expect(after.descriptionMd).toBe('Unrelated owner work');
    expect(after.acceptanceCriteriaMd).toBe('- [x1] Unrelated criterion');
    const decided = await reviewRow(row!.id);
    expect(decided.state).toBe('decided');
    expect(decided.verdict).toBe('pass');
  });

  // Fix I (pending): pending review → review order superseded →
  // owner edits the issue → source order superseded. The request
  // still cancels with exactly one `review_invalidated` event, but
  // the repurposed draft must not be cancelled underneath the owner.
  it('I: pending disposal does not cancel a repurposed review issue whose review order already ended', async () => {
    const s = await setup({ requiresIndependentReview: true });
    await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    expect((await reviewRow(row!.id)).state).toBe('pending');

    await createWorkOrdersService(testDb).supersede(row!.reviewOrderId!, ownerKey, randomUUID());
    expect((await issueRow(row!.reviewIssueId)).status).toBe('backlog');
    expect((await reviewRow(row!.id)).state).toBe('pending');

    const repurposed = await repurposeReviewIssue(row!.reviewIssueId);

    await createWorkOrdersService(testDb).supersede(s.order.id, ownerKey, randomUUID());

    const after = await issueRow(row!.reviewIssueId);
    expect(after.status).toBe('backlog');
    expect(after.scopeVersion).toBe(repurposed.scopeVersion);
    expect(after.title).toBe('Repurposed draft');
    expect((await reviewRow(row!.id)).state).toBe('cancelled');
    const invalidated = await testDb
      .select()
      .from(workEvents)
      .where(
        and(eq(workEvents.orderId, row!.reviewOrderId!), eq(workEvents.kind, 'review_invalidated')),
      );
    expect(invalidated).toHaveLength(1);
  });

  // Fix I (cancelReview): the same ownership rule binds the explicit
  // owner cancellation — a historical request whose review order
  // already ended still cancels, but a repurposed draft is not
  // cancelled underneath the owner.
  it('I: cancelReview does not cancel a repurposed review issue whose review order already ended', async () => {
    const s = await setup({ requiresIndependentReview: true });
    await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    expect((await reviewRow(row!.id)).state).toBe('pending');

    await createWorkOrdersService(testDb).supersede(row!.reviewOrderId!, ownerKey, randomUUID());
    expect((await issueRow(row!.reviewIssueId)).status).toBe('backlog');
    expect((await reviewRow(row!.id)).state).toBe('pending');

    const repurposed = await repurposeReviewIssue(row!.reviewIssueId);

    await createReviewsService(testDb).cancelReview(row!.id, ownerKey, randomUUID());

    const after = await issueRow(row!.reviewIssueId);
    expect(after.status).toBe('backlog');
    expect(after.scopeVersion).toBe(repurposed.scopeVersion);
    expect(after.title).toBe('Repurposed draft');
    expect((await reviewRow(row!.id)).state).toBe('cancelled');
  });
  describe('GitHub review publishing', () => {
    function fakeGithub(impl?: () => Promise<{ id: number; htmlUrl: string }>) {
      const calls: Array<{
        fullName: string;
        number: number;
        input: { commitId: string; event: string; body: string; comments: unknown[] };
      }> = [];
      return {
        calls,
        client: {
          async createPullRequestReview(
            fullName: string,
            number: number,
            input: { commitId: string; event: string; body: string; comments: unknown[] },
          ) {
            calls.push({ fullName, number, input });
            return impl ? impl() : { id: 4_100_000_000 + calls.length, htmlUrl: `https://github.com/${fullName}/pull/${String(number)}#pullrequestreview-1` };
          },
        },
      };
    }

    async function decide(
      s: Awaited<ReturnType<typeof setup>>,
      verdict: ReviewVerdict,
      deliveriesDeps?: Parameters<typeof createDeliveriesService>[1],
      findings: Array<{ criterionId?: string; path?: string; line?: number; message: string }> = [],
    ) {
      await s.submitWork();
      const [row] = await testDb.select().from(reviewRequestsTable);
      const reviewIssue = await issueRow(row!.reviewIssueId);
      await submitVerdict({
        reviewerOwner: s.reviewer.owner,
        reviewerAgentId: s.reviewer.agent.id,
        reviewKey: reviewIssue.key,
        verdict,
        findings,
        deliveriesDeps,
      });
      return row!;
    }

    it('posts a changes_requested verdict once with inline comments, and replays never repost', async () => {
      const github = fakeGithub();
      const s = await setup({ requiresIndependentReview: true });
      const row = await decide(s, 'changes_requested', { githubClient: github.client }, [
        { criterionId: 'c1', path: 'src/fix.ts', line: 12, message: 'Null dereference on empty filter set' },
        { path: 'src/other.ts', message: 'No line known' },
      ]);

      expect(github.calls).toHaveLength(1);
      const call = github.calls[0]!;
      expect(call).toMatchObject({ fullName: 'owner/repo-a', number: 11 });
      expect(call.input.commitId).toBe(HEAD_A);
      expect(call.input.event).toBe('REQUEST_CHANGES');
      expect(call.input.body).toContain(s.issue.key);
      expect(call.input.body).toContain('src/other.ts: No line known');
      expect(call.input.comments).toEqual([
        { path: 'src/fix.ts', line: 12, body: '[c1] Null dereference on empty filter set' },
      ]);

      const posted = await reviewRow(row.id);
      expect(posted.githubReviewId).toBe(4_100_000_001);
      expect(posted.githubReviewUrl).toContain('/pull/11');

      const reviewComments = await testDb
        .select()
        .from(commentsTable)
        .where(and(eq(commentsTable.issueId, s.issue.id), eq(commentsTable.authorKind, 'system')));
      expect(reviewComments.filter((c) => c.bodyMd.startsWith('Independent review (delivery'))).toHaveLength(1);

      // A second reconcile pass finds nothing to post.
      const retry = await createReviewPublishingService(testDb, {
        githubClient: github.client,
      }).publishPendingForProject(s.project.id);
      expect(retry).toEqual({ scanned: 0, posted: 0 });
      expect(await createReviewPublishingService(testDb, { githubClient: github.client }).publish(row.id)).toBe(
        'skipped',
      );
      expect(github.calls).toHaveLength(1);
    });

    it('posts APPROVE for a pass and COMMENT for an inconclusive verdict', async () => {
      const passGithub = fakeGithub();
      const pass = await setup({ requiresIndependentReview: true });
      await decide(pass, 'pass', { githubClient: passGithub.client });
      expect(passGithub.calls.map((c) => c.input.event)).toEqual(['APPROVE']);

      await truncateAll(testDb);
      await setupSession();
      const inconclusiveGithub = fakeGithub();
      const inconclusive = await setup({ requiresIndependentReview: true });
      await decide(inconclusive, 'inconclusive', { githubClient: inconclusiveGithub.client });
      expect(inconclusiveGithub.calls.map((c) => c.input.event)).toEqual(['COMMENT']);
    });

    it('keeps the verdict and leaves github_review_id null without a client, then converges on reconcile', async () => {
      const s = await setup({ requiresIndependentReview: true });
      const row = await decide(s, 'changes_requested', undefined, [
        { criterionId: 'c1', path: 'src/fix.ts', line: 3, message: 'Broken' },
      ]);
      const decided = await reviewRow(row.id);
      expect(decided.state).toBe('decided');
      expect(decided.verdict).toBe('changes_requested');
      expect(decided.githubReviewId).toBeNull();
      expect(decided.githubReviewUrl).toBeNull();

      // A failing post is retried by the explicit reconcile path.
      let failing = true;
      const github = fakeGithub(async () => {
        if (failing) throw new Error('GitHub is down');
        return { id: 77, htmlUrl: 'https://github.com/owner/repo-a/pull/11#pullrequestreview-77' };
      });
      const publishing = createReviewPublishingService(testDb, { githubClient: github.client });
      expect(await publishing.publish(row.id)).toBe('failed');
      expect((await reviewRow(row.id)).githubReviewId).toBeNull();
      expect((await reviewRow(row.id)).verdict).toBe('changes_requested');

      failing = false;
      expect(await publishing.publishPendingForProject(s.project.id)).toEqual({ scanned: 1, posted: 1 });
      expect((await reviewRow(row.id)).githubReviewId).toBe(77);
      expect(await publishing.publishPendingForProject(s.project.id)).toEqual({ scanned: 0, posted: 0 });
    });

    it('carries the findings and the GitHub review link into the repair order prompt', async () => {
      const github = fakeGithub();
      const s = await setup({ requiresIndependentReview: true });
      await decide(s, 'changes_requested', { githubClient: github.client }, [
        { criterionId: 'c1', path: 'src/fix.ts', line: 12, message: 'Null dereference on empty filter set' },
      ]);

      const acquired = await createWorkQueueService(testDb).acquire(s.implementer.owner, {
        agentId: s.implementer.agent.id,
        issueKey: s.issue.key,
        requestId: randomUUID(),
      });
      const prompt = acquired.work!.prompt;
      expect(prompt).toContain('Independent review requested changes');
      expect(prompt).toContain('src/fix.ts:12: Null dereference on empty filter set');
      expect(prompt).toContain('https://github.com/owner/repo-a/pull/11#pullrequestreview-1');
      expect(prompt).toContain('do not open a new one');
    });

    it('sends the source issue key with review work', async () => {
      const s = await setup({ requiresIndependentReview: true });
      await s.submitWork();
      const [row] = await testDb.select().from(reviewRequestsTable);
      const reviewIssue = await issueRow(row!.reviewIssueId);
      const acquired = await createWorkQueueService(testDb).acquire(s.reviewer.owner, {
        agentId: s.reviewer.agent.id,
        issueKey: reviewIssue.key,
        requestId: randomUUID(),
      });
      expect(acquired.work?.kind).toBe('review');
      expect(acquired.work?.sourceIssueKey).toBe(s.issue.key);
      expect(s.work.sourceIssueKey ?? null).toBeNull();
    });
  });

  it('queues a review of an unprioritised source after urgent work and before new high work', async () => {
    const s = await setup({ requiresIndependentReview: true });
    async function newWork(title: string, priority: 'urgent' | 'high') {
      const issue = await insertUnqueuedIssue(testDb, { projectId: s.project.id, title, priority });
      await createWorkOrdersService(testDb).approve(
        issue.id,
        issue.scopeVersion,
        { ...s.snapshot, requiresIndependentReview: false, modelPolicy: undefined },
        ownerKey,
        randomUUID(),
        'implement',
      );
      return issue;
    }
    const refine = await newWork('New refine', 'high');
    // Approving a real refine order needs a refine profile; only the kind matters to the order.
    await testDb.update(workOrdersTable).set({ kind: 'refine' }).where(eq(workOrdersTable.issueId, refine.id));
    const urgent = await newWork('New urgent', 'urgent');
    await s.submitWork();
    const [row] = await testDb.select().from(reviewRequestsTable);
    const reviewKey = (await issueRow(row!.reviewIssueId)).key;
    const readyKeys = async () =>
      (await createWorkOverviewService(testDb).getOverview()).sections.ready.items.map((item) => item.issueKey);

    expect(await readyKeys()).toEqual([urgent.key, reviewKey, refine.key]);

    // An urgent source makes its review urgent too.
    await testDb.update(issuesTable).set({ priority: 'urgent' }).where(eq(issuesTable.id, s.issue.id));
    expect(await readyKeys()).toEqual([reviewKey, urgent.key, refine.key]);

    await testDb.update(issuesTable).set({ priority: 'none' }).where(eq(issuesTable.id, s.issue.id));
    await testDb.update(issuesTable).set({ priority: 'high' }).where(eq(issuesTable.id, urgent.id));
    const acquired = await s.queue.acquire(s.reviewer.owner, {
      agentId: s.reviewer.agent.id,
      requestId: randomUUID(),
    });
    expect(acquired.work?.issueKey).toBe(reviewKey);
  });
});
