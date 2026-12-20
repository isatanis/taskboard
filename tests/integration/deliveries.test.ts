import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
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
  projects,
  pullRequests,
  repositories,
  users,
  workOrders,
} from '../../src/server/db/schema.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createAutomationsService } from '../../src/server/services/automations.js';
import { createInboxService } from '../../src/server/services/inbox.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';
import {
  workOrderResponseSchema,
  type WorkOrderSnapshot,
} from '../../src/shared/contracts.js';

const url = process.env.TEST_DATABASE_URL;

type App = ReturnType<typeof createApp>;
let app: App;

interface JsonRpcResponse {
  jsonrpc: string;
  id?: number | string;
  result?: Record<string, any>;
  error?: { code: number; message: string; data?: unknown };
}

async function parseJsonRpc(res: Response, id: number): Promise<JsonRpcResponse> {
  const text = await res.text();
  const contentType = res.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    return JSON.parse(text) as JsonRpcResponse;
  }
  const messages: JsonRpcResponse[] = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice('data:'.length).trim();
    if (!payload || payload === '[DONE]') continue;
    messages.push(JSON.parse(payload) as JsonRpcResponse);
  }
  const match = messages.find((m) => m.id === id) ?? messages[messages.length - 1];
  if (!match) throw new Error(`No JSON-RPC message in response body: ${text}`);
  return match;
}

let nextId = 1;

async function rpc(
  method: string,
  params: Record<string, unknown>,
  rawToken: string,
): Promise<{ res: Response; body: JsonRpcResponse; raw: string }> {
  const id = nextId++;
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${rawToken}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const body = await parseJsonRpc(res.clone(), id).catch(async () => {
    const text = await res.clone().text();
    throw new Error(`Unparseable MCP response: ${text.slice(0, 500)}`);
  });
  return { res, body, raw: JSON.stringify(body) };
}

interface ToolOutcome {
  isError: boolean;
  structured: Record<string, any>;
  text: string;
  errorCode: string | undefined;
  meta: Record<string, any> | undefined;
  raw: string;
}

async function callTool(
  rawToken: string,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolOutcome> {
  const { body, raw } = await rpc('tools/call', { name, arguments: args }, rawToken);
  const result = body.result ?? {};
  const content = (result.content ?? []) as Array<{ type: string; text?: string }>;
  const meta = result._meta as Record<string, any> | undefined;
  return {
    isError: result.isError === true,
    structured: (result.structuredContent ?? {}) as Record<string, any>,
    text: content[0]?.text ?? '',
    errorCode: (meta?.errorCode ?? result.structuredContent?.errorCode) as string | undefined,
    meta,
    raw,
  };
}

const RESEARCH_SNAPSHOT: WorkOrderSnapshot = {
  objective: 'Investigate the options',
  description: '',
  criteria: [
    { id: 'c1', text: 'First finding recorded' },
    { id: 'c2', text: 'Second finding recorded' },
  ],
  allowedRepositoryIds: [],
  requiredCapabilities: [],
  requiredArtifactRoles: [{ role: 'report', kind: 'report' }],
  requiresHumanReview: true,
  maxAttempts: 3,
  initialBaseCommits: [],
};

function implementSnapshot(repoId: number): WorkOrderSnapshot {
  return {
    objective: 'Ship the fix',
    description: '',
    criteria: [
      { id: 'c1', text: 'Fix landed' },
      { id: 'c2', text: 'Tests pass' },
    ],
    allowedRepositoryIds: [repoId],
    requiredCapabilities: [],
    requiredArtifactRoles: [
      { role: 'report', kind: 'report' },
      { role: 'patch', kind: 'pr', repositoryId: repoId },
    ],
    requiresHumanReview: true,
    maxAttempts: 3,
    initialBaseCommits: [],
  };
}

async function seedProject(keyPrefix = 'IS') {
  const [project] = await testDb
    .insert(projects)
    .values({
      name: `Project ${keyPrefix}`,
      slug: keyPrefix.toLowerCase(),
      keyPrefix,
      executionMode: 'managed',
    })
    .returning();
  return project;
}

async function seedIdentity(opts: {
  kind?: 'interactive' | 'runner';
  capacity?: number;
  projectIds: number[];
  repoIds?: number[];
  label: string;
}) {
  const raw = `tb_delivery-${opts.label}-token`;
  const [token] = await testDb
    .insert(apiTokens)
    .values({ name: `delivery-${opts.label}`, tokenHash: hashToken(raw) })
    .returning();
  const agent = await createAgentsService(testDb).registerAgent({
    tokenId: token.id,
    displayName: `Agent ${opts.label}`,
    kind: opts.kind ?? 'interactive',
    capacity: opts.capacity ?? 1,
    allowedProjectIds: opts.projectIds,
    allowedRepositoryIds: opts.repoIds ?? [],
    capabilityLabels: [],
  });
  return { raw, token, agent };
}

async function approvedIssue(
  project: typeof projects.$inferSelect,
  snapshot: WorkOrderSnapshot = RESEARCH_SNAPSHOT,
) {
  const issuesSvc = createIssuesService(testDb);
  const issue = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Managed task' });
  const [user] = await testDb
    .insert(users)
    .values({ email: `approver-${randomUUID()}@example.com`, passwordHash: 'hash' })
    .returning();
  const [row] = await testDb
    .select()
    .from(issuesTable)
    .where(eq(issuesTable.id, issue.id));
  const order = await createWorkOrdersService(testDb).approve(
    issue.id,
    row.scopeVersion,
    snapshot,
    `user:${user.id}`,
    randomUUID(),
  );
  return { issue, order, user };
}

async function startRun(rawToken: string, agentId: number, issueKey: string) {
  const started = await callTool(rawToken, 'start_work', {
    issue_key: issueKey,
    agent_id: agentId,
    request_id: randomUUID(),
  });
  expect(started.isError).toBe(false);
  return started.structured.work as { runId: number; orderId: number; issueKey: string; attempt: number };
}

type WireSubmission = {
  summary: string;
  checks: Array<{ criterion_id: string; result: string; evidence: string }>;
  artifacts: Array<Record<string, unknown>>;
};

function researchSubmission(mutate?: (s: WireSubmission) => void): WireSubmission {
  const s: WireSubmission = {
    summary: 'Findings are ready',
    checks: [
      { criterion_id: 'c1', result: 'pass', evidence: 'evidence one' },
      { criterion_id: 'c2', result: 'pass', evidence: 'evidence two' },
    ],
    artifacts: [{ role: 'report', kind: 'report', value: 'Report body' }],
  };
  mutate?.(s);
  return s;
}

function implementSubmission(
  repoId: number,
  mutate?: (s: WireSubmission) => void,
): WireSubmission {
  const s: WireSubmission = {
    summary: 'Fix shipped',
    checks: [
      { criterion_id: 'c1', result: 'pass', evidence: 'evidence one' },
      { criterion_id: 'c2', result: 'pass', evidence: 'evidence two' },
    ],
    artifacts: [
      { role: 'report', kind: 'report', value: 'Report body' },
      {
        role: 'patch',
        kind: 'pr',
        value: 'https://github.com/owner/repo/pull/12',
        repository_id: repoId,
        head_sha: 'a'.repeat(40),
      },
    ],
  };
  mutate?.(s);
  return s;
}

async function submit(
  rawToken: string,
  runId: number,
  submission: WireSubmission,
  requestId = randomUUID(),
): Promise<ToolOutcome> {
  return callTool(rawToken, 'submit_work', {
    run_id: runId,
    request_id: requestId,
    submission,
  });
}

async function issueRow(issueId: number) {
  const [row] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, issueId));
  return row;
}

