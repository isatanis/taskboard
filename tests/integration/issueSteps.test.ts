import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { asc, desc, eq, sql } from 'drizzle-orm';
import { setupTestDb, testDb, truncateAll, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import {
  agentRuns,
  apiTokens,
  deliveries,
  issueLinks,
  issuePullRequests,
  issueQuestions,
  issues,
  projects,
  qaRequests,
  repositories,
  reviewRequests,
  users,
  workOrders,
} from '../../src/server/db/schema.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createDeliveriesService } from '../../src/server/services/deliveries.js';
import { createFactoryProfilesService } from '../../src/server/services/factoryProfiles.js';
import { createInboxService } from '../../src/server/services/inbox.js';
import { createInsightsService } from '../../src/server/services/insights.js';
import { createIssueLinksService } from '../../src/server/services/issueLinks.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createReconcileDeliveryService } from '../../src/server/services/reconcileDelivery.js';
import { createReviewsService } from '../../src/server/services/reviews.js';
import { createRunsService } from '../../src/server/services/runs.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { createWorkOverviewService } from '../../src/server/services/workOverview.js';
import { createWorkQueueService } from '../../src/server/services/workQueue.js';
import { collectPushCandidates } from '../../src/server/services/pushEvents.js';
import { queueIssueForOwner } from '../../src/server/services/autoQueue.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';
import { ApiError } from '../../src/server/lib/errors.js';
import type { AgentModelProfile, WorkOrderSnapshot } from '../../src/shared/contracts.js';

const url = process.env.TEST_DATABASE_URL;
const SECRET = 'test-webhook-secret';
const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery staple';
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const MERGE_SHA = 'c'.repeat(40);
const RAW_TOKEN = 'tb_issue-steps-mcp-token';

const PROFILE: AgentModelProfile = {
  profileId: 'profile-A',
  provider: 'openai',
  model: 'gpt-5.2-2026-01-01',
  reasoningEffort: 'high',
  allowedKinds: ['implement', 'research', 'review', 'qa'],
  pricingSupported: true,
};

const QA_PROFILE = {
  healthUrl: 'https://app.example.com/healthz',
  appUrl: 'https://app.example.com',
  deployTimeoutMs: 600_000,
};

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

function sign(raw: string): string {
  return 'sha256=' + createHmac('sha256', SECRET).update(Buffer.from(raw, 'utf8')).digest('hex');
}

async function req(method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    cookie: session.cookie,
  };
  if (method !== 'GET') headers['x-csrf-token'] = session.csrf;
  const res = await app.request(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function parseJsonRpc(res: Response, id: number) {
  const text = await res.text();
  const contentType = res.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) return JSON.parse(text);
  const messages = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice('data:'.length).trim();
    if (!payload || payload === '[DONE]') continue;
    messages.push(JSON.parse(payload));
  }
  return messages.find((m) => m.id === id) ?? messages[messages.length - 1];
}

let nextRpcId = 1;
async function callTool(name: string, args: Record<string, unknown>) {
  const id = nextRpcId++;
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${RAW_TOKEN}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await parseJsonRpc(res, id);
  const result = body.result ?? {};
  return {
    isError: result.isError === true,
    structured: (result.structuredContent ?? {}) as Record<string, any>,
    text: ((result.content ?? []) as Array<{ text?: string }>)[0]?.text ?? '',
  };
}

async function setup() {
  const [project] = await testDb
    .insert(projects)
    .values({
      name: 'Managed',
      slug: 'managed',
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
  await createFactoryProfilesService(testDb).upsert(project!.id, {
    roleSkillIds: { implementer: [], reviewer: [], qa: [] },
    requiresIndependentReview: true,
    qaProfile: QA_PROFILE,
  });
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
    modelPolicy: {
      mode: 'exact',
      profileId: 'profile-A',
      provider: 'openai',
      model: 'gpt-5.2-2026-01-01',
      reasoningEffort: 'high',
      pricingSupported: true,
    },
  };
  const order = await createWorkOrdersService(testDb).approve(
    issue.id,
    issue.scopeVersion,
    snapshot,
    ownerKey,
    randomUUID(),
    'implement',
  );

  async function seedAgent(displayName: string, role: 'implementer' | 'reviewer' | 'qa') {
    const tokenRaw = `tb_${randomUUID()}`;
    const [token] = await testDb
      .insert(apiTokens)
      .values({ name: `tok-${randomUUID()}`, tokenHash: hashToken(tokenRaw) })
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
    const updated = await createAgentsService(testDb).updateAgent(agent.id, { factoryRole: role });
    return {
      agent: updated,
      owner: { tokenId: token!.id, tokenName: token!.name },
      rawToken: tokenRaw,
    };
  }

  const implementer = await seedAgent('Implementer', 'implementer');
  const reviewer = await seedAgent('Reviewer', 'reviewer');
  const qa = await seedAgent('QA', 'qa');
  const queue = createWorkQueueService(testDb);
  return { project: project!, repo: repo!, issue, order, snapshot, implementer, reviewer, qa, queue };
}

async function submitImplement(
  s: Awaited<ReturnType<typeof setup>>,
  headSha: string,
) {
  const acquired = await s.queue.acquire(s.implementer.owner, {
    agentId: s.implementer.agent.id,
    issueKey: s.issue.key,
    requestId: randomUUID(),
  });
  expect(acquired.work).not.toBeNull();
  return createDeliveriesService(testDb).submit(
    s.implementer.owner,
    { runId: acquired.work!.runId, requestId: randomUUID() },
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
          repositoryId: s.repo.id,
          headSha,
        },
        { role: 'report', kind: 'report' as const, value: 'Report body' },
      ],
    },
  );
}

async function submitVerdict(
  s: Awaited<ReturnType<typeof setup>>,
  reviewKey: string,
  verdict: 'pass' | 'changes_requested',
) {
  const acquired = await s.queue.acquire(s.reviewer.owner, {
    agentId: s.reviewer.agent.id,
    issueKey: reviewKey,
    requestId: randomUUID(),
  });
  expect(acquired.work).not.toBeNull();
  return createDeliveriesService(testDb).submit(
    s.reviewer.owner,
    { runId: acquired.work!.runId, requestId: randomUUID() },
    {
      summary: `Independent review verdict: ${verdict}`,
      checks: [
        { criterionId: 'c1', result: verdict === 'pass' ? 'pass' : 'fail', evidence: 'reviewed' },
        { criterionId: 'c2', result: 'pass', evidence: 'reviewed' },
      ],
      artifacts: [
        {
          role: 'verdict',
          kind: 'report' as const,
          value: JSON.stringify({
            verdict,
            summary: `Verdict ${verdict}`,
            findings:
              verdict === 'changes_requested'
                ? [{ criterionId: 'c1', path: 'src/fix.ts', message: 'Null dereference' }]
                : [],
          }),
        },
      ],
    },
  );
}

