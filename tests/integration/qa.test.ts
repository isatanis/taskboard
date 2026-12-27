import { createHmac, randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { setupTestDb, testDb, truncateAll, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import {
  apiTokens,
  issueLinks,
  issues,
  projects,
  pullRequests,
  qaRequests,
  repositories,
  users,
  workOrders as workOrdersTable,
} from '../../src/server/db/schema.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createDeliveriesService } from '../../src/server/services/deliveries.js';
import { createFactoryProfilesService } from '../../src/server/services/factoryProfiles.js';
import { createReconcileDeliveryService } from '../../src/server/services/reconcileDelivery.js';
import { createRunsService } from '../../src/server/services/runs.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { createWorkOverviewService } from '../../src/server/services/workOverview.js';
import { createWorkQueueService } from '../../src/server/services/workQueue.js';
import { collectPushCandidates } from '../../src/server/services/pushEvents.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';
import type { FactoryRole, WorkOrderSnapshot } from '../../src/shared/contracts.js';
import type { GitHubAppClient } from '../../src/server/github/client.js';

const url = process.env.TEST_DATABASE_URL;
const SECRET = 'test-webhook-secret';
const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery staple';
const HEAD = 'a'.repeat(40);
const MERGE_SHA = 'c'.repeat(40);
const QA_PROFILE = {
  healthUrl: 'https://app.example.com/healthz',
  appUrl: 'https://app.example.com',
  deployTimeoutMs: 600_000,
};

let app: ReturnType<typeof createApp>;
let session: { cookie: string; csrf: string };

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

function filesClient(
  files: Array<{ filename: string; previousFilename?: string | null }>,
  truncated = false,
): GitHubAppClient {
  return {
    async listPullRequestFiles() {
      return {
        files: files.map((file) => ({
          filename: file.filename,
          previousFilename: file.previousFilename ?? null,
        })),
        truncated,
      };
    },
  } as unknown as GitHubAppClient;
}

function sign(raw: string): string {
  return 'sha256=' + createHmac('sha256', SECRET).update(Buffer.from(raw, 'utf8')).digest('hex');
}

function mergedPayload(mergeCommitSha: string | null) {
  return JSON.stringify({
    action: 'closed',
    repository: { id: 111_001, full_name: 'owner/repo-a', html_url: 'https://github.com/owner/repo-a' },
    pull_request: {
      number: 11,
      title: 'Managed task (IS-1)',
      body: 'Fixes IS-1',
      html_url: 'https://github.com/owner/repo-a/pull/11',
      state: 'closed',
      merged: true,
      merge_commit_sha: mergeCommitSha,
      head: { ref: 'IS-1-managed-task', sha: HEAD },
      user: { login: 'dev' },
    },
  });
}

async function postMerged(mergeCommitSha: string | null = MERGE_SHA) {
  const raw = mergedPayload(mergeCommitSha);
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
}

async function setup(opts: { qaProfile?: typeof QA_PROFILE | null } = {}) {
  const [project] = await testDb
    .insert(projects)
    .values({ name: 'Managed', slug: 'managed', keyPrefix: 'IS', executionMode: 'managed', onPrMerged: 'done' })
    .returning();
  const [repo] = await testDb
    .insert(repositories)
    .values({ name: 'A', slug: 'repo-a', githubFullName: 'owner/repo-a', githubRepoId: 111_001, defaultBranch: 'main' })
    .returning();
  await createFactoryProfilesService(testDb).upsert(project!.id, {
    roleSkillIds: { implementer: [], reviewer: [], qa: ['post-deploy-qa'] },
    requiresIndependentReview: false,
    ...(opts.qaProfile === null ? {} : { qaProfile: { ...QA_PROFILE, ...opts.qaProfile } }),
  });
  const [user] = await testDb.select().from(users).orderBy(asc(users.id)).limit(1);
  const ownerKey = `user:${user!.id}`;
  const issue = await insertUnqueuedIssue(testDb, { projectId: project!.id, title: 'Managed task' });
  const snapshot: WorkOrderSnapshot = {
    objective: 'Ship the fix',
    description: '',
    criteria: [
      { id: 'c1', text: 'Fix landed' },
      { id: 'c2', text: 'Neighbouring flow still works' },
    ],
    allowedRepositoryIds: [repo!.id],
    requiredCapabilities: [],
    requiredArtifactRoles: [{ role: 'patch-a', kind: 'pr', repositoryId: repo!.id }],
    requiresHumanReview: false,
    requiresIndependentReview: false,
    maxAttempts: 3,
    initialBaseCommits: [],
  };
  await createWorkOrdersService(testDb).approve(
    issue.id,
    issue.scopeVersion,
    snapshot,
    ownerKey,
    randomUUID(),
    'implement',
  );

  async function seedAgent(displayName: string, role: FactoryRole | null) {
    const [token] = await testDb
      .insert(apiTokens)
      .values({ name: `tok-${randomUUID()}`, tokenHash: hashToken(`tb_${randomUUID()}`) })
      .returning();
    const agents = createAgentsService(testDb);
    const agent = await agents.registerAgent({
      tokenId: token!.id,
      displayName,
      kind: 'runner',
      enabled: true,
      capacity: 1,
      allowedProjectIds: [project!.id],
      allowedRepositoryIds: [repo!.id],
      capabilityLabels: [],
    });
    const updated = role === null ? agent : await agents.updateAgent(agent.id, { factoryRole: role });
    return { agent: updated, owner: { tokenId: token!.id, tokenName: token!.name } };
  }
  const implementer = await seedAgent('Implementer', 'implementer');

  const acquired = await createWorkQueueService(testDb).acquire(implementer.owner, {
    agentId: implementer.agent.id,
    issueKey: issue.key,
    requestId: randomUUID(),
  });
  await createDeliveriesService(testDb).submit(
    implementer.owner,
    { runId: acquired.work!.runId, requestId: randomUUID() },
    {
      summary: 'Shipped the fix',
      checks: [
        { criterionId: 'c1', result: 'pass', evidence: 'pr opened' },
        { criterionId: 'c2', result: 'pass', evidence: 'checked' },
      ],
      artifacts: [
        {
          role: 'patch-a',
          kind: 'pr' as const,
          value: 'https://github.com/owner/repo-a/pull/11',
          repositoryId: repo!.id,
          headSha: HEAD,
        },
      ],
    },
  );
  return { project: project!, repo: repo!, issue, implementer, seedAgent };
}

async function qaRows() {
  return testDb.select().from(qaRequests).orderBy(asc(qaRequests.id));
}

describe.skipIf(!url)('post-deploy QA', () => {
  beforeAll(async () => {
    await setupTestDb();
  });
  afterAll(closeTestDb);

  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb, githubWebhookSecret: SECRET });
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
  });

  it('stores the merged webhook merge_commit_sha and keeps head sha as the merge evidence', async () => {
    await setup();
    await postMerged();
    const [pr] = await testDb.select().from(pullRequests);
    expect(pr!.mergeCommitSha).toBe(MERGE_SHA);
    // First write wins; a redelivery with another value never rewrites it.
    await postMerged('d'.repeat(40));
    const [again] = await testDb.select().from(pullRequests);
    expect(again!.mergeCommitSha).toBe(MERGE_SHA);
  });

  it('creates exactly one linked QA issue and queued qa order when the source is accepted', async () => {
    const s = await setup();
    await postMerged();

    const [source] = await testDb.select().from(issues).where(eq(issues.id, s.issue.id));
    expect(source!.status).toBe('done');
    const rows = await qaRows();
    expect(rows).toHaveLength(1);
    const [qaIssue] = await testDb.select().from(issues).where(eq(issues.id, rows[0]!.qaIssueId));
    expect(qaIssue!.title).toBe('QA: IS-1 Managed task');
    expect(qaIssue!.key).toBe('IS-1-Q1');
    expect(qaIssue!.kind).toBe('qa_step');
    expect(qaIssue!.sourceIssueId).toBe(s.issue.id);
    expect(qaIssue!.parentId).toBeNull();
    expect(qaIssue!.descriptionMd).toContain('\n\n## Deployed app\n\n- App URL: ');
    expect(qaIssue!.descriptionMd).toContain('\n\n## Objective of the change\n\n> ');
    const [qaOrder] = await testDb
      .select()
      .from(workOrdersTable)
      .where(eq(workOrdersTable.id, rows[0]!.qaOrderId!));
    expect(qaOrder).toMatchObject({ kind: 'qa', state: 'queued', issueId: qaIssue!.id });
    expect(qaOrder!.snapshot).toMatchObject({
      objective: 'Verify IS-1 after deploy',
      requiredArtifactRoles: [{ role: 'qa_report', kind: 'report' }],
      criteria: [
        { id: 'c1', text: 'Fix landed' },
        { id: 'c2', text: 'Neighbouring flow still works' },
      ],
      initialBaseCommits: [{ repositoryId: s.repo.id, commitSha: MERGE_SHA }],
      qaTarget: {
        sourceIssueKey: 'IS-1',
        mergeCommitShas: [{ repositoryId: s.repo.id, sha: MERGE_SHA }],
        healthUrl: QA_PROFILE.healthUrl,
        appUrl: QA_PROFILE.appUrl,
        deployTimeoutMs: 600_000,
      },
    });
    const links = await testDb.select().from(issueLinks);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
      kind: 'related_to',
      sourceId: Math.min(s.issue.id, qaIssue!.id),
      targetId: Math.max(s.issue.id, qaIssue!.id),
    });

    // A webhook redelivery or another reconcile pass never creates a second QA issue.
    await postMerged();
    const [sourceOrder] = await testDb
      .select()
      .from(workOrdersTable)
      .where(eq(workOrdersTable.issueId, s.issue.id));
    await createReconcileDeliveryService(testDb).reconcileDelivery(sourceOrder!.id);
    expect(await qaRows()).toHaveLength(1);
    expect(await testDb.select().from(issues)).toHaveLength(2);
  });

  it('creates no QA without a qaProfile or without a recorded merge commit sha', async () => {
    await setup({ qaProfile: null });
    await postMerged();
    expect(await qaRows()).toHaveLength(0);

    await truncateAll(testDb);
    await app.request('/api/v1/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    });
    await setup();
    await postMerged(null);
    expect(await qaRows()).toHaveLength(0);
  });

  it('only a qa-role or unset-role agent acquires a qa order, and the work carries the target', async () => {
    const s = await setup();
    await postMerged();
    const [row] = await qaRows();
    const [qaIssue] = await testDb.select().from(issues).where(eq(issues.id, row!.qaIssueId));
    const queue = createWorkQueueService(testDb);
    const acquire = (a: { agent: { id: number }; owner: { tokenId: number; tokenName: string } }) =>
      queue.acquire(a.owner, {
        agentId: a.agent.id,
        issueKey: qaIssue!.key,
        requestId: randomUUID(),
      });

    const reviewer = await s.seedAgent('Reviewer', 'reviewer');
    await expect(acquire(s.implementer)).rejects.toThrow(/not currently acquirable/);
    await expect(acquire(reviewer)).rejects.toThrow(/not currently acquirable/);

    const qa = await s.seedAgent('QA', 'qa');
    const { work } = await acquire(qa);
    expect(work).toMatchObject({
      kind: 'qa',
      issueKey: qaIssue!.key,
      sourceIssueKey: 'IS-1',
      workBranch: null,
      qaTarget: {
        sourceIssueKey: 'IS-1',
        mergeCommitShas: [{ repositoryId: s.repo.id, sha: MERGE_SHA }],
        healthUrl: QA_PROFILE.healthUrl,
        appUrl: QA_PROFILE.appUrl,
      },
      skillIndex: { role: 'qa', skillIds: ['post-deploy-qa'] },
    });
    expect(work!.repositories[0]!.baseSha).toBe(MERGE_SHA);
    expect(work!.prompt).toContain('read-only');
    expect(work!.prompt).toContain('followups');
    expect(work!.prompt).not.toContain('use exactly the branch');
  });

  it('a null-role agent can take the qa order too', async () => {
    const s = await setup();
    await postMerged();
    const [row] = await qaRows();
    const [qaIssue] = await testDb.select().from(issues).where(eq(issues.id, row!.qaIssueId));
    const open = await s.seedAgent('Unset role', null);
    const { work } = await createWorkQueueService(testDb).acquire(open.owner, {
      agentId: open.agent.id,
      issueKey: qaIssue!.key,
      requestId: randomUUID(),
    });
    expect(work!.kind).toBe('qa');
  });

  it('auto-accepts a submitted QA report even with a failing check, links follow-ups to the source, and never reopens it', async () => {
    const s = await setup();
    await postMerged();
    const [row] = await qaRows();
    const [qaIssue] = await testDb.select().from(issues).where(eq(issues.id, row!.qaIssueId));
    const qa = await s.seedAgent('QA', 'qa');
    const { work } = await createWorkQueueService(testDb).acquire(qa.owner, {
      agentId: qa.agent.id,
      issueKey: qaIssue!.key,
      requestId: randomUUID(),
    });

    const followup = await createRunsService(testDb).createFollowup(
      qa.owner,
      { runId: work!.runId, requestId: randomUUID() },
      { title: 'Save button does nothing', descriptionMd: 'Steps: click save. Expected: saved. Actual: nothing.' },
    );
    expect(followup).toMatchObject({ sourceIssueId: s.issue.id, sourceKey: 'IS-1' });
    const links = await testDb.select().from(issueLinks);
    const followupLink = links.find(
      (l) => l.sourceId === followup.issueId || l.targetId === followup.issueId,
    );
    expect(followupLink).toMatchObject({
      kind: 'related_to',
      sourceId: Math.min(s.issue.id, followup.issueId),
      targetId: Math.max(s.issue.id, followup.issueId),
    });
    const [followupOrder] = await testDb
      .select()
      .from(workOrdersTable)
      .where(eq(workOrdersTable.issueId, followup.issueId));
    expect(followupOrder).toMatchObject({ state: 'queued' });

    const replay = await createRunsService(testDb).createFollowup(
      qa.owner,
      { runId: work!.runId, requestId: randomUUID() },
      { title: 'Second defect', descriptionMd: 'x' },
    );
    expect(replay.sourceKey).toBe('IS-1');

    await createDeliveriesService(testDb).submit(
      qa.owner,
      { runId: work!.runId, requestId: randomUUID() },
      {
        summary: 'QA found one defect',
        checks: [
          { criterionId: 'c1', result: 'fail', evidence: 'save button does nothing' },
          { criterionId: 'c2', result: 'pass', evidence: 'neighbouring flow fine' },
        ],
        artifacts: [{ role: 'qa_report', kind: 'report' as const, value: 'Tested save and list.' }],
      },
    );

    const [qaOrderAfter] = await testDb
      .select()
      .from(workOrdersTable)
      .where(eq(workOrdersTable.id, row!.qaOrderId!));
    expect(qaOrderAfter!.state).toBe('accepted');
    const [qaIssueAfter] = await testDb.select().from(issues).where(eq(issues.id, qaIssue!.id));
    expect(qaIssueAfter!.status).toBe('done');
    const [sourceAfter] = await testDb.select().from(issues).where(eq(issues.id, s.issue.id));
    expect(sourceAfter!.status).toBe('done');
    expect(await qaRows()).toHaveLength(1);
  });

  it('keeps a QA report with an unobserved criterion for the owner, who can accept it', async () => {
    const s = await setup();
    await postMerged();
    const [row] = await qaRows();
    const [qaIssue] = await testDb.select().from(issues).where(eq(issues.id, row!.qaIssueId));
    const qa = await s.seedAgent('QA', 'qa');
    const { work } = await createWorkQueueService(testDb).acquire(qa.owner, {
      agentId: qa.agent.id,
      issueKey: qaIssue!.key,
      requestId: randomUUID(),
    });
    const { deliveryId } = await createDeliveriesService(testDb).submit(
      qa.owner,
      { runId: work!.runId, requestId: randomUUID() },
      {
        summary: 'One criterion needs a signed-in production session',
        checks: [
          { criterionId: 'c1', result: 'pass', evidence: 'local copy: saved' },
          { criterionId: 'c2', result: 'unknown', evidence: 'not observed' },
        ],
        artifacts: [{ role: 'qa_report', kind: 'report' as const, value: 'c2 not observed.' }],
      },
    );

    const orderState = async () =>
      (
        await testDb
          .select()
          .from(workOrdersTable)
          .where(eq(workOrdersTable.id, row!.qaOrderId!))
      )[0]!.state;
    expect(await orderState()).toBe('submitted');
    const overview = await createWorkOverviewService(testDb).getOverview();
    expect(overview.sections.needsAttention.items).toContainEqual(
      expect.objectContaining({
        issueKey: s.issue.key,
        attentionKind: 'owner_review',
        summary: 'QA could not observe criterion c2; read its report, then accept it',
      }),
    );

    const [user] = await testDb.select().from(users).orderBy(asc(users.id)).limit(1);
    await createReconcileDeliveryService(testDb).acceptDelivery({
      orderId: row!.qaOrderId!,
      ownerKey: `user:${user!.id}`,
      requestId: randomUUID(),
      expectedDeliveryId: deliveryId,
    });
    expect(await orderState()).toBe('accepted');
  });

  it('holds the qa order as deploy_not_observed on a non-retryable release and surfaces it', async () => {
    const s = await setup();
    await postMerged();
    const [row] = await qaRows();
    const [qaIssue] = await testDb.select().from(issues).where(eq(issues.id, row!.qaIssueId));
    const qa = await s.seedAgent('QA', 'qa');
    const { work } = await createWorkQueueService(testDb).acquire(qa.owner, {
      agentId: qa.agent.id,
      issueKey: qaIssue!.key,
      requestId: randomUUID(),
    });

    // The caller's retryable=true is clamped: a missing deploy is an environment problem.
    await createRunsService(testDb).release(
      qa.owner,
      { runId: work!.runId, requestId: randomUUID() },
      'deploy_not_observed',
      true,
    );
    const [order] = await testDb
      .select()
      .from(workOrdersTable)
      .where(eq(workOrdersTable.id, row!.qaOrderId!));
    expect(order).toMatchObject({ state: 'held', holdReason: 'deploy_not_observed' });

    const overview = await createWorkOverviewService(testDb).getOverview();
    const item = overview.sections.needsAttention.items.find((i) => i.issueKey === s.issue.key);
    expect(item).toBeDefined();
    expect(item!.summary).toContain('deploy_not_observed');
    expect(await testDb.select().from(issues)).toHaveLength(2);
  });

  it('refuses generic approval and revision of qa orders', async () => {
    const s = await setup();
    const [extra] = [await insertUnqueuedIssue(testDb, { projectId: s.project.id, title: 'Another' })];
    const [user] = await testDb.select().from(users).orderBy(asc(users.id)).limit(1);
    await expect(
      createWorkOrdersService(testDb).approve(
        extra.id,
        extra.scopeVersion,
        undefined,
        `user:${user!.id}`,
        randomUUID(),
        'qa',
      ),
    ).rejects.toThrow(/QA orders are created by the server/);
  });

  it('queues a qa order ahead of earlier new work of a higher priority', async () => {
    const s = await setup();
    await testDb.update(issues).set({ priority: 'low' }).where(eq(issues.id, s.issue.id));
    const fresh = await insertUnqueuedIssue(testDb, { projectId: s.project.id, title: 'New', priority: 'high' });
    const [user] = await testDb.select().from(users).orderBy(asc(users.id)).limit(1);
    const [source] = await testDb.select().from(workOrdersTable).where(eq(workOrdersTable.issueId, s.issue.id));
    await createWorkOrdersService(testDb).approve(
      fresh.id,
      fresh.scopeVersion,
      source!.snapshot,
      `user:${user!.id}`,
      randomUUID(),
      'implement',
    );
    await postMerged();
    const [qa] = await qaRows();
    const [qaIssue] = await testDb.select().from(issues).where(eq(issues.id, qa!.qaIssueId));

    const tester = await s.seedAgent('Tester', null);
    const acquired = await createWorkQueueService(testDb).acquire(tester.owner, {
      agentId: tester.agent.id,
      requestId: randomUUID(),
    });
    expect(acquired.work?.issueKey).toBe(qaIssue!.key);
  });

  it('chooses deploy_check for a low-risk change and full when paths are risky or unreadable', async () => {
    app = createApp({
      db: testDb,
      githubWebhookSecret: SECRET,
      githubClient: filesClient([{ filename: 'docs/runner.md' }, { filename: 'tests/unit/qaRisk.test.ts' }]),
    });
    const low = await setup();
    await postMerged();
    const [lowRow] = await qaRows();
    expect(lowRow!.level).toBe('deploy_check');
    const [lowOrder] = await testDb
      .select()
      .from(workOrdersTable)
      .where(eq(workOrdersTable.id, lowRow!.qaOrderId!));
    expect(lowOrder!.snapshot.qaTarget?.level).toBe('deploy_check');
    expect(lowOrder!.snapshot.criteria).toEqual([
      {
        id: 'deploy',
        text: 'The deployed app reports the merge commit or a descendant and the health URL returns OK',
      },
    ]);
    expect(lowOrder!.snapshot.criteria.map((c) => c.id)).not.toContain('c1');

    await truncateAll(testDb);
    await app.request('/api/v1/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    });
    app = createApp({
      db: testDb,
      githubWebhookSecret: SECRET,
      githubClient: filesClient([{ filename: 'src/server/auth/middleware.ts' }]),
    });
    await setup();
    await postMerged();
    const [risky] = await qaRows();
    expect(risky!.level).toBe('full');

    await truncateAll(testDb);
    await app.request('/api/v1/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    });
    app = createApp({
      db: testDb,
      githubWebhookSecret: SECRET,
      githubClient: filesClient([{ filename: 'docs/runner.md' }], true),
    });
    await setup();
    await postMerged();
    const [unread] = await qaRows();
    expect(unread!.level).toBe('full');
    expect(low.issue.key).toBe('IS-1');
  });

  it('does not create a second automatic QA on a repeated reconcile', async () => {
    app = createApp({
      db: testDb,
      githubWebhookSecret: SECRET,
      githubClient: filesClient([{ filename: 'docs/runner.md' }]),
    });
    const s = await setup();
    await postMerged();
    expect(await qaRows()).toHaveLength(1);
    const [sourceOrder] = await testDb
      .select()
      .from(workOrdersTable)
      .where(eq(workOrdersTable.issueId, s.issue.id));
    await createReconcileDeliveryService(testDb, {
      githubClient: filesClient([{ filename: 'docs/runner.md' }]),
    }).reconcileDelivery(sourceOrder!.id);
    expect(await qaRows()).toHaveLength(1);
  });

  it('auto-accepts a successful deploy check and never claims product criteria were tested', async () => {
    app = createApp({
      db: testDb,
      githubWebhookSecret: SECRET,
      githubClient: filesClient([{ filename: 'docs/runner.md' }]),
    });
    const s = await setup();
    await postMerged();
    const [row] = await qaRows();
    const [qaIssue] = await testDb.select().from(issues).where(eq(issues.id, row!.qaIssueId));
    const qa = await s.seedAgent('QA', 'qa');
    const { work } = await createWorkQueueService(testDb).acquire(qa.owner, {
      agentId: qa.agent.id,
      issueKey: qaIssue!.key,
      requestId: randomUUID(),
    });
    expect(work!.qaTarget?.level).toBe('deploy_check');
    await createDeliveriesService(testDb).submit(
      qa.owner,
      { runId: work!.runId, requestId: randomUUID() },
      {
        summary: 'Deploy check: health URL returned OK. Product criteria were not tested.',
        checks: [{ criterionId: 'deploy', result: 'pass', evidence: 'health OK' }],
        artifacts: [{ role: 'qa_report', kind: 'report' as const, value: 'Deploy observed.' }],
      },
    );
    const [qaOrderAfter] = await testDb
      .select()
      .from(workOrdersTable)
      .where(eq(workOrdersTable.id, row!.qaOrderId!));
    expect(qaOrderAfter!.state).toBe('accepted');
  });

  it('lets the owner request a second full QA, refuses a duplicate, and rejects an API token', async () => {
    app = createApp({
      db: testDb,
      githubWebhookSecret: SECRET,
      githubClient: filesClient([{ filename: 'docs/runner.md' }]),
    });
    const loginRes = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    });
    expect(loginRes.status).toBe(200);
    const cookies = cookieMap(loginRes);
    session = {
      cookie: `tb_session=${cookies.get('tb_session')}; tb_csrf=${cookies.get('tb_csrf')}`,
      csrf: cookies.get('tb_csrf')!,
    };
    const s = await setup();
    await postMerged();
    expect(await qaRows()).toHaveLength(1);

    const view = await app.request(`/api/v1/work/issues/${String(s.issue.id)}`, {
      headers: { cookie: session.cookie },
    });
    expect(view.status).toBe(200);
    const viewBody = (await view.json()) as { canRequestFullQa: boolean; steps: Array<{ qa: { level: string } | null }> };
    expect(viewBody.canRequestFullQa).toBe(true);
    expect(viewBody.steps[0]?.qa?.level).toBe('deploy_check');

    const created = await app.request(`/api/v1/work/issues/${String(s.issue.id)}/full-qa`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: session.cookie,
        'x-csrf-token': session.csrf,
      },
      body: JSON.stringify({ requestId: randomUUID() }),
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { qaIssueKey: string };
    expect(createdBody.qaIssueKey).toBe('IS-1-Q2');
    const rows = await qaRows();
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ origin: 'owner', level: 'full' });

    const duplicate = await app.request(`/api/v1/work/issues/${String(s.issue.id)}/full-qa`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: session.cookie,
        'x-csrf-token': session.csrf,
      },
      body: JSON.stringify({ requestId: randomUUID() }),
    });
    expect(duplicate.status).toBe(409);
    expect(((await duplicate.json()) as { error: string }).error).toMatch(/already open/);

    const token = `tb_${randomUUID()}`;
    await testDb.insert(apiTokens).values({ name: 't', tokenHash: hashToken(token) });
    const bearer = await app.request(`/api/v1/work/issues/${String(s.issue.id)}/full-qa`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ requestId: randomUUID() }),
    });
    expect([401, 403]).toContain(bearer.status);
  });

  it('refuses a full QA request when there is no qaProfile or no recorded merge commit', async () => {
    const setupRes = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    });
    expect(setupRes.status).toBe(200);
    const cookies = cookieMap(setupRes);
    session = {
      cookie: `tb_session=${cookies.get('tb_session')}; tb_csrf=${cookies.get('tb_csrf')}`,
      csrf: cookies.get('tb_csrf')!,
    };
    const noProfile = await setup({ qaProfile: null });
    await postMerged();
    const refusedProfile = await app.request(`/api/v1/work/issues/${String(noProfile.issue.id)}/full-qa`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: session.cookie,
        'x-csrf-token': session.csrf,
      },
      body: JSON.stringify({ requestId: randomUUID() }),
    });
    expect(refusedProfile.status).toBe(409);
    expect(((await refusedProfile.json()) as { error: string }).error).toMatch(/no QA profile/);

    await truncateAll(testDb);
    const again = await app.request('/api/v1/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    });
    const againCookies = cookieMap(again);
    session = {
      cookie: `tb_session=${againCookies.get('tb_session')}; tb_csrf=${againCookies.get('tb_csrf')}`,
      csrf: againCookies.get('tb_csrf')!,
    };
    const noMerge = await setup();
    await postMerged(null);
    const refusedMerge = await app.request(`/api/v1/work/issues/${String(noMerge.issue.id)}/full-qa`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: session.cookie,
        'x-csrf-token': session.csrf,
      },
      body: JSON.stringify({ requestId: randomUUID() }),
    });
    expect(refusedMerge.status).toBe(409);
    expect(((await refusedMerge.json()) as { error: string }).error).toMatch(/merge commit/);
  });

  it('produces an owner push candidate when a deploy check is held', async () => {
    app = createApp({
      db: testDb,
      githubWebhookSecret: SECRET,
      githubClient: filesClient([{ filename: 'docs/runner.md' }]),
    });
    const s = await setup();
    await postMerged();
    const [row] = await qaRows();
    const [qaIssue] = await testDb.select().from(issues).where(eq(issues.id, row!.qaIssueId));
    const qa = await s.seedAgent('QA', 'qa');
    const { work } = await createWorkQueueService(testDb).acquire(qa.owner, {
      agentId: qa.agent.id,
      issueKey: qaIssue!.key,
      requestId: randomUUID(),
    });
    await createRunsService(testDb).release(
      qa.owner,
      { runId: work!.runId, requestId: randomUUID() },
      'deploy_not_observed',
      false,
    );
    const pushed = await collectPushCandidates(testDb, new Date());
    expect(pushed.candidates.some((c) => c.message.path === `/issues/${s.issue.key}`)).toBe(true);
  });
});