async function orderRow(orderId: number) {
  const [row] = await testDb.select().from(workOrders).where(eq(workOrders.id, orderId));
  return row;
}

async function runRow(runId: number) {
  const [row] = await testDb.select().from(agentRuns).where(eq(agentRuns.id, runId));
  return row;
}

async function deliveryRows() {
  return testDb.select().from(deliveries).orderBy(asc(deliveries.id));
}

async function artifactRows() {
  return testDb.select().from(deliveryArtifacts).orderBy(asc(deliveryArtifacts.id));
}

async function seedResearch() {
  const project = await seedProject();
  const { issue, order, user } = await approvedIssue(project);
  const a = await seedIdentity({ projectIds: [project.id], label: 'a' });
  const work = await startRun(a.raw, a.agent.id, issue.key);
  return { project, issue, order, user, a, work };
}

async function seedImplement() {
  const project = await seedProject();
  const [repo] = await testDb
    .insert(repositories)
    .values({
      name: 'App',
      slug: 'app',
      githubFullName: 'owner/repo',
      defaultBranch: 'main',
    })
    .returning();
  const { issue, order, user } = await approvedIssue(project, implementSnapshot(repo.id));
  const a = await seedIdentity({
    projectIds: [project.id],
    repoIds: [repo.id],
    label: 'impl',
  });
  const work = await startRun(a.raw, a.agent.id, issue.key);
  return { project, repo, issue, order, user, a, work };
}