async function postMerged(headSha: string) {
  const raw = JSON.stringify({
    action: 'closed',
    repository: { id: 111_001, full_name: 'owner/repo-a', html_url: 'https://github.com/owner/repo-a' },
    pull_request: {
      number: 11,
      title: 'Managed task (IS-1)',
      body: 'Fixes IS-1',
      html_url: 'https://github.com/owner/repo-a/pull/11',
      state: 'closed',
      merged: true,
      merge_commit_sha: MERGE_SHA,
      head: { ref: 'IS-1-managed-task', sha: headSha },
      user: { login: 'dev' },
    },
  });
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

async function postOpened(title: string, body: string, branch: string) {
  const raw = JSON.stringify({
    action: 'opened',
    repository: { id: 111_001, full_name: 'owner/repo-a', html_url: 'https://github.com/owner/repo-a' },
    pull_request: {
      number: 22,
      title,
      body,
      html_url: 'https://github.com/owner/repo-a/pull/22',
      state: 'open',
      merged: false,
      head: { ref: branch, sha: HEAD_A },
      user: { login: 'dev' },
    },
  });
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

async function runSqlFile(name: string) {
  const sqlText = readFileSync(new URL(`../../migrations/${name}`, import.meta.url), 'utf8');
  for (const statement of sqlText.split('--> statement-breakpoint')) {
    const trimmed = statement.trim();
    if (trimmed !== '') await testDb.execute(sql.raw(trimmed));
  }
}

async function runBackfill() {
  await runSqlFile('0032_issue_steps_backfill.sql');
  await runSqlFile('0033_reanchor_step_followups.sql');
  await runSqlFile('0034_root_nested_step_sources.sql');
}

async function insertRelatedTo(leftId: number, rightId: number) {
  const [sourceId, targetId] = [leftId, rightId].sort((a, b) => a - b);
  await testDb.insert(issueLinks).values({ sourceId, targetId, kind: 'related_to' });
}

describe.skipIf(!url)('review and QA steps', () => {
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
    const [user] = await testDb.select().from(users).orderBy(asc(users.id)).limit(1);
    ownerKey = `user:${user!.id}`;
    await testDb.insert(apiTokens).values({ name: 'mcp', tokenHash: hashToken(RAW_TOKEN) });
  });

  it('keeps review and QA as steps of the source without consuming a project number', async () => {
    const s = await setup();
    const [before] = await testDb.select().from(projects).where(eq(projects.id, s.project.id));
    expect(before!.issueCounter).toBe(1);

    await submitImplement(s, HEAD_A);
    const [firstReview] = await testDb
      .select()
      .from(reviewRequests)
      .orderBy(desc(reviewRequests.id))
      .limit(1);
    const [r1] = await testDb.select().from(issues).where(eq(issues.id, firstReview!.reviewIssueId));
    expect(r1!.key).toBe('IS-1-R1');
    await submitVerdict(s, r1!.key, 'changes_requested');

    await submitImplement(s, HEAD_B);
    const [secondReview] = await testDb
      .select()
      .from(reviewRequests)
      .orderBy(desc(reviewRequests.id))
      .limit(1);
    const [r2] = await testDb.select().from(issues).where(eq(issues.id, secondReview!.reviewIssueId));
    expect(r2!.key).toBe('IS-1-R2');
    expect(r2!.id).not.toBe(r1!.id);
    await submitVerdict(s, r2!.key, 'pass');
    await postMerged(HEAD_B);

    const [after] = await testDb.select().from(projects).where(eq(projects.id, s.project.id));
    expect(after!.issueCounter).toBe(1);
    const [qa] = await testDb.select().from(qaRequests);
    const [q1] = await testDb.select().from(issues).where(eq(issues.id, qa!.qaIssueId));
    expect(q1!.key).toBe('IS-1-Q1');
    expect(q1!.kind).toBe('qa_step');

    const listed = await createIssuesService(testDb).listIssues({});
    expect(listed.map((row) => row.key)).toEqual(['IS-1']);
    const searched = await createIssuesService(testDb).listIssues({ search: 'IS-1' });
    expect(searched.map((row) => row.key)).toEqual(['IS-1']);

    const inbox = await createInboxService(testDb).listInbox('newest');
    expect(inbox.every((item) => item.issue.key === 'IS-1')).toBe(true);

    const insights = await createInsightsService(testDb).getInsights('all');
    expect(insights.createdInRange).toBe(1);
    expect(insights.byProject[0]?.count).toBe(1);
    expect(insights.stuck.every((row) => row.issueKey === 'IS-1')).toBe(true);
    // Review and QA runs still contribute to managed outcomes.
    expect(insights.managed.runOutcomes.succeeded).toBeGreaterThanOrEqual(3);
    expect(insights.managed.openCycles).toBeGreaterThanOrEqual(1);

    const view = await createReconcileDeliveryService(testDb).getIssueWork(s.issue.id);
    expect(view.steps.map((step) => step.key)).toEqual(['IS-1-R1', 'IS-1-R2', 'IS-1-Q1']);
    expect(view.steps[0]?.review?.verdict).toBe('changes_requested');
    expect(view.steps[1]?.review?.verdict).toBe('pass');

    const links = await createIssueLinksService(testDb).listLinks(s.issue.id, ownerKey);
    expect(links).toEqual([]);

    const detail = await req('GET', '/api/v1/issues/key/IS-1-R1');
    expect(detail.status).toBe(200);
    expect(detail.body.kind).toBe('review_step');
    expect(detail.body.sourceKey).toBe('IS-1');
  });

  it('omits step links from the source work context and keeps the step link to its source', async () => {
    const s = await setup();
    await submitImplement(s, HEAD_A);
    const [review] = await testDb.select().from(reviewRequests);
    const [r1] = await testDb.select().from(issues).where(eq(issues.id, review!.reviewIssueId));
    await submitVerdict(s, r1!.key, 'changes_requested');

    const repair = await s.queue.acquire(s.implementer.owner, {
      agentId: s.implementer.agent.id,
      issueKey: s.issue.key,
      requestId: randomUUID(),
    });
    expect(repair.work).not.toBeNull();
    const sourceContext = await s.queue.getWorkContext(s.implementer.owner, repair.work!.runId);
    expect('unchanged' in sourceContext).toBe(false);
    if ('unchanged' in sourceContext) throw new Error('expected full source context');
    expect(sourceContext.dependencies.map((dep) => dep.otherKey)).not.toContain(r1!.key);
    expect(sourceContext.prompt).not.toContain(`Related to ${r1!.key}`);

    await createDeliveriesService(testDb).submit(
      s.implementer.owner,
      { runId: repair.work!.runId, requestId: randomUUID() },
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
            repositoryId: s.repo.id,
            headSha: HEAD_B,
          },
          { role: 'report', kind: 'report' as const, value: 'Report body' },
        ],
      },
    );
    const [second] = await testDb
      .select()
      .from(reviewRequests)
      .orderBy(desc(reviewRequests.id))
      .limit(1);
    const [r2] = await testDb.select().from(issues).where(eq(issues.id, second!.reviewIssueId));
    const reviewRun = await s.queue.acquire(s.reviewer.owner, {
      agentId: s.reviewer.agent.id,
      issueKey: r2!.key,
      requestId: randomUUID(),
    });
    expect(reviewRun.work).not.toBeNull();
    const stepContext = await s.queue.getWorkContext(s.reviewer.owner, reviewRun.work!.runId);
    expect('unchanged' in stepContext).toBe(false);
    if ('unchanged' in stepContext) throw new Error('expected full step context');
    expect(stepContext.dependencies).toContainEqual(
      expect.objectContaining({ relation: 'related_to', otherKey: 'IS-1' }),
    );
  });

  it('anchors a review follow-up to the source issue', async () => {
    const s = await setup();
    await submitImplement(s, HEAD_A);
    const [review] = await testDb.select().from(reviewRequests);
    const [step] = await testDb.select().from(issues).where(eq(issues.id, review!.reviewIssueId));
    const acquired = await s.queue.acquire(s.reviewer.owner, {
      agentId: s.reviewer.agent.id,
      issueKey: step!.key,
      requestId: randomUUID(),
    });
    expect(acquired.work).not.toBeNull();

    const followup = await createRunsService(testDb).createFollowup(
      s.reviewer.owner,
      { runId: acquired.work!.runId, requestId: randomUUID() },
      { title: 'Unrelated defect from review', descriptionMd: 'Found while reviewing.' },
    );
    expect(followup).toMatchObject({ sourceIssueId: s.issue.id, sourceKey: 'IS-1', outcome: 'created' });
    const view = await createReconcileDeliveryService(testDb).getIssueWork(s.issue.id);
    expect(view.steps.find((row) => row.id === step!.id)?.followups).toEqual([
      {
        outcome: 'created',
        issueId: followup.issueId,
        key: followup.key,
        title: 'Unrelated defect from review',
      },
    ]);

    const sourceLinks = await createIssueLinksService(testDb).listLinks(s.issue.id, ownerKey);
    expect(sourceLinks).toHaveLength(1);
    expect(sourceLinks[0]).toMatchObject({ kind: 'related_to' });
    expect(
      sourceLinks[0]!.sourceId === followup.issueId || sourceLinks[0]!.targetId === followup.issueId,
    ).toBe(true);

    const followupLinks = await createIssueLinksService(testDb).listLinks(followup.issueId, ownerKey);
    expect(followupLinks).toHaveLength(1);
    expect(
      followupLinks[0]!.sourceId === s.issue.id || followupLinks[0]!.targetId === s.issue.id,
    ).toBe(true);
  });

  it('does not treat a hidden step related_to as a container blocker', async () => {
    const s = await setup();
    await submitImplement(s, HEAD_A);
    const [review] = await testDb.select().from(reviewRequests);
    const [reviewIssue] = await testDb.select().from(issues).where(eq(issues.id, review!.reviewIssueId));
    await submitVerdict(s, reviewIssue!.key, 'pass');
    await postMerged(HEAD_A);
    const child = await createIssuesService(testDb).createIssue({
      projectId: s.project.id,
      title: 'Child after review',
      parentId: s.issue.id,
      actorKind: 'user',
    });
    expect(child.parentId).toBe(s.issue.id);
    const links = await createIssueLinksService(testDb).listLinks(s.issue.id, ownerKey);
    expect(links).toEqual([]);
  });

  it('lets the owner cancel a live QA step and retry a clock-expired QA run from the source', async () => {
    const s = await setup();
    await submitImplement(s, HEAD_A);
    const [review] = await testDb.select().from(reviewRequests);
    const [reviewIssue] = await testDb.select().from(issues).where(eq(issues.id, review!.reviewIssueId));
    await submitVerdict(s, reviewIssue!.key, 'pass');
    await postMerged(HEAD_A);
    const [qa] = await testDb.select().from(qaRequests);
    const [qaIssue] = await testDb.select().from(issues).where(eq(issues.id, qa!.qaIssueId));

    const queued = await createReconcileDeliveryService(testDb).getIssueWork(s.issue.id);
    expect(queued.steps.find((step) => step.key === qaIssue!.key)?.orderState).toBe('queued');
    const qaView = await createReconcileDeliveryService(testDb).getIssueWork(qa!.qaIssueId);
    expect(qaView.availableActions).toEqual(expect.arrayContaining(['stop', 'cancel']));

    const acquired = await s.queue.acquire(s.qa.owner, {
      agentId: s.qa.agent.id,
      issueKey: qaIssue!.key,
      requestId: randomUUID(),
    });
    expect(acquired.work).not.toBeNull();
    await testDb
      .update(agentRuns)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(agentRuns.id, acquired.work!.runId));

    const expired = await createReconcileDeliveryService(testDb).getIssueWork(s.issue.id);
    const expiredStep = expired.steps.find((step) => step.key === qaIssue!.key);
    expect(expiredStep?.runState).toBe('running');
    expect(expiredStep?.runExpired).toBe(true);
    const expiredQa = await createReconcileDeliveryService(testDb).getIssueWork(qa!.qaIssueId);
    expect(expiredQa.availableActions).toEqual(expect.arrayContaining(['stop', 'cancel']));
  });

  it('reports QA owner attention once under the source key', async () => {
    const s = await setup();
    await submitImplement(s, HEAD_A);
    const [review] = await testDb.select().from(reviewRequests);
    const [reviewIssue] = await testDb.select().from(issues).where(eq(issues.id, review!.reviewIssueId));
    await submitVerdict(s, reviewIssue!.key, 'pass');
    await postMerged(HEAD_A);

    const [qa] = await testDb.select().from(qaRequests);
    const [qaIssue] = await testDb.select().from(issues).where(eq(issues.id, qa!.qaIssueId));
    const acquired = await s.queue.acquire(s.qa.owner, {
      agentId: s.qa.agent.id,
      issueKey: qaIssue!.key,
      requestId: randomUUID(),
    });
    await createRunsService(testDb).release(
      s.qa.owner,
      { runId: acquired.work!.runId, requestId: randomUUID() },
      'deploy_not_observed',
      true,
    );

    const overview = await createWorkOverviewService(testDb).getOverview();
    const held = overview.sections.needsAttention.items.filter((item) => item.issueKey === 'IS-1');
    expect(held).toHaveLength(1);
    expect(held[0]?.order?.holdReason).toBe('deploy_not_observed');
    expect(await createInboxService(testDb).getAttentionCount()).toBe(1);

    const push = await collectPushCandidates(testDb, new Date(Date.now() + 3 * 60_000));
    expect(push.candidates.some((candidate) => candidate.message.path === '/issues/IS-1')).toBe(true);
    expect(push.candidates.some((candidate) => candidate.message.path?.includes('Q1'))).toBe(false);

    const acquiredAgain = await s.queue.acquire(s.qa.owner, {
      agentId: s.qa.agent.id,
      issueKey: qaIssue!.key,
      requestId: randomUUID(),
    }).catch((err) => err);
    expect(acquiredAgain).toBeInstanceOf(ApiError);

    await createWorkOrdersService(testDb).retry(qa!.qaOrderId!, ownerKey, randomUUID());
    const run = await s.queue.acquire(s.qa.owner, {
      agentId: s.qa.agent.id,
      issueKey: qaIssue!.key,
      requestId: randomUUID(),
    });
    await createDeliveriesService(testDb).submit(
      s.qa.owner,
      { runId: run.work!.runId, requestId: randomUUID() },
      {
        summary: 'One criterion needs a signed-in session',
        checks: [
          { criterionId: 'c1', result: 'pass', evidence: 'local copy' },
          { criterionId: 'c2', result: 'unknown', evidence: 'not observed' },
        ],
        artifacts: [{ role: 'qa_report', kind: 'report' as const, value: 'c2 not observed.' }],
      },
    );
    const unknownOverview = await createWorkOverviewService(testDb).getOverview();
    const unknownItems = unknownOverview.sections.needsAttention.items.filter(
      (item) => item.issueKey === 'IS-1',
    );
    expect(unknownItems).toHaveLength(1);
    expect(unknownItems[0]?.summary).toContain('could not observe');
  });

  it('refuses an independent review of a submitted QA step', async () => {
    const s = await setup();
    await submitImplement(s, HEAD_A);
    const [review] = await testDb.select().from(reviewRequests);
    const [reviewIssue] = await testDb.select().from(issues).where(eq(issues.id, review!.reviewIssueId));
    await submitVerdict(s, reviewIssue!.key, 'pass');
    await postMerged(HEAD_A);

    const [qa] = await testDb.select().from(qaRequests);
    const [qaIssue] = await testDb.select().from(issues).where(eq(issues.id, qa!.qaIssueId));
    const acquired = await s.queue.acquire(s.qa.owner, {
      agentId: s.qa.agent.id,
      issueKey: qaIssue!.key,
      requestId: randomUUID(),
    });
    await createDeliveriesService(testDb).submit(
      s.qa.owner,
      { runId: acquired.work!.runId, requestId: randomUUID() },
      {
        summary: 'One criterion needs a signed-in session',
        checks: [
          { criterionId: 'c1', result: 'pass', evidence: 'local copy' },
          { criterionId: 'c2', result: 'unknown', evidence: 'not observed' },
        ],
        artifacts: [{ role: 'qa_report', kind: 'report' as const, value: 'c2 not observed.' }],
      },
    );

    const qaView = await createReconcileDeliveryService(testDb).getIssueWork(qa!.qaIssueId);
    expect(qaView.delivery).not.toBeNull();
    expect(qaView.availableActions).not.toContain('request_review');
    expect(qaView.availableActions).toEqual(expect.arrayContaining(['accept']));

    await expect(
      createReviewsService(testDb).requestReview(qaView.delivery!.id, ownerKey, randomUUID(), {}),
    ).rejects.toMatchObject({ status: 409 });

    const refused = await req(
      'POST',
      `/api/v1/work/deliveries/${String(qaView.delivery!.id)}/review-requests`,
      { requestId: randomUUID() },
    );
    expect(refused.status).toBe(409);

    const rows = await testDb.select().from(issues);
    expect(rows.map((row) => row.key).sort()).toEqual(['IS-1', 'IS-1-Q1', 'IS-1-R1']);
    expect(rows.every((row) => row.sourceIssueId === null || row.sourceIssueId === s.issue.id)).toBe(
      true,
    );

    const sourceView = await createReconcileDeliveryService(testDb).getIssueWork(s.issue.id);
    expect(sourceView.steps.map((step) => step.key)).toEqual(['IS-1-R1', 'IS-1-Q1']);
    const overview = await createWorkOverviewService(testDb).getOverview();
    expect(
      overview.sections.needsAttention.items.filter((item) => item.issueKey === 'IS-1'),
    ).toHaveLength(1);
    expect(
      overview.sections.needsAttention.items.some((item) => item.issueKey.includes('Q1')),
    ).toBe(false);
  });

  it('counts a queued review as waiting work for the runner-offline alert', async () => {
    const s = await setup();
    await submitImplement(s, HEAD_A);
    const items = await createWorkOverviewService(testDb).listItems();
    expect(items.some((item) => item.section === 'ready' && item.order?.kind === 'review')).toBe(true);
    expect(items.filter((item) => item.order?.kind === 'review').every((item) => item.issueKey === 'IS-1')).toBe(
      true,
    );
  });

  it('marks existing review and QA issues as steps and leaves reused issues as tasks', async () => {
    const s = await setup();
    await submitImplement(s, HEAD_A);
    const [pending] = await testDb.select().from(reviewRequests);
    await createReviewsService(testDb).cancelReview(pending!.id, ownerKey, randomUUID());
    const submitted = await createReconcileDeliveryService(testDb).getIssueWork(s.issue.id);
    await createReviewsService(testDb).requestReview(
      submitted.delivery!.id,
      ownerKey,
      randomUUID(),
      {},
    );
    const [current] = await testDb.select().from(reviewRequests);
    const [r2] = await testDb.select().from(issues).where(eq(issues.id, current!.reviewIssueId));
    await submitVerdict(s, r2!.key, 'pass');
    await postMerged(HEAD_A);
    const [qa] = await testDb.select().from(qaRequests);

    const reused = await insertUnqueuedIssue(testDb, {
      projectId: s.project.id,
      title: 'Reused former review',
    });
    await testDb.insert(workOrders).values({
      issueId: reused.id,
      state: 'cancelled',
      kind: 'review',
      scopeVersion: reused.scopeVersion,
      snapshot: s.order.snapshot,
      endedAt: new Date(),
    });
    await testDb.insert(workOrders).values({
      issueId: reused.id,
      state: 'cancelled',
      kind: 'implement',
      scopeVersion: reused.scopeVersion,
      snapshot: s.order.snapshot,
      endedAt: new Date(),
    });
    const [low, high] = [s.issue.id, reused.id].sort((a, b) => a - b);
    await testDb.insert(issueLinks).values({ sourceId: low, targetId: high, kind: 'related_to' });

    const followup = await insertUnqueuedIssue(testDb, {
      projectId: s.project.id,
      title: 'Follow-up from old review',
    });
    const [followLow, followHigh] = [current!.reviewIssueId, followup.id].sort((a, b) => a - b);
    await testDb.insert(issueLinks).values({
      sourceId: followLow,
      targetId: followHigh,
      kind: 'related_to',
    });

    const stepRows = await testDb.select().from(issues);
    const oldKeys = new Map<number, string>();
    let n = 10;
    for (const row of stepRows) {
      if (row.id === s.issue.id || row.id === reused.id || row.id === followup.id) continue;
      const key = `IS-${String(n++)}`;
      oldKeys.set(row.id, key);
      await testDb.update(issues).set({ key, kind: 'task', sourceIssueId: null }).where(eq(issues.id, row.id));
    }
    await testDb
      .update(projects)
      .set({ issueCounter: n - 1 })
      .where(eq(projects.id, s.project.id));

    await runBackfill();

    const after = await testDb.select().from(issues);
    const byId = new Map(after.map((row) => [row.id, row]));
    expect(byId.get(s.issue.id)?.kind).toBe('task');
    expect(byId.get(pending!.reviewIssueId)?.kind).toBe('review_step');
    expect(byId.get(pending!.reviewIssueId)?.sourceIssueId).toBe(s.issue.id);
    expect(byId.get(pending!.reviewIssueId)?.key).toBe(oldKeys.get(pending!.reviewIssueId));
    expect(byId.get(current!.reviewIssueId)?.kind).toBe('review_step');
    expect(byId.get(qa!.qaIssueId)?.kind).toBe('qa_step');
    expect(byId.get(reused.id)?.kind).toBe('task');
    expect(byId.get(reused.id)?.sourceIssueId).toBeNull();

    const listed = await createIssuesService(testDb).listIssues({});
    expect(listed.map((row) => row.key).sort()).toEqual(['IS-1', reused.key, followup.key].sort());

    const sourceLinks = await createIssueLinksService(testDb).listLinks(s.issue.id, ownerKey);
    expect(sourceLinks.map((link) => (link.sourceId === s.issue.id ? link.targetKey : link.sourceKey)).sort()).toEqual(
      [followup.key, reused.key].sort(),
    );
    const followupLinks = await createIssueLinksService(testDb).listLinks(followup.id, ownerKey);
    expect(followupLinks).toHaveLength(1);
    expect(followupLinks[0]).toMatchObject({ kind: 'related_to' });
    expect(
      followupLinks[0]!.sourceId === s.issue.id || followupLinks[0]!.targetId === s.issue.id,
    ).toBe(true);

    const oldReviewKey = oldKeys.get(current!.reviewIssueId)!;
    await postOpened(`Fixes ${oldReviewKey}`, `Fixes ${oldReviewKey}`, `other-branch`);
    const links = await testDb.select().from(issuePullRequests);
    expect(links.every((link) => link.issueId === s.issue.id || link.issueId === reused.id)).toBe(true);
    expect(links.some((link) => link.issueId === current!.reviewIssueId)).toBe(false);
  });

  it('lets the runner read a step by key and refuses task operations on it', async () => {
    const s = await setup();
    await submitImplement(s, HEAD_A);
    const [review] = await testDb.select().from(reviewRequests);
    const [step] = await testDb.select().from(issues).where(eq(issues.id, review!.reviewIssueId));

    const listed = await callTool('list_issues', {});
    expect(listed.isError).toBe(false);
    expect(listed.structured.issues.map((row: { key: string }) => row.key)).toEqual(['IS-1']);

    const got = await callTool('get_issue', { issue_key: step!.key });
    expect(got.isError).toBe(false);
    expect(got.structured.key).toBe(step!.key);
    expect(got.structured.kind).toBe('review_step');

    const comment = await callTool('add_comment', {
      issue_key: step!.key,
      body_md: 'Review note',
    });
    expect(comment.isError).toBe(false);

    const acquired = await s.queue.acquire(s.reviewer.owner, {
      agentId: s.reviewer.agent.id,
      issueKey: step!.key,
      requestId: randomUUID(),
    });
    expect(acquired.work?.kind).toBe('review');
    const contextRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${s.reviewer.rawToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: { name: 'get_work_context', arguments: { run_id: acquired.work!.runId } },
      }),
    });
    const contextBody = await parseJsonRpc(contextRes, 99);
    expect(contextBody.result?.isError === true).toBe(false);

    await expect(
      createWorkOrdersService(testDb).approve(
        step!.id,
        step!.scopeVersion,
        s.snapshot,
        ownerKey,
        randomUUID(),
        'implement',
      ),
    ).rejects.toMatchObject({ status: 409 });
    await expect(queueIssueForOwner(testDb, step!.id, ownerKey, randomUUID())).rejects.toMatchObject({
      status: 409,
    });
    await expect(
      createIssueLinksService(testDb).createLink(s.issue.id, ownerKey, randomUUID(), {
        otherIssueId: step!.id,
        relation: 'related_to',
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      createIssuesService(testDb).createIssue({
        projectId: s.project.id,
        title: 'Child of a step',
        parentId: step!.id,
        actorKind: 'user',
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('refuses deleting a source while its QA step still has current work', async () => {
    const s = await setup();
    await submitImplement(s, HEAD_A);
    const [review] = await testDb.select().from(reviewRequests);
    const [reviewIssue] = await testDb.select().from(issues).where(eq(issues.id, review!.reviewIssueId));
    await submitVerdict(s, reviewIssue!.key, 'pass');
    await postMerged(HEAD_A);
    const [qa] = await testDb.select().from(qaRequests);
    await expect(createIssuesService(testDb).deleteIssue(s.issue.id)).rejects.toMatchObject({ status: 409 });
    await expect(createIssuesService(testDb).deleteIssue(qa!.qaIssueId)).rejects.toMatchObject({ status: 409 });
    const [source] = await testDb.select().from(issues).where(eq(issues.id, s.issue.id));
    expect(source?.status).toBe('done');
  });

  it('attaches a detached review to the source named in its title, not a lower-id neighbor', async () => {
    const s = await setup();
    await submitImplement(s, HEAD_A);

    const later = await insertUnqueuedIssue(testDb, {
      projectId: s.project.id,
      title: 'Later source',
      repositoryIds: [s.repo.id],
    });
    await createWorkOrdersService(testDb).approve(
      later.id,
      later.scopeVersion,
      s.snapshot,
      ownerKey,
      randomUUID(),
      'implement',
    );
    const acquired = await s.queue.acquire(s.implementer.owner, {
      agentId: s.implementer.agent.id,
      issueKey: later.key,
      requestId: randomUUID(),
    });
    expect(acquired.work).not.toBeNull();
    const delivered = await createDeliveriesService(testDb).submit(
      s.implementer.owner,
      { runId: acquired.work!.runId, requestId: randomUUID() },
      {
        summary: 'Shipped the later fix',
        checks: [
          { criterionId: 'c1', result: 'pass', evidence: 'pr opened' },
          { criterionId: 'c2', result: 'pass', evidence: 'report attached' },
        ],
        artifacts: [
          {
            role: 'patch-a',
            kind: 'pr' as const,
            value: 'https://github.com/owner/repo-a/pull/12',
            repositoryId: s.repo.id,
            headSha: HEAD_B,
          },
          { role: 'report', kind: 'report' as const, value: 'Report body' },
        ],
      },
    );
    const [pending] = await testDb
      .select()
      .from(reviewRequests)
      .where(eq(reviewRequests.sourceIssueId, later.id));
    await createReviewsService(testDb).cancelReview(pending!.id, ownerKey, randomUUID());
    await createReviewsService(testDb).requestReview(delivered.deliveryId, ownerKey, randomUUID(), {});
    const detachedId = pending!.reviewIssueId;
    const [low, high] = [s.issue.id, detachedId].sort((a, b) => a - b);
    await testDb.insert(issueLinks).values({ sourceId: low, targetId: high, kind: 'related_to' });

    const stepRows = await testDb.select().from(issues);
    let n = 20;
    for (const row of stepRows) {
      if (row.id === s.issue.id || row.id === later.id) continue;
      await testDb
        .update(issues)
        .set({ key: `IS-${String(n++)}`, kind: 'task', sourceIssueId: null })
        .where(eq(issues.id, row.id));
    }
    await runBackfill();

    const [detached] = await testDb.select().from(issues).where(eq(issues.id, detachedId));
    expect(detached?.kind).toBe('review_step');
    expect(detached?.sourceIssueId).toBe(later.id);
    expect(later.id).toBeGreaterThan(s.issue.id);
  });

  it('attaches legacy reviews of a QA delivery to the root task', async () => {
    const s = await setup();
    await submitImplement(s, HEAD_A);
    const [sourceReview] = await testDb.select().from(reviewRequests);
    const [sourceReviewIssue] = await testDb
      .select()
      .from(issues)
      .where(eq(issues.id, sourceReview!.reviewIssueId));
    await submitVerdict(s, sourceReviewIssue!.key, 'pass');
    await postMerged(HEAD_A);

    const [qa] = await testDb.select().from(qaRequests);
    const [qaIssue] = await testDb.select().from(issues).where(eq(issues.id, qa!.qaIssueId));
    const acquiredQa = await s.queue.acquire(s.qa.owner, {
      agentId: s.qa.agent.id,
      issueKey: qaIssue!.key,
      requestId: randomUUID(),
    });
    await createDeliveriesService(testDb).submit(
      s.qa.owner,
      { runId: acquiredQa.work!.runId, requestId: randomUUID() },
      {
        summary: 'One criterion needs a signed-in session',
        checks: [
          { criterionId: 'c1', result: 'pass', evidence: 'local copy' },
          { criterionId: 'c2', result: 'unknown', evidence: 'not observed' },
        ],
        artifacts: [{ role: 'qa_report', kind: 'report' as const, value: 'c2 not observed.' }],
      },
    );
    const [qaDelivery] = await testDb
      .select()
      .from(deliveries)
      .where(eq(deliveries.orderId, qa!.qaOrderId!));

    const boundReview = await insertUnqueuedIssue(testDb, {
      projectId: s.project.id,
      title: `Independent review of ${qaIssue!.key} delivery`,
    });
    const detachedReview = await insertUnqueuedIssue(testDb, {
      projectId: s.project.id,
      title: `Detached review of ${qaIssue!.key} delivery`,
      descriptionMd: `Read-only review of ${qaIssue!.key} (${qaIssue!.key}).`,
    });
    const boundFollowup = await insertUnqueuedIssue(testDb, {
      projectId: s.project.id,
      title: 'Follow-up from bound QA review',
    });
    const detachedFollowup = await insertUnqueuedIssue(testDb, {
      projectId: s.project.id,
      title: 'Follow-up from detached QA review',
    });
    const sourceFollowup = await insertUnqueuedIssue(testDb, {
      projectId: s.project.id,
      title: 'Follow-up from the original review',
    });

    const [boundOrder] = await testDb
      .insert(workOrders)
      .values({
        issueId: boundReview.id,
        state: 'held',
        kind: 'review',
        scopeVersion: boundReview.scopeVersion,
        snapshot: s.order.snapshot,
        holdReason: 'human_stop',
      })
      .returning();
    const [detachedOrder] = await testDb
      .insert(workOrders)
      .values({
        issueId: detachedReview.id,
        state: 'waiting_answer',
        kind: 'review',
        scopeVersion: detachedReview.scopeVersion,
        snapshot: s.order.snapshot,
      })
      .returning();
    const [detachedRun] = await testDb
      .insert(agentRuns)
      .values({
        orderId: detachedOrder!.id,
        issueId: detachedReview.id,
        agentId: s.reviewer.agent.id,
        ownerTokenId: s.reviewer.owner.tokenId,
        attempt: 1,
        state: 'waiting_answer',
        agentDisplayName: s.reviewer.agent.displayName,
      })
      .returning();
    await testDb.insert(issueQuestions).values({
      issueId: detachedReview.id,
      authorKind: 'agent',
      questionMd: 'Need a signed-in session to finish this review?',
      runId: detachedRun!.id,
    });
    await testDb.insert(reviewRequests).values({
      deliveryId: qaDelivery!.id,
      revisionDigest: 'd'.repeat(64),
      sourceIssueId: qaIssue!.id,
      sourceOrderId: qa!.qaOrderId!,
      reviewIssueId: boundReview.id,
      reviewOrderId: boundOrder!.id,
      implementerAgentId: s.qa.agent.id,
      implementerTokenId: s.qa.owner.tokenId,
      state: 'pending',
      authorization: 'owner_at_review',
    });

    await insertRelatedTo(qaIssue!.id, boundReview.id);
    await insertRelatedTo(qaIssue!.id, detachedReview.id);
    await insertRelatedTo(boundReview.id, boundFollowup.id);
    await insertRelatedTo(detachedReview.id, detachedFollowup.id);
    await insertRelatedTo(s.issue.id, boundFollowup.id);
    await insertRelatedTo(sourceReviewIssue!.id, sourceFollowup.id);
    await insertRelatedTo(sourceReviewIssue!.id, qaIssue!.id);

    const preservedIds = new Set([
      s.issue.id,
      boundFollowup.id,
      detachedFollowup.id,
      sourceFollowup.id,
    ]);
    const stepRows = await testDb.select().from(issues);
    let n = 30;
    for (const row of stepRows) {
      if (preservedIds.has(row.id)) continue;
      await testDb
        .update(issues)
        .set({ key: `IS-${String(n++)}`, kind: 'task', sourceIssueId: null })
        .where(eq(issues.id, row.id));
    }
    await testDb
      .update(projects)
      .set({ issueCounter: n - 1 })
      .where(eq(projects.id, s.project.id));

    await runSqlFile('0032_issue_steps_backfill.sql');
    await runSqlFile('0033_reanchor_step_followups.sql');

    const [nestedAfterBackfill] = await testDb
      .select()
      .from(issues)
      .where(eq(issues.id, boundReview.id));
    expect(nestedAfterBackfill?.sourceIssueId).toBe(qa!.qaIssueId);

    const [sourceReviewAfterBackfill] = await testDb
      .select()
      .from(issues)
      .where(eq(issues.id, sourceReviewIssue!.id));
    const [qaAfterBackfill] = await testDb.select().from(issues).where(eq(issues.id, qa!.qaIssueId));
    const sourceLinksBeforeRepair = await createIssueLinksService(testDb).listLinks(
      s.issue.id,
      ownerKey,
    );
    const siblingAfterBackfill = (await testDb.select().from(issueLinks)).filter(
      (link) =>
        link.kind === 'related_to' &&
        ((link.sourceId === sourceReviewIssue!.id && link.targetId === qa!.qaIssueId) ||
          (link.sourceId === qa!.qaIssueId && link.targetId === sourceReviewIssue!.id)),
    );
    expect(siblingAfterBackfill).toHaveLength(1);

    await runSqlFile('0034_root_nested_step_sources.sql');

    const after = await testDb.select().from(issues);
    const byId = new Map(after.map((row) => [row.id, row]));
    expect(byId.get(boundReview.id)?.kind).toBe('review_step');
    expect(byId.get(boundReview.id)?.sourceIssueId).toBe(s.issue.id);
    expect(byId.get(detachedReview.id)?.kind).toBe('review_step');
    expect(byId.get(detachedReview.id)?.sourceIssueId).toBe(s.issue.id);
    expect(byId.get(sourceReviewIssue!.id)?.sourceIssueId).toBe(
      sourceReviewAfterBackfill?.sourceIssueId,
    );
    expect(byId.get(qa!.qaIssueId)?.sourceIssueId).toBe(qaAfterBackfill?.sourceIssueId);
    expect(byId.get(qa!.qaIssueId)?.kind).toBe('qa_step');

    const [boundRequest] = await testDb
      .select()
      .from(reviewRequests)
      .where(eq(reviewRequests.reviewIssueId, boundReview.id));
    expect(boundRequest?.sourceIssueId).toBe(qaIssue!.id);
    expect(boundRequest?.sourceOrderId).toBe(qa!.qaOrderId);

    const view = await createReconcileDeliveryService(testDb).getIssueWork(s.issue.id);
    expect(view.steps.map((step) => step.id).sort((a, b) => a - b)).toEqual(
      [sourceReviewIssue!.id, qa!.qaIssueId, boundReview.id, detachedReview.id].sort(
        (a, b) => a - b,
      ),
    );

    const overview = await createWorkOverviewService(testDb).getOverview();
    const heldOrWaiting = overview.sections.needsAttention.items.filter(
      (item) =>
        item.order?.holdReason === 'human_stop' || item.order?.state === 'waiting_answer',
    );
    expect(heldOrWaiting.length).toBeGreaterThanOrEqual(2);
    expect(heldOrWaiting.every((item) => item.issueKey === 'IS-1')).toBe(true);
    const listed = await createWorkOverviewService(testDb).listItems();
    expect(
      listed
        .filter((item) => item.order?.kind === 'review' && item.order.state !== 'accepted')
        .every((item) => item.issueKey === 'IS-1'),
    ).toBe(true);

    const sourceLinks = await createIssueLinksService(testDb).listLinks(s.issue.id, ownerKey);
    const sourceLinkKeys = sourceLinks
      .map((link) => (link.sourceId === s.issue.id ? link.targetKey : link.sourceKey))
      .sort();
    expect(sourceLinkKeys).toEqual(
      [boundFollowup.key, detachedFollowup.key, sourceFollowup.key].sort(),
    );
    expect(sourceLinks).toHaveLength(3);

    const boundFollowupLinks = await createIssueLinksService(testDb).listLinks(
      boundFollowup.id,
      ownerKey,
    );
    expect(boundFollowupLinks).toHaveLength(1);
    expect(
      boundFollowupLinks[0]!.sourceId === s.issue.id ||
        boundFollowupLinks[0]!.targetId === s.issue.id,
    ).toBe(true);

    const boundReviewLinks = await testDb.select().from(issueLinks);
    const boundRelated = boundReviewLinks.filter(
      (link) =>
        link.kind === 'related_to' &&
        (link.sourceId === boundReview.id || link.targetId === boundReview.id),
    );
    expect(boundRelated).toHaveLength(1);
    expect(
      boundRelated[0]!.sourceId === s.issue.id || boundRelated[0]!.targetId === s.issue.id,
    ).toBe(true);
    const detachedRelated = boundReviewLinks.filter(
      (link) =>
        link.kind === 'related_to' &&
        (link.sourceId === detachedReview.id || link.targetId === detachedReview.id),
    );
    expect(detachedRelated).toHaveLength(1);
    expect(
      detachedRelated[0]!.sourceId === s.issue.id ||
        detachedRelated[0]!.targetId === s.issue.id,
    ).toBe(true);
    const siblingAfterRepair = boundReviewLinks.filter(
      (link) =>
        link.kind === 'related_to' &&
        ((link.sourceId === sourceReviewIssue!.id && link.targetId === qa!.qaIssueId) ||
          (link.sourceId === qa!.qaIssueId && link.targetId === sourceReviewIssue!.id)),
    );
    expect(siblingAfterRepair).toEqual(siblingAfterBackfill);

    const sourceLinksAfterRepair = await createIssueLinksService(testDb).listLinks(
      s.issue.id,
      ownerKey,
    );
    expect(
      sourceLinksBeforeRepair
        .map((link) => (link.sourceId === s.issue.id ? link.targetKey : link.sourceKey))
        .sort(),
    ).toEqual([boundFollowup.key, sourceFollowup.key].sort());
    expect(sourceLinksAfterRepair.map((link) => link.id).sort()).toEqual(
      expect.arrayContaining(sourceLinksBeforeRepair.map((link) => link.id).sort()),
    );

    const snapshotIssues = await testDb.select().from(issues).orderBy(asc(issues.id));
    const snapshotLinks = await testDb.select().from(issueLinks).orderBy(asc(issueLinks.id));
    await runSqlFile('0034_root_nested_step_sources.sql');
    expect(await testDb.select().from(issues).orderBy(asc(issues.id))).toEqual(snapshotIssues);
    expect(await testDb.select().from(issueLinks).orderBy(asc(issueLinks.id))).toEqual(
      snapshotLinks,
    );
  });

  it('keeps a related_to link between two correctly attached steps of the same root', async () => {
    const s = await setup();
    await submitImplement(s, HEAD_A);
    const [review] = await testDb.select().from(reviewRequests);
    const [reviewIssue] = await testDb
      .select()
      .from(issues)
      .where(eq(issues.id, review!.reviewIssueId));
    await submitVerdict(s, reviewIssue!.key, 'pass');
    await postMerged(HEAD_A);

    const [qa] = await testDb.select().from(qaRequests);
    const [qaIssue] = await testDb.select().from(issues).where(eq(issues.id, qa!.qaIssueId));
    await insertRelatedTo(reviewIssue!.id, qaIssue!.id);

    const [reviewBefore] = await testDb
      .select()
      .from(issues)
      .where(eq(issues.id, reviewIssue!.id));
    const [qaBefore] = await testDb.select().from(issues).where(eq(issues.id, qaIssue!.id));
    expect(reviewBefore?.kind).toBe('review_step');
    expect(reviewBefore?.sourceIssueId).toBe(s.issue.id);
    expect(qaBefore?.kind).toBe('qa_step');
    expect(qaBefore?.sourceIssueId).toBe(s.issue.id);

    const linksBefore = await testDb.select().from(issueLinks).orderBy(asc(issueLinks.id));
    const siblingBefore = linksBefore.filter(
      (link) =>
        link.kind === 'related_to' &&
        ((link.sourceId === reviewIssue!.id && link.targetId === qaIssue!.id) ||
          (link.sourceId === qaIssue!.id && link.targetId === reviewIssue!.id)),
    );
    expect(siblingBefore).toHaveLength(1);

    await runSqlFile('0034_root_nested_step_sources.sql');

    const [reviewAfter] = await testDb
      .select()
      .from(issues)
      .where(eq(issues.id, reviewIssue!.id));
    const [qaAfter] = await testDb.select().from(issues).where(eq(issues.id, qaIssue!.id));
    expect(reviewAfter?.sourceIssueId).toBe(s.issue.id);
    expect(qaAfter?.sourceIssueId).toBe(s.issue.id);

    const linksAfter = await testDb.select().from(issueLinks).orderBy(asc(issueLinks.id));
    expect(linksAfter).toEqual(linksBefore);

    await runSqlFile('0034_root_nested_step_sources.sql');
    expect(await testDb.select().from(issueLinks).orderBy(asc(issueLinks.id))).toEqual(linksBefore);
    expect(await testDb.select().from(issues).where(eq(issues.id, reviewIssue!.id))).toEqual([
      reviewAfter,
    ]);
    expect(await testDb.select().from(issues).where(eq(issues.id, qaIssue!.id))).toEqual([qaAfter]);
  });
});