describe.skipIf(!url)('deliveries and submit_work (4A)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb });
  });

  it('registers submit_work and reports it via get_capabilities tools/list', async () => {
    const project = await seedProject();
    const a = await seedIdentity({ projectIds: [project.id], label: 'caps' });
    const { body } = await rpc('tools/list', {}, a.raw);
    const tools = (body.result?.tools ?? []) as Array<{ name: string }>;
    expect(tools.map((t) => t.name)).toContain('submit_work');
    const caps = await callTool(a.raw, 'get_capabilities', {});
    expect(caps.structured.tools).toContain('submit_work');
    // 4C activation: managed_v2 is advertised with the full tool set.
    expect(caps.structured.features).toContain('managed_v2');
  });

  it('records one immutable delivery, projects review/submitted, and derives exactly one inbox completion', async () => {
    const { issue, order, a, work } = await seedResearch();

    // Forged owner fields are stripped by the schema; ownership comes
    // from the bearer token only.
    const outcome = await callTool(a.raw, 'submit_work', {
      run_id: work.runId,
      request_id: randomUUID(),
      submission: researchSubmission(),
      token_id: 999_999,
      owner_token_id: 999_999,
    });
    expect(outcome.isError).toBe(false);
    const deliveryId = outcome.structured.deliveryId as number;
    expect(deliveryId).toBeGreaterThan(0);
    expect(outcome.structured.issueStatus).toBe('review');
    expect(outcome.raw).not.toContain(a.raw);

    const rows = await deliveryRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: deliveryId,
      runId: work.runId,
      orderId: order.id,
      scopeVersion: 1,
      summary: 'Findings are ready',
    });
    expect(rows[0]!.checks).toEqual([
      { criterionId: 'c1', result: 'pass', evidence: 'evidence one' },
      { criterionId: 'c2', result: 'pass', evidence: 'evidence two' },
    ]);

    const arts = await artifactRows();
    expect(arts).toHaveLength(1);
    expect(arts[0]).toMatchObject({
      deliveryId,
      role: 'report',
      kind: 'report',
      value: 'Report body',
      repositoryId: null,
      pullRequestId: null,
    });

    expect(await runRow(work.runId)).toMatchObject({ state: 'succeeded' });
    expect(await runRow(work.runId)).toMatchObject({ finishedAt: expect.any(Date) });
    expect(await orderRow(order.id)).toMatchObject({ state: 'submitted' });
    expect(await orderRow(order.id)).toMatchObject({ submittedAt: expect.any(Date) });
    const after = await issueRow(issue.id);
    expect(after.status).toBe('review');
    // Lease cleared by the review projection.
    expect(after.claimedAt).toBeNull();
    expect(after.heartbeatAt).toBeNull();

    // Summary comment + agent_completed activity with commentId/run/order/actor.
    const commentRows = await testDb
      .select()
      .from(comments)
      .where(eq(comments.issueId, issue.id));
    expect(commentRows).toHaveLength(1);
    expect(commentRows[0]).toMatchObject({ authorKind: 'agent', bodyMd: 'Findings are ready' });
    const completionActs = await testDb
      .select()
      .from(activities)
      .where(eq(activities.issueId, issue.id));
    const completions = completionActs.filter((x) => x.kind === 'agent_completed');
    expect(completions).toHaveLength(1);
    expect(completions[0]!.payload).toMatchObject({
      commentId: commentRows[0]!.id,
      deliveryId,
      runId: work.runId,
      orderId: order.id,
      agentTokenId: a.token.id,
      agentTokenName: a.token.name,
    });
    expect(completions[0]!.actorKind).toBe('agent');

    const items = (await createInboxService(testDb).listInbox('newest')).filter(
      (i) => i.issue.id === issue.id,
    );
    expect(items.filter((i) => i.kind === 'agent_completion')).toHaveLength(1);
    expect(items.filter((i) => i.kind === 'agent_comment')).toHaveLength(0);
  });

  it('identical payload + same request_id replays the same delivery with no second comment or hook', async () => {
    const { issue, a, work } = await seedResearch();
    await createAutomationsService(testDb).createAutomation({
      name: 'label on review',
      trigger: { type: 'status_changed', status: 'review' },
      actions: [{ type: 'add_label', label: 'submitted' }],
    });

    const requestId = randomUUID();
    const payload = researchSubmission();
    const first = await submit(a.raw, work.runId, payload, requestId);
    expect(first.isError).toBe(false);

    const replay = await submit(a.raw, work.runId, payload, requestId);
    expect(replay.isError).toBe(false);
    expect(replay.structured.deliveryId).toBe(first.structured.deliveryId);
    expect(replay.structured.issueStatus).toBe('review');

    expect(await deliveryRows()).toHaveLength(1);
    expect(await artifactRows()).toHaveLength(1);
    const commentRows = await testDb
      .select()
      .from(comments)
      .where(eq(comments.issueId, issue.id));
    expect(commentRows).toHaveLength(1);
    const acts = await testDb.select().from(activities).where(eq(activities.issueId, issue.id));
    expect(acts.filter((x) => x.kind === 'agent_completed')).toHaveLength(1);
    // Post-commit rule hook fired exactly once across first + replay.
    expect(acts.filter((x) => x.kind === 'automation_applied')).toHaveLength(1);
    expect((await issueRow(issue.id)).labels).toContain('submitted');

    const items = (await createInboxService(testDb).listInbox('newest')).filter(
      (i) => i.issue.id === issue.id,
    );
    expect(items.filter((i) => i.kind === 'agent_completion')).toHaveLength(1);
    expect(items.filter((i) => i.kind === 'agent_comment')).toHaveLength(0);
  });

  it('same request_id with a different body is REQUEST_MISMATCH with no new delivery', async () => {
    const { a, work } = await seedResearch();
    const requestId = randomUUID();
    const first = await submit(a.raw, work.runId, researchSubmission(), requestId);
    expect(first.isError).toBe(false);

    const mismatch = await submit(
      a.raw,
      work.runId,
      researchSubmission((s) => {
        s.summary = 'Different summary';
      }),
      requestId,
    );
    expect(mismatch.isError).toBe(true);
    expect(mismatch.errorCode).toBe('REQUEST_MISMATCH');
    expect(String(mismatch.meta?.errorCode)).toBe('REQUEST_MISMATCH');
    expect(await deliveryRows()).toHaveLength(1);
  });

  it('race: two distinct request_ids produce exactly one delivery; loser is STALE_RUN', async () => {
    const { a, work } = await seedResearch();
    const [one, two] = await Promise.all([
      submit(a.raw, work.runId, researchSubmission(), randomUUID()),
      submit(
        a.raw,
        work.runId,
        researchSubmission((s) => {
          s.summary = 'Second racer';
        }),
        randomUUID(),
      ),
    ]);
    const outcomes = [one, two];
    expect(outcomes.filter((o) => !o.isError)).toHaveLength(1);
    const loser = outcomes.find((o) => o.isError)!;
    expect(loser.errorCode).toBe('STALE_RUN');
    expect(await deliveryRows()).toHaveLength(1);
  });

  it('a second distinct submit after success is STALE_RUN and writes nothing', async () => {
    const { issue, a, work } = await seedResearch();
    const first = await submit(a.raw, work.runId, researchSubmission());
    expect(first.isError).toBe(false);

    const second = await submit(a.raw, work.runId, researchSubmission());
    expect(second.isError).toBe(true);
    expect(second.errorCode).toBe('STALE_RUN');
    expect(await deliveryRows()).toHaveLength(1);
    const commentRows = await testDb
      .select()
      .from(comments)
      .where(eq(comments.issueId, issue.id));
    expect(commentRows).toHaveLength(1);
  });

  it('fail/unknown checks are valid evidence: submitted for review, never accepted/done', async () => {
    const { issue, order, a, work } = await seedResearch();
    const outcome = await submit(
      a.raw,
      work.runId,
      researchSubmission((s) => {
        s.checks[0]!.result = 'fail';
        s.checks[1]!.result = 'unknown';
      }),
    );
    expect(outcome.isError).toBe(false);
    expect(outcome.structured.issueStatus).toBe('review');
    expect((await orderRow(order.id)).state).toBe('submitted');
    expect((await issueRow(issue.id)).status).toBe('review');
  });

  it('a different token cannot submit another owner\'s run (NOT_OWNER, no writes)', async () => {
    const { issue, a, work } = await seedResearch();
    const b = await seedIdentity({
      projectIds: [(await issueRow(issue.id)).projectId],
      label: 'intruder',
    });
    const outcome = await submit(b.raw, work.runId, researchSubmission());
    expect(outcome.isError).toBe(true);
    expect(outcome.errorCode).toBe('NOT_OWNER');
    expect(await deliveryRows()).toHaveLength(0);
    const commentRows = await testDb
      .select()
      .from(comments)
      .where(eq(comments.issueId, issue.id));
    expect(commentRows).toHaveLength(0);
    expect((await runRow(work.runId)).state).toBe('running');
    void a;
  });

  it('expired lease commits expiry once and refuses STALE_RUN over _meta; no delivery', async () => {
    const { issue, order, a, work } = await seedResearch();
    await testDb
      .update(agentRuns)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(agentRuns.id, work.runId));

    const outcome = await submit(a.raw, work.runId, researchSubmission());
    expect(outcome.isError).toBe(true);
    expect(outcome.errorCode).toBe('STALE_RUN');
    expect(String(outcome.meta?.errorCode)).toBe('STALE_RUN');
    expect(await deliveryRows()).toHaveLength(0);
    expect((await runRow(work.runId)).state).toBe('expired');
    expect((await orderRow(order.id)).state).toBe('retry_wait');
    const commentRows = await testDb
      .select()
      .from(comments)
      .where(eq(comments.issueId, issue.id));
    expect(commentRows).toHaveLength(0);

    const again = await submit(a.raw, work.runId, researchSubmission());
    expect(again.isError).toBe(true);
    expect(again.errorCode).toBe('STALE_RUN');
    expect(await deliveryRows()).toHaveLength(0);
  });

  it('late attempt A cannot submit after B claimed; B submits cleanly', async () => {
    const project = await seedProject();
    const { issue, order } = await approvedIssue(project);
    const a = await seedIdentity({ projectIds: [project.id], label: 'late-a' });
    const b = await seedIdentity({ projectIds: [project.id], label: 'late-b' });

    const workA = await startRun(a.raw, a.agent.id, issue.key);
    const released = await callTool(a.raw, 'release_work', {
      run_id: workA.runId,
      request_id: randomUUID(),
      reason: 'voluntary',
      retryable: false,
    });
    expect(released.isError).toBe(false);
    expect((await orderRow(order.id)).state).toBe('held');

    // Human retry frees the order for a fresh attempt by B.
    const owner = await createWorkOrdersService(testDb).retry(
      order.id,
      `user:${(await testDb.select().from(users).limit(1))[0]!.id}`,
      randomUUID(),
    );
    expect(owner.state).toBe('queued');
    const workB = await startRun(b.raw, b.agent.id, issue.key);
    expect(workB.runId).not.toBe(workA.runId);
    expect(workB.attempt).toBe(2);

    const lateA = await submit(a.raw, workA.runId, researchSubmission());
    expect(lateA.isError).toBe(true);
    // Same token as the released attempt, but the attempt is terminal:
    // the fence classifies it STALE_RUN, never a second delivery.
    expect(lateA.errorCode).toBe('STALE_RUN');
    // A against B's live run is the cross-owner fence: NOT_OWNER.
    const crossOwner = await submit(a.raw, workB.runId, researchSubmission());
    expect(crossOwner.isError).toBe(true);
    expect(crossOwner.errorCode).toBe('NOT_OWNER');
    expect(await deliveryRows()).toHaveLength(0);

    const okB = await submit(b.raw, workB.runId, researchSubmission());
    expect(okB.isError).toBe(false);
    expect(await deliveryRows()).toHaveLength(1);
    const commentRows = await testDb
      .select()
      .from(comments)
      .where(eq(comments.issueId, issue.id));
    expect(commentRows).toHaveLength(1);
  });

  it('cancellation race: submit after human cancel is STALE_RUN and writes nothing', async () => {
    const { issue, order, user, a, work } = await seedResearch();
    await createWorkOrdersService(testDb).cancel(order.id, `user:${user.id}`, randomUUID());

    const outcome = await submit(a.raw, work.runId, researchSubmission());
    expect(outcome.isError).toBe(true);
    expect(outcome.errorCode).toBe('STALE_RUN');
    expect(await deliveryRows()).toHaveLength(0);
    const commentRows = await testDb
      .select()
      .from(comments)
      .where(eq(comments.issueId, issue.id));
    expect(commentRows).toHaveLength(0);
    expect((await issueRow(issue.id)).status).toBe('cancelled');
  });

  it('question then answer then a new run submits; the waiting attempt itself is stale', async () => {
    const { issue, a, work } = await seedResearch();
    const asked = await callTool(a.raw, 'ask_question', {
      run_id: work.runId,
      request_id: randomUUID(),
      question_md: 'Which timezone?',
      handoff_md: 'Formatter committed; timezone unresolved.',
    });
    expect(asked.isError).toBe(false);

    const staleSubmit = await submit(a.raw, work.runId, researchSubmission());
    expect(staleSubmit.isError).toBe(true);
    expect(staleSubmit.errorCode).toBe('STALE_RUN');
    expect(await deliveryRows()).toHaveLength(0);

    await createIssuesService(testDb).answerQuestionById(issue.id, asked.structured.id, {
      answerMd: 'UTC.',
    });
    const work2 = await startRun(a.raw, a.agent.id, issue.key);
    expect(work2.attempt).toBe(2);
    const ok = await submit(a.raw, work2.runId, researchSubmission());
    expect(ok.isError).toBe(false);
    expect(await deliveryRows()).toHaveLength(1);
  });

  it('pr artifact is stored by repository + number (never title) and links the issue', async () => {
    const { repo, issue, a, work } = await seedImplement();

    const outcome = await submit(a.raw, work.runId, implementSubmission(repo.id));
    expect(outcome.isError).toBe(false);
    const deliveryId = outcome.structured.deliveryId as number;

    const prs = await testDb.select().from(pullRequests);
    expect(prs).toHaveLength(1);
    expect(prs[0]).toMatchObject({ repositoryId: repo.id, number: 12 });
    const arts = await artifactRows();
    const prArt = arts.find((x) => x.role === 'patch')!;
    expect(prArt).toMatchObject({
      deliveryId,
      kind: 'pr',
      repositoryId: repo.id,
      pullRequestId: prs[0]!.id,
      headSha: 'a'.repeat(40),
    });
    const detail = await createIssuesService(testDb).getIssueByKey(issue.key);
    expect(detail.pullRequests.map((p) => p.id)).toContain(prs[0]!.id);
  });

  it('re-linking a pr artifact preserves observed merged state and existing row fields', async () => {
    const { repo, a, work } = await seedImplement();
    const [existing] = await testDb
      .insert(pullRequests)
      .values({
        repositoryId: repo.id,
        number: 12,
        title: 'Preserve this observed title',
        url: 'https://github.com/owner/repo/pull/12',
        state: 'merged',
      })
      .returning();

    const outcome = await submit(
      a.raw,
      work.runId,
      implementSubmission(repo.id, (s) => {
        const patch = s.artifacts.find((x) => x.role === 'patch')!;
        patch.value = 'owner/repo#12';
      }),
    );
    expect(outcome.isError).toBe(false);
    const arts = await artifactRows();
    expect(arts.find((x) => x.role === 'patch')).toMatchObject({ pullRequestId: existing.id });
    const [after] = await testDb
      .select()
      .from(pullRequests)
      .where(eq(pullRequests.id, existing.id));
    expect(after).toMatchObject({ state: 'merged', title: 'Preserve this observed title' });
    expect(await testDb.select().from(pullRequests)).toHaveLength(1);
  });

  it('pr artifact URLs naming a foreign host or another repository are rejected; the stored URL is always canonical', async () => {
    const { repo, issue, order, a, work } = await seedImplement();

    const evilValues = [
      'https://evil.example/owner/repo/pull/12',
      'https://github.com/other/repo/pull/12',
      'other/repo#12',
    ];
    for (const value of evilValues) {
      const outcome = await submit(
        a.raw,
        work.runId,
        implementSubmission(repo.id, (s) => {
          s.artifacts.find((x) => x.role === 'patch')!.value = value;
        }),
      );
      expect(outcome.isError, value).toBe(true);
      expect(outcome.errorCode, value).toBe('INVALID_RESULT');
      expect(await deliveryRows()).toHaveLength(0);
      // Never bind (or store verbatim) a foreign PR URL.
      expect(await testDb.select().from(pullRequests)).toHaveLength(0);
      expect((await runRow(work.runId)).state).toBe('running');
      expect((await orderRow(order.id)).state).toBe('running');
    }
    void issue;

    // A matching-layout value on www.github.com is accepted, but the
    // stored URL is constructed from the repository row — never the
    // submitted string — and a padded head_sha is trimmed before its
    // 40-hex check and storage.
    const ok = await submit(
      a.raw,
      work.runId,
      implementSubmission(repo.id, (s) => {
        const patch = s.artifacts.find((x) => x.role === 'patch')!;
        patch.value = 'https://www.github.com/Owner/Repo/pull/12?plain=1';
        patch.head_sha = `  ${'a'.repeat(40)}  `;
      }),
    );
    expect(ok.isError).toBe(false);
    const [pr] = await testDb.select().from(pullRequests);
    expect(pr).toMatchObject({
      repositoryId: repo.id,
      number: 12,
      url: 'https://github.com/owner/repo/pull/12',
    });
    const arts = await artifactRows();
    expect(arts.find((x) => x.role === 'patch')).toMatchObject({
      headSha: 'a'.repeat(40),
      pullRequestId: pr!.id,
    });
  });

  it('summary comment fires no agent_comment automation — only the status_changed hook (controller ruling)', async () => {
    const { issue, a, work } = await seedResearch();
    const automationsSvc = createAutomationsService(testDb);
    const commentRule = await automationsSvc.createAutomation({
      name: 'label on agent comment',
      trigger: { type: 'agent_comment' },
      actions: [{ type: 'add_label', label: 'agent-commented' }],
    });
    const statusRule = await automationsSvc.createAutomation({
      name: 'label on review',
      trigger: { type: 'status_changed', status: 'review' },
      actions: [{ type: 'add_label', label: 'submitted' }],
    });

    const outcome = await submit(a.raw, work.runId, researchSubmission());
    expect(outcome.isError).toBe(false);

    // The documented post-commit hook is the status_changed evaluation;
    // the summary is an agent_completed comment, not a plain agent
    // comment, so legacy agent_comment semantics are not triggered.
    const labels = (await issueRow(issue.id)).labels;
    expect(labels).toContain('submitted');
    expect(labels).not.toContain('agent-commented');
    const acts = await testDb.select().from(activities).where(eq(activities.issueId, issue.id));
    const applied = acts.filter((x) => x.kind === 'automation_applied');
    expect(applied).toHaveLength(1);
    expect(applied[0]!.payload).toMatchObject({ automationId: statusRule.id });
    expect(applied[0]!.payload).not.toMatchObject({ automationId: commentRule.id });
  });

  it('pr artifact pointing at a different in-scope repository than its role requires fails INVALID_RESULT', async () => {
    const project = await seedProject();
    const [repoA] = await testDb
      .insert(repositories)
      .values({ name: 'App A', slug: 'app-a', githubFullName: 'owner/repo-a', defaultBranch: 'main' })
      .returning();
    const [repoB] = await testDb
      .insert(repositories)
      .values({ name: 'App B', slug: 'app-b', githubFullName: 'owner/repo-b', defaultBranch: 'main' })
      .returning();
    const snapshot = {
      ...implementSnapshot(repoA.id),
      allowedRepositoryIds: [repoA.id, repoB.id],
    };
    const { issue } = await approvedIssue(project, snapshot);
    const a = await seedIdentity({
      projectIds: [project.id],
      repoIds: [repoA.id, repoB.id],
      label: 'role-repo',
    });
    const work = await startRun(a.raw, a.agent.id, issue.key);

    const outcome = await submit(
      a.raw,
      work.runId,
      implementSubmission(repoA.id, (s) => {
        s.artifacts.find((x) => x.role === 'patch')!.repository_id = repoB.id;
      }),
    );
    expect(outcome.isError).toBe(true);
    expect(outcome.errorCode).toBe('INVALID_RESULT');
    expect(outcome.text).toContain('must reference repository');
    expect(await deliveryRows()).toHaveLength(0);
    expect(await testDb.select().from(pullRequests)).toHaveLength(0);

    const ok = await submit(
      a.raw,
      work.runId,
      implementSubmission(repoA.id, (s) => {
        // The value must name repoA (owner/repo-a); a mismatched explicit
        // owner/repo segment is rejected by the URL binding check.
        s.artifacts.find((x) => x.role === 'patch')!.value =
          'https://github.com/owner/repo-a/pull/12';
      }),
    );
    expect(ok.isError).toBe(false);
  });

  it('commit and test artifacts are stored as evidence references with no PR binding', async () => {
    const project = await seedProject();
    const [repo] = await testDb
      .insert(repositories)
      .values({ name: 'App', slug: 'app', githubFullName: 'owner/repo', defaultBranch: 'main' })
      .returning();
    const snapshot: WorkOrderSnapshot = {
      ...implementSnapshot(repo.id),
      requiredArtifactRoles: [
        { role: 'patch', kind: 'commit', repositoryId: repo.id },
        { role: 'verification', kind: 'test', repositoryId: repo.id },
      ],
    };
    const { issue } = await approvedIssue(project, snapshot);
    const a = await seedIdentity({
      projectIds: [project.id],
      repoIds: [repo.id],
      label: 'evidence-kinds',
    });
    const work = await startRun(a.raw, a.agent.id, issue.key);
    const outcome = await submit(a.raw, work.runId, {
      summary: 'Evidence kinds',
      checks: [
        { criterion_id: 'c1', result: 'pass', evidence: 'e1' },
        { criterion_id: 'c2', result: 'pass', evidence: 'e2' },
      ],
      artifacts: [
        { role: 'patch', kind: 'commit', value: 'c'.repeat(40), repository_id: repo.id },
        { role: 'verification', kind: 'test', value: 'tests/integration/deliveries.test.ts', repository_id: repo.id },
      ],
    });
    expect(outcome.isError).toBe(false);
    const arts = await artifactRows();
    expect(arts.map((x) => x.kind).sort()).toEqual(['commit', 'test']);
    expect(arts.every((x) => x.pullRequestId === null)).toBe(true);
    expect(await testDb.select().from(pullRequests)).toHaveLength(0);
  });

  // ---- Validation: every invalid shape is INVALID_RESULT with no partial writes,
  // and the live run can still submit validly afterwards.
  const researchInvalidCases: Array<{
    name: string;
    mutate: (s: WireSubmission) => void;
  }> = [
    {
      name: 'missing criterion',
      mutate: (s) => {
        s.checks = s.checks.filter((c) => c.criterion_id !== 'c2');
      },
    },
    {
      name: 'unknown criterion',
      mutate: (s) => {
        s.checks.push({ criterion_id: 'nope', result: 'pass', evidence: 'x' });
      },
    },
    {
      name: 'duplicate criterion',
      mutate: (s) => {
        s.checks.push({ criterion_id: 'c1', result: 'pass', evidence: 'x' });
      },
    },
    {
      name: 'missing required role',
      mutate: (s) => {
        s.artifacts = [];
      },
    },
    {
      name: 'unknown role',
      mutate: (s) => {
        s.artifacts.push({ role: 'extra', kind: 'report', value: 'x' });
      },
    },
    {
      name: 'duplicate role',
      mutate: (s) => {
        s.artifacts.push({ role: 'report', kind: 'report', value: 'x' });
      },
    },
    {
      name: 'wrong kind for required role',
      mutate: (s) => {
        s.artifacts[0]!.kind = 'commit';
      },
    },
    {
      name: 'report value over 32 KiB',
      mutate: (s) => {
        s.artifacts[0]!.value = 'r'.repeat(32 * 1024 + 1);
      },
    },
    {
      name: 'total submission over 64 KiB',
      mutate: (s) => {
        s.summary = 's'.repeat(70_000);
      },
    },
    {
      name: 'more than 32 checks',
      mutate: (s) => {
        s.checks = Array.from({ length: 33 }, (_, i) => ({
          criterion_id: `c${i}`,
          result: 'pass',
          evidence: 'x',
        }));
      },
    },
    {
      name: 'more than 16 artifacts',
      mutate: (s) => {
        s.artifacts = Array.from({ length: 17 }, (_, i) => ({
          role: `role-${i}`,
          kind: 'report',
          value: 'x',
        }));
      },
    },
    {
      name: 'empty summary',
      mutate: (s) => {
        s.summary = '   ';
      },
    },
  ];

  for (const invalidCase of researchInvalidCases) {
    it(`invalid research submission (${invalidCase.name}) fails INVALID_RESULT with no partial writes`, async () => {
      const { issue, order, a, work } = await seedResearch();
      const outcome = await submit(a.raw, work.runId, researchSubmission(invalidCase.mutate));
      expect(outcome.isError).toBe(true);
      expect(outcome.errorCode).toBe('INVALID_RESULT');
      expect(String(outcome.meta?.errorCode)).toBe('INVALID_RESULT');
      expect(await deliveryRows()).toHaveLength(0);
      expect(await artifactRows()).toHaveLength(0);
      expect((await runRow(work.runId)).state).toBe('running');
      expect((await orderRow(order.id)).state).toBe('running');
      const commentRows = await testDb
        .select()
        .from(comments)
        .where(eq(comments.issueId, issue.id));
      expect(commentRows).toHaveLength(0);

      // The live run is unharmed: a valid submission still lands.
      const ok = await submit(a.raw, work.runId, researchSubmission());
      expect(ok.isError).toBe(false);
      expect(await deliveryRows()).toHaveLength(1);
    });
  }

  const implementInvalidCases: Array<{
    name: string;
    mutate: (repoId: number, s: WireSubmission) => void;
  }> = [
    {
      name: 'pr artifact with short head_sha',
      mutate: (_repoId, s) => {
        s.artifacts.find((x) => x.role === 'patch')!.head_sha = 'abc123';
      },
    },
    {
      name: 'pr artifact with non-hex head_sha',
      mutate: (_repoId, s) => {
        s.artifacts.find((x) => x.role === 'patch')!.head_sha = 'g'.repeat(40);
      },
    },
    {
      name: 'pr artifact with overlong head_sha',
      mutate: (_repoId, s) => {
        s.artifacts.find((x) => x.role === 'patch')!.head_sha = 'a'.repeat(41);
      },
    },
    {
      name: 'pr artifact without head_sha',
      mutate: (_repoId, s) => {
        delete s.artifacts.find((x) => x.role === 'patch')!.head_sha;
      },
    },
    {
      name: 'pr artifact without repository_id',
      mutate: (_repoId, s) => {
        delete s.artifacts.find((x) => x.role === 'patch')!.repository_id;
      },
    },
    {
      name: 'pr artifact repository outside approved scope',
      mutate: (_repoId, s) => {
        s.artifacts.find((x) => x.role === 'patch')!.repository_id = 999_999;
      },
    },
    {
      name: 'report artifact claiming an out-of-scope repository',
      mutate: (_repoId, s) => {
        s.artifacts.find((x) => x.role === 'report')!.repository_id = 424_242;
      },
    },
    {
      name: 'pr artifact value without a pull number',
      mutate: (_repoId, s) => {
        s.artifacts.find((x) => x.role === 'patch')!.value = 'no number here';
      },
    },
  ];

  for (const invalidCase of implementInvalidCases) {
    it(`invalid implement submission (${invalidCase.name}) fails INVALID_RESULT with no partial writes`, async () => {
      const { repo, issue, order, a, work } = await seedImplement();
      const outcome = await submit(
        a.raw,
        work.runId,
        implementSubmission(repo.id, (s) => invalidCase.mutate(repo.id, s)),
      );
      expect(outcome.isError).toBe(true);
      expect(outcome.errorCode).toBe('INVALID_RESULT');
      expect(await deliveryRows()).toHaveLength(0);
      expect(await artifactRows()).toHaveLength(0);
      expect(await testDb.select().from(pullRequests)).toHaveLength(0);
      expect((await runRow(work.runId)).state).toBe('running');
      expect((await orderRow(order.id)).state).toBe('running');
      const commentRows = await testDb
        .select()
        .from(comments)
        .where(eq(comments.issueId, issue.id));
      expect(commentRows).toHaveLength(0);

      const ok = await submit(a.raw, work.runId, implementSubmission(repo.id));
      expect(ok.isError).toBe(false);
      expect(await deliveryRows()).toHaveLength(1);
    });
  }

  // Fix E follow-up: stored snapshots stay readable forever (uncapped read
  // schema) even when a legacy oversized row exists; submission still
  // fail-closes with INVALID_RESULT and records nothing.
  it('legacy oversized order (33 criteria, direct insert) reads everywhere but cannot submit', async () => {
    const project = await seedProject();
    const issue = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Legacy oversized scope',
    });
    const oversized: WorkOrderSnapshot = {
      ...RESEARCH_SNAPSHOT,
      criteria: Array.from({ length: 33 }, (_, i) => ({
        id: `c${i + 1}`,
        text: `Criterion ${i + 1}`,
      })),
    };
    const [order] = await testDb
      .insert(workOrders)
      .values({
        issueId: issue.id,
        kind: 'research',
        scopeVersion: issue.scopeVersion,
        snapshot: oversized,
      })
      .returning();
    // Approval normally projects queued work to todo+agent; mimic it so
    // acquisition can proceed exactly as for an approved order.
    await testDb
      .update(issuesTable)
      .set({ status: 'todo', assigneeKind: 'agent' })
      .where(eq(issuesTable.id, issue.id));

    const a = await seedIdentity({ projectIds: [project.id], label: 'oversized' });
    const work = await startRun(a.raw, a.agent.id, issue.key);

    const ctx = await callTool(a.raw, 'get_work_context', { run_id: work.runId });
    expect(ctx.isError).toBe(false);
    expect(ctx.structured.order.criteria).toHaveLength(33);

    const setupRes = await app.request('/api/v1/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'owner@example.com', password: 'correct horse battery staple' }),
    });
    expect(setupRes.status).toBe(201);
    const cookieParts = (setupRes.headers.get('set-cookie') ?? '')
      .split(/,(?=[^;]+?=)/)
      .map((line) => line.split(';')[0]!.trim())
      .filter((pair) => pair.startsWith('tb_session=') || pair.startsWith('tb_csrf='));
    const cookie = cookieParts.join('; ');

    const issueViewRes = await app.request(`/api/v1/work/issues/${issue.id}`, {
      headers: { cookie },
    });
    expect(issueViewRes.status).toBe(200);
    const issueView = (await issueViewRes.json()) as any;
    expect(issueView.currentOrder.id).toBe(order!.id);
    expect(issueView.currentOrder.snapshot.criteria).toHaveLength(33);
    // The stored row must parse through the response (read) contract.
    expect(() => workOrderResponseSchema.parse(issueView.currentOrder)).not.toThrow();

    const overviewRes = await app.request('/api/v1/work/overview', { headers: { cookie } });
    expect(overviewRes.status).toBe(200);

    const outcome = await submit(
      a.raw,
      work.runId,
      researchSubmission((s) => {
        s.checks = oversized.criteria.map((c) => ({
          criterion_id: c.id,
          result: 'pass',
          evidence: 'evidence',
        }));
      }),
    );
    expect(outcome.isError).toBe(true);
    expect(outcome.errorCode).toBe('INVALID_RESULT');
    expect(await deliveryRows()).toHaveLength(0);
    expect((await runRow(work.runId)).state).toBe('running');
  });
});
