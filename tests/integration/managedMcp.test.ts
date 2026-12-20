import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import {
  agentRuns,
  apiTokens,
  issues as issuesTable,
  projects,
  users,
  workOrders,
} from '../../src/server/db/schema.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import type { WorkOrderSnapshot } from '../../src/shared/contracts.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';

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
    // Machine-readable code must survive the real HTTP/JSON-RPC transport
    // in tool-result metadata (not only in an in-process return value).
    errorCode: (meta?.errorCode ?? result.structuredContent?.errorCode) as string | undefined,
    meta,
    raw,
  };
}

const RESEARCH_SNAPSHOT: WorkOrderSnapshot = {
  objective: 'Investigate the options',
  description: '',
  criteria: [{ id: 'c1', text: 'Report written' }],
  allowedRepositoryIds: [],
  requiredCapabilities: [],
  requiredArtifactRoles: [{ role: 'report', kind: 'report' }],
  requiresHumanReview: true,
  maxAttempts: 3,
  initialBaseCommits: [],
};

async function seedManagedProject(keyPrefix = 'IS', mode: 'managed' | 'legacy' | 'paused' = 'managed') {
  const [project] = await testDb
    .insert(projects)
    .values({
      name: `Project ${keyPrefix}`,
      slug: keyPrefix.toLowerCase(),
      keyPrefix,
      executionMode: mode,
    })
    .returning();
  return project;
}

async function seedIdentity(opts: {
  kind?: 'interactive' | 'runner';
  capacity?: number;
  projectIds: number[];
  label: string;
}) {
  const raw = `tb_managed-${opts.label}-token`;
  const [token] = await testDb
    .insert(apiTokens)
    .values({ name: `managed-${opts.label}`, tokenHash: hashToken(raw) })
    .returning();
  const agent = await createAgentsService(testDb).registerAgent({
    tokenId: token.id,
    displayName: `Agent ${opts.label}`,
    kind: opts.kind ?? 'interactive',
    capacity: opts.capacity ?? 1,
    allowedProjectIds: opts.projectIds,
    allowedRepositoryIds: [],
    capabilityLabels: [],
  });
  return { raw, token, agent, tokenHash: hashToken(raw) };
}

async function approvedIssue(
  project: typeof projects.$inferSelect,
  opts: { title?: string; priority?: 'urgent' | 'high' | 'medium' | 'low' | 'none'; snapshot?: WorkOrderSnapshot } = {},
) {
  const issuesSvc = createIssuesService(testDb);
  const issue = await insertUnqueuedIssue(testDb, {
    projectId: project.id,
    title: opts.title ?? 'Managed task',
    priority: opts.priority ?? 'none',
  });
  const [user] = await testDb
    .insert(users)
    .values({ email: `approver-${randomUUID()}@example.com`, passwordHash: 'hash' })
    .returning();
  const order = await createWorkOrdersService(testDb).approve(
    issue.id,
    (await issueRow(issue.id)).scopeVersion,
    opts.snapshot ?? RESEARCH_SNAPSHOT,
    `user:${user.id}`,
    randomUUID(),
  );
  return { issue, order, user };
}

async function issueRow(issueId: number) {
  const [row] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, issueId));
  return row;
}

async function orderRow(orderId: number) {
  const [row] = await testDb.select().from(workOrders).where(eq(workOrders.id, orderId));
  return row;
}

async function runsForOrder(orderId: number) {
  return testDb.select().from(agentRuns).where(eq(agentRuns.orderId, orderId));
}

const EXPECTED_MANAGED_TOOLS = [
  'add_comment',
  'ask_question',
  'claim_issue',
  'claim_next_issue',
  'complete_issue',
  'create_automation',
  'create_followup',
  'create_issue',
  'create_project',
  'delete_automation',
  'get_capabilities',
  'get_issue',
  'get_issue_context',
  'get_work_context',
  'heartbeat_issue',
  'heartbeat_run',
  'link_pull_request',
  'list_automations',
  'list_issues',
  'list_projects',
  'list_repositories',
  'register_repository',
  'release_work',
  'report_progress',
  'start_work',
  'submit_work',
  'update_automation',
  'update_issue',
  'update_repository',
  'wait_for_work',
];

describe.skipIf(!url)('managed MCP operations (3A)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb });
  });

  it('tools/list and get_capabilities agree on the exact registry, with managed_v2 (4C)', async () => {
    const project = await seedManagedProject();
    const a = await seedIdentity({ projectIds: [project.id], label: 'a' });

    const { body } = await rpc('tools/list', {}, a.raw);
    const tools = (body.result?.tools ?? []) as Array<{ name: string }>;
    expect(tools.map((t) => t.name).sort()).toEqual(EXPECTED_MANAGED_TOOLS);

    const caps = await callTool(a.raw, 'get_capabilities', {});
    expect(caps.isError).toBe(false);
    expect(caps.structured.protocolVersion).toBe(1);
    expect([...(caps.structured.tools as string[])].sort()).toEqual(EXPECTED_MANAGED_TOOLS);
    // 4C activation: managed_v2 is advertised with the full tool set.
    expect(caps.structured.features).toContain('managed_v2');
  });

  it('named start_work and claim_next_issue agree on the Work shape; replay returns the same run', async () => {
    const project = await seedManagedProject();
    const low = await approvedIssue(project, { title: 'Low task', priority: 'low' });
    const urgent = await approvedIssue(project, { title: 'Urgent task', priority: 'urgent' });
    const a = await seedIdentity({ projectIds: [project.id], capacity: 2, label: 'a' });

    const next = await callTool(a.raw, 'claim_next_issue', {
      agent_id: a.agent.id,
      request_id: randomUUID(),
    });
    expect(next.isError).toBe(false);
    const nextWork = next.structured.work;
    expect(nextWork.issueKey).toBe(urgent.issue.key);
    expect(nextWork.orderId).toBe(urgent.order.id);

    const namedReq = randomUUID();
    const named = await callTool(a.raw, 'start_work', {
      issue_key: low.issue.key,
      agent_id: a.agent.id,
      request_id: namedReq,
    });
    expect(named.isError).toBe(false);
    const namedWork = named.structured.work;
    expect(namedWork.issueKey).toBe(low.issue.key);

    for (const work of [nextWork, namedWork]) {
      expect(Object.keys(work).sort()).toEqual(
        expect.arrayContaining([
          'runId',
          'orderId',
          'issueKey',
          'attempt',
          'expiresAt',
          'scopeVersion',
          'contextVersion',
          'prompt',
          'repositories',
        ]),
      );
      expect(work.prompt).toContain('Investigate the options');
      expect(work.attempt).toBe(1);
    }
    // No token material anywhere in the transport payloads.
    for (const outcome of [next, named]) {
      expect(outcome.raw).not.toContain(a.raw);
      expect(outcome.raw).not.toContain(a.tokenHash);
    }

    // Transport replay of the same logical start returns the same run.
    const replay = await callTool(a.raw, 'start_work', {
      issue_key: low.issue.key,
      agent_id: a.agent.id,
      request_id: namedReq,
    });
    expect(replay.isError).toBe(false);
    expect(replay.structured.work.runId).toBe(namedWork.runId);
    expect(await runsForOrder(low.order.id)).toHaveLength(1);
  });

  it('owner B cannot renew A over the transport; forged owner fields are ignored', async () => {
    const project = await seedManagedProject();
    const { issue } = await approvedIssue(project);
    const a = await seedIdentity({ projectIds: [project.id], label: 'a' });
    const b = await seedIdentity({ projectIds: [project.id], label: 'b' });

    const started = await callTool(a.raw, 'start_work', {
      issue_key: issue.key,
      agent_id: a.agent.id,
      request_id: randomUUID(),
    });
    expect(started.isError).toBe(false);
    const runId = started.structured.work.runId as number;

    const bRenew = await callTool(b.raw, 'heartbeat_run', {
      run_id: runId,
      request_id: randomUUID(),
      // Forged owner fields must be stripped by the schema and ignored:
      // ownership comes from the bearer token only.
      token_id: a.token.id,
      owner_token_id: a.token.id,
      tokenId: a.token.id,
    });
    expect(bRenew.isError).toBe(true);
    expect(bRenew.errorCode).toBe('NOT_OWNER');
    expect(String(bRenew.meta?.errorCode)).toBe('NOT_OWNER');

    const bContext = await callTool(b.raw, 'get_work_context', { run_id: runId });
    expect(bContext.isError).toBe(true);
    expect(bContext.errorCode).toBe('NOT_OWNER');

    // A's own renewal works, even with forged B fields attached.
    const aRenew = await callTool(a.raw, 'heartbeat_run', {
      run_id: runId,
      request_id: randomUUID(),
      token_id: b.token.id,
    });
    expect(aRenew.isError).toBe(false);
    expect(typeof aRenew.structured.expiresAt).toBe('string');
  });

  it('expired operations return machine-readable STALE_RUN; reads do not commit expiry', async () => {
    const project = await seedManagedProject();
    const { issue, order } = await approvedIssue(project);
    const a = await seedIdentity({ projectIds: [project.id], label: 'a' });

    const started = await callTool(a.raw, 'start_work', {
      issue_key: issue.key,
      agent_id: a.agent.id,
      request_id: randomUUID(),
    });
    const runId = started.structured.work.runId as number;
    await testDb
      .update(agentRuns)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(agentRuns.id, runId));

    // A read computes effective expiry but must not commit the transition.
    const ctx = await callTool(a.raw, 'get_work_context', { run_id: runId });
    expect(ctx.isError).toBe(true);
    expect(ctx.errorCode).toBe('STALE_RUN');
    expect((await orderRow(order.id)).state).toBe('running');

    // The fenced write commits the expiry exactly once, then refuses stale.
    const hb = await callTool(a.raw, 'heartbeat_run', {
      run_id: runId,
      request_id: randomUUID(),
    });
    expect(hb.isError).toBe(true);
    expect(hb.errorCode).toBe('STALE_RUN');
    expect((await orderRow(order.id)).state).toBe('retry_wait');

    const prog = await callTool(a.raw, 'report_progress', {
      run_id: runId,
      request_id: randomUUID(),
      summary: 'still here?',
    });
    expect(prog.isError).toBe(true);
    expect(prog.errorCode).toBe('STALE_RUN');
  });

  it('scope drift after acquisition is refused as SCOPE_CHANGED', async () => {
    const project = await seedManagedProject();
    const { issue } = await approvedIssue(project);
    const a = await seedIdentity({ projectIds: [project.id], label: 'a' });
    const started = await callTool(a.raw, 'start_work', {
      issue_key: issue.key,
      agent_id: a.agent.id,
      request_id: randomUUID(),
    });
    const runId = started.structured.work.runId as number;
    await testDb
      .update(issuesTable)
      .set({ scopeVersion: (await issueRow(issue.id)).scopeVersion + 1 })
      .where(eq(issuesTable.id, issue.id));

    const ctx = await callTool(a.raw, 'get_work_context', { run_id: runId });
    expect(ctx.isError).toBe(true);
    expect(ctx.errorCode).toBe('SCOPE_CHANGED');

    const hb = await callTool(a.raw, 'heartbeat_run', {
      run_id: runId,
      request_id: randomUUID(),
    });
    expect(hb.isError).toBe(true);
    expect(hb.errorCode).toBe('SCOPE_CHANGED');
  });

  it('legacy issue_key tools cannot complete managed work; managed tools refuse legacy projects', async () => {
    const project = await seedManagedProject();
    const { issue } = await approvedIssue(project);
    const a = await seedIdentity({ projectIds: [project.id], label: 'a' });
    const started = await callTool(a.raw, 'start_work', {
      issue_key: issue.key,
      agent_id: a.agent.id,
      request_id: randomUUID(),
    });
    expect(started.isError).toBe(false);

    const completed = await callTool(a.raw, 'complete_issue', {
      issue_key: issue.key,
      summary: 'pretend done',
    });
    expect(completed.isError).toBe(true);
    expect(completed.errorCode).toBe('NOT_ELIGIBLE');

    const legacyClaim = await callTool(a.raw, 'claim_issue', { issue_key: issue.key });
    expect(legacyClaim.isError).toBe(true);
    expect(legacyClaim.errorCode).toBe('NOT_ELIGIBLE');

    const legacyAsk = await callTool(a.raw, 'ask_question', {
      issue_key: issue.key,
      question_md: 'Legacy unscoped?',
    });
    expect(legacyAsk.isError).toBe(true);
    expect(legacyAsk.errorCode).toBe('NOT_ELIGIBLE');

    // Legacy projects refuse managed acquisition outright (no runs created).
    const legacyProject = await seedManagedProject('LG', 'legacy');
    const legacyIssue = await createIssuesService(testDb).createIssue({
      projectId: legacyProject.id,
      title: 'Legacy task',
    });
    const legacyAgent = await seedIdentity({
      projectIds: [legacyProject.id],
      label: 'legacy',
    });
    const legacyStart = await callTool(legacyAgent.raw, 'start_work', {
      issue_key: legacyIssue.key,
      agent_id: legacyAgent.agent.id,
      request_id: randomUUID(),
    });
    expect(legacyStart.isError).toBe(true);
    expect(legacyStart.errorCode).toBe('NOT_ELIGIBLE');
    expect(await testDb.select().from(agentRuns)).toHaveLength(1); // only the managed run above
  });

  it('get_work_context returns family, decisions, order requirements and the interactive prompt', async () => {
    const project = await seedManagedProject();
    const { issue, order } = await approvedIssue(project);
    const a = await seedIdentity({ projectIds: [project.id], label: 'a' });
    const started = await callTool(a.raw, 'start_work', {
      issue_key: issue.key,
      agent_id: a.agent.id,
      request_id: randomUUID(),
    });
    const work = started.structured.work;

    // 5B: an equal `since_version` answers the unchanged shortcut…
    const unchanged = await callTool(a.raw, 'get_work_context', {
      run_id: work.runId,
      since_version: work.contextVersion,
    });
    expect(unchanged.isError).toBe(false);
    expect(unchanged.structured).toEqual({
      unchanged: true,
      contextVersion: work.contextVersion,
    });

    // …and an omitted version returns the fresh full context.
    const ctx = await callTool(a.raw, 'get_work_context', {
      run_id: work.runId,
    });
    expect(ctx.isError).toBe(false);
    expect(ctx.structured.runId).toBe(work.runId);
    expect(ctx.structured.orderId).toBe(order.id);
    expect(ctx.structured.issueKey).toBe(issue.key);
    expect(ctx.structured.family).toEqual({
      parent: null,
      siblings: [],
      subIssues: [],
      subIssueCounts: { total: 0, done: 0, cancelled: 0 },
    });
    expect(ctx.structured.decisions).toEqual([]);
    expect(ctx.structured.order).toMatchObject({
      kind: 'research',
      criteria: [{ id: 'c1', text: 'Report written' }],
      requiresHumanReview: true,
      maxAttempts: 3,
    });
    // Interactive ownership instructions: renew/refresh during long work.
    expect(ctx.structured.prompt).toContain('heartbeat_run');
    expect(ctx.structured.prompt).toContain('start_work');
    expect(ctx.structured.prompt).not.toContain('runner outcome');
  });

  it('runner-owned work gets runner instructions instead of interactive claim instructions', async () => {
    const project = await seedManagedProject();
    const { issue } = await approvedIssue(project);
    const runner = await seedIdentity({
      projectIds: [project.id],
      kind: 'runner',
      label: 'runner',
    });
    const started = await callTool(runner.raw, 'start_work', {
      issue_key: issue.key,
      agent_id: runner.agent.id,
      request_id: randomUUID(),
    });
    expect(started.isError).toBe(false);
    const prompt = started.structured.work.prompt as string;
    expect(prompt).toContain('runner outcome');
    expect(prompt).not.toContain('start_work exactly once');
  });

  it('managed ask_question is run-bound, answers resume the same order, legacy ask still works', async () => {
    const project = await seedManagedProject();
    const { issue, order, user } = await approvedIssue(project);
    const a = await seedIdentity({ projectIds: [project.id], label: 'a' });
    const started = await callTool(a.raw, 'start_work', {
      issue_key: issue.key,
      agent_id: a.agent.id,
      request_id: randomUUID(),
    });
    const runId = started.structured.work.runId as number;

    // Partial managed trio (no handoff) is a validation error, not a legacy ask.
    const partial = await callTool(a.raw, 'ask_question', {
      run_id: runId,
      request_id: randomUUID(),
      question_md: 'Missing handoff?',
    });
    expect(partial.isError).toBe(true);

    const asked = await callTool(a.raw, 'ask_question', {
      run_id: runId,
      request_id: randomUUID(),
      question_md: 'Which timezone?',
      options: ['UTC', 'Local'],
      recommended_default_md: 'UTC',
      handoff_md: 'Formatter committed; timezone unresolved.',
    });
    expect(asked.isError).toBe(false);
    expect(asked.structured.runId).toBe(runId);
    expect(asked.structured.status).toBe('open');
    expect((await orderRow(order.id)).state).toBe('waiting_answer');
    expect((await issueRow(issue.id)).status).toBe('blocked');

    // Human answers; the next attempt on the same order sees the decision.
    await createIssuesService(testDb).answerQuestionById(issue.id, asked.structured.id, {
      answerMd: 'UTC it is.',
    });
    const restarted = await callTool(a.raw, 'start_work', {
      issue_key: issue.key,
      agent_id: a.agent.id,
      request_id: randomUUID(),
    });
    expect(restarted.isError).toBe(false);
    expect(restarted.structured.work.attempt).toBe(2);
    const ctx = await callTool(a.raw, 'get_work_context', {
      run_id: restarted.structured.work.runId,
    });
    expect(ctx.isError).toBe(false);
    expect(ctx.structured.decisions).toHaveLength(1);
    expect(ctx.structured.decisions[0]).toMatchObject({
      questionMd: 'Which timezone?',
      answerMd: 'UTC it is.',
      handoffMd: 'Formatter committed; timezone unresolved.',
    });
    expect(ctx.structured.prompt).toContain('UTC it is.');

    // Legacy shape on a legacy project is unchanged.
    const legacyProject = await seedManagedProject('LG', 'legacy');
    const legacyIssue = await createIssuesService(testDb).createIssue({
      projectId: legacyProject.id,
      title: 'Legacy ask task',
    });
    const legacyAgent = await seedIdentity({ projectIds: [legacyProject.id], label: 'legacy' });
    const claimed = await callTool(legacyAgent.raw, 'claim_issue', {
      issue_key: legacyIssue.key,
    });
    expect(claimed.isError).toBe(true);
    const legacyAsked = await callTool(legacyAgent.raw, 'ask_question', {
      issue_key: legacyIssue.key,
      question_md: 'Legacy decision?',
    });
    expect(legacyAsked.isError).toBe(false);
    expect(legacyAsked.structured.status).toBe('open');
    expect(legacyAsked.structured.runId).toBeNull();
    void user;
  });

  it('report_progress replays by request_id and mismatches are REQUEST_MISMATCH', async () => {
    const project = await seedManagedProject();
    const { issue } = await approvedIssue(project);
    const a = await seedIdentity({ projectIds: [project.id], label: 'a' });
    const started = await callTool(a.raw, 'start_work', {
      issue_key: issue.key,
      agent_id: a.agent.id,
      request_id: randomUUID(),
    });
    const runId = started.structured.work.runId as number;

    const req = randomUUID();
    const first = await callTool(a.raw, 'report_progress', {
      run_id: runId,
      request_id: req,
      summary: 'Halfway there.',
    });
    expect(first.isError).toBe(false);
    const replay = await callTool(a.raw, 'report_progress', {
      run_id: runId,
      request_id: req,
      summary: 'Halfway there.',
    });
    expect(replay.isError).toBe(false);
    expect(replay.structured.contextVersion).toBe(first.structured.contextVersion);

    const mismatch = await callTool(a.raw, 'report_progress', {
      run_id: runId,
      request_id: req,
      summary: 'A different summary under the same UUID.',
    });
    expect(mismatch.isError).toBe(true);
    expect(mismatch.errorCode).toBe('REQUEST_MISMATCH');

    const releaseReq = randomUUID();
    const released = await callTool(a.raw, 'release_work', {
      run_id: runId,
      request_id: releaseReq,
      reason: 'voluntary',
      retryable: false,
    });
    expect(released.isError).toBe(false);
    expect(released.structured.orderState).toBe('held');
    const releaseReplay = await callTool(a.raw, 'release_work', {
      run_id: runId,
      request_id: releaseReq,
      reason: 'voluntary',
      retryable: false,
    });
    expect(releaseReplay.isError).toBe(false);
    expect(releaseReplay.structured.orderState).toBe('held');
  });

  it('empty queue is a poll result, missing fields fail, capacity is machine-readable', async () => {
    const project = await seedManagedProject();
    const a = await seedIdentity({ projectIds: [project.id], capacity: 1, label: 'a' });

    const empty = await callTool(a.raw, 'claim_next_issue', {
      agent_id: a.agent.id,
      request_id: randomUUID(),
    });
    expect(empty.isError).toBe(false);
    expect(empty.structured.work).toBeNull();
    expect(empty.structured.retryAfterMs).toBe(30_000);

    const missing = await callTool(a.raw, 'start_work', { issue_key: 'IS-1' });
    expect(missing.isError).toBe(true);

    const malformed = await callTool(a.raw, 'heartbeat_run', {
      run_id: 1,
      request_id: 'not-a-uuid',
    });
    expect(malformed.isError).toBe(true);

    const first = await approvedIssue(project, { title: 'First' });
    const second = await approvedIssue(project, { title: 'Second' });
    const started = await callTool(a.raw, 'start_work', {
      issue_key: first.issue.key,
      agent_id: a.agent.id,
      request_id: randomUUID(),
    });
    expect(started.isError).toBe(false);
    const capped = await callTool(a.raw, 'start_work', {
      issue_key: second.issue.key,
      agent_id: a.agent.id,
      request_id: randomUUID(),
    });
    expect(capped.isError).toBe(true);
    expect(capped.errorCode).toBe('CAPACITY');
  });

  it('plain work_on_issue is read-only and never claims managed work', async () => {
    const project = await seedManagedProject();
    const { issue, order } = await approvedIssue(project);
    const a = await seedIdentity({ projectIds: [project.id], label: 'a' });

    const { body } = await rpc(
      'prompts/get',
      { name: 'work_on_issue', arguments: { issue_key: issue.key } },
      a.raw,
    );
    expect(body.error).toBeUndefined();
    expect(body.result).toBeDefined();
    expect(await runsForOrder(order.id)).toHaveLength(0);
    expect((await orderRow(order.id)).state).toBe('queued');
  });

  it('a superseded order handoff does not leak into the fresh revision prompt', async () => {
    const project = await seedManagedProject();
    const { issue, order, user } = await approvedIssue(project);
    const a = await seedIdentity({ projectIds: [project.id], label: 'a' });
    const started = await callTool(a.raw, 'start_work', {
      issue_key: issue.key,
      agent_id: a.agent.id,
      request_id: randomUUID(),
    });
    const runId = started.structured.work.runId as number;
    const asked = await callTool(a.raw, 'ask_question', {
      run_id: runId,
      request_id: randomUUID(),
      question_md: 'Superseded decision?',
      handoff_md: 'HANDOFF-OLD-SCOPE',
    });
    expect(asked.isError).toBe(false);
    await createIssuesService(testDb).answerQuestionById(issue.id, asked.structured.id, {
      answerMd: 'ANSWER-OLD-SCOPE',
    });
    await createWorkOrdersService(testDb).supersede(order.id, `user:${user.id}`, randomUUID());

    const fresh = await createWorkOrdersService(testDb).approve(
      issue.id,
      (await issueRow(issue.id)).scopeVersion,
      { ...RESEARCH_SNAPSHOT, objective: 'Fresh revision objective' },
      `user:${user.id}`,
      randomUUID(),
    );
    const restarted = await callTool(a.raw, 'start_work', {
      issue_key: issue.key,
      agent_id: a.agent.id,
      request_id: randomUUID(),
    });
    expect(restarted.isError).toBe(false);
    expect(restarted.structured.work.orderId).toBe(fresh.id);
    expect(restarted.structured.work.prompt).toContain('Fresh revision objective');
    expect(restarted.structured.work.prompt).not.toContain('HANDOFF-OLD-SCOPE');
    expect(restarted.structured.work.prompt).not.toContain('ANSWER-OLD-SCOPE');
    expect(restarted.structured.work.prompt).not.toContain('Superseded decision?');
  });
  it('wait_for_work is default-off: clean UNSUPPORTED_PROTOCOL and no feature advertised', async () => {
    const project = await seedManagedProject();
    const a = await seedIdentity({ projectIds: [project.id], label: 'a' });
    const caps = await callTool(a.raw, 'get_capabilities', {});
    expect(caps.structured.features).not.toContain('wait_for_work');
    const waited = await callTool(a.raw, 'wait_for_work', {
      agent_id: a.agent.id,
      timeout_ms: 0,
    });
    expect(waited.isError).toBe(true);
    expect(waited.errorCode).toBe('UNSUPPORTED_PROTOCOL');
    expect(waited.text).toContain('fall back to polling');
  });

  it('wait_for_work (enabled): snapshot, approval bump wakes with a per-project map and no ownership fields', async () => {
    app = createApp({ db: testDb, waitForWorkEnabled: true });
    const project = await seedManagedProject();
    const legacy = await seedManagedProject('LG', 'legacy');
    const a = await seedIdentity({ projectIds: [project.id, legacy.id], label: 'a' });
    const caps = await callTool(a.raw, 'get_capabilities', {});
    expect(caps.structured.features).toContain('wait_for_work');

    const snap = await callTool(a.raw, 'wait_for_work', { agent_id: a.agent.id, timeout_ms: 0 });
    expect(snap.isError).toBe(false);
    expect(Object.keys(snap.structured).sort()).toEqual(['changed', 'revision']);
    expect(snap.structured.changed).toBe(false);
    expect(snap.structured.revision).toEqual({ [String(project.id)]: 0 });

    const before = (snap.structured.revision as Record<string, number>)[String(project.id)]!;
    await approvedIssue(project, { title: 'Wake me' });
    const after = await callTool(a.raw, 'wait_for_work', {
      agent_id: a.agent.id,
      after_revision: snap.structured.revision,
      timeout_ms: 0,
    });
    expect(after.isError).toBe(false);
    expect(after.structured.changed).toBe(true);
    expect((after.structured.revision as Record<string, number>)[String(project.id)]).toBeGreaterThan(before);

    // Out-of-order/future revision: any mismatch is a hint to re-check
    // authoritatively, never a grant. The returned map is the current one.
    const future = await callTool(a.raw, 'wait_for_work', {
      agent_id: a.agent.id,
      after_revision: { [String(project.id)]: 9999 },
      timeout_ms: 0,
    });
    expect(future.structured.changed).toBe(true);
    expect(future.structured.revision).toEqual(after.structured.revision);

    // Duplicate hint: same after_revision again returns the same current
    // map (the runner re-enters acquisition; the server still decides).
    const dup = await callTool(a.raw, 'wait_for_work', {
      agent_id: a.agent.id,
      after_revision: snap.structured.revision,
      timeout_ms: 0,
    });
    expect(dup.structured.changed).toBe(true);
    expect(dup.structured.revision).toEqual(after.structured.revision);
    expect(dup.structured.work).toBeUndefined();

    // Unchanged wait blocks for its timeout and reports changed=false.
    const startedAt = Date.now();
    const calm = await callTool(a.raw, 'wait_for_work', {
      agent_id: a.agent.id,
      after_revision: after.structured.revision,
      timeout_ms: 300,
    });
    expect(calm.structured.changed).toBe(false);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(250);
  });

  it('wait_for_work (enabled): a live wait wakes on approval; a second pending wait for the agent is refused', async () => {
    app = createApp({ db: testDb, waitForWorkEnabled: true });
    const project = await seedManagedProject();
    const a = await seedIdentity({ projectIds: [project.id], label: 'a' });
    const snap = await callTool(a.raw, 'wait_for_work', { agent_id: a.agent.id, timeout_ms: 0 });
    const first = callTool(a.raw, 'wait_for_work', {
      agent_id: a.agent.id,
      after_revision: snap.structured.revision,
      timeout_ms: 5_000,
    });
    await new Promise((r) => setTimeout(r, 150));
    const second = await callTool(a.raw, 'wait_for_work', { agent_id: a.agent.id, timeout_ms: 0 });
    expect(second.isError).toBe(true);
    expect(second.text).toContain('already has a pending');
    await approvedIssue(project, { title: 'Concurrent wake' });
    const firstResult = await first;
    expect(firstResult.isError).toBe(false);
    expect(firstResult.structured.changed).toBe(true);
  });

  it('wait_for_work (enabled): a due retry wakes the wait even without a revision bump', async () => {
    app = createApp({ db: testDb, waitForWorkEnabled: true });
    const project = await seedManagedProject();
    const a = await seedIdentity({ projectIds: [project.id], label: 'a' });
    const { order } = await approvedIssue(project, { title: 'Retry due' });
    const started = await callTool(a.raw, 'claim_next_issue', {
      agent_id: a.agent.id,
      request_id: randomUUID(),
    });
    const runId = started.structured.work.runId as number;
    const released = await callTool(a.raw, 'release_work', {
      run_id: runId,
      request_id: randomUUID(),
      reason: 'crash',
      retryable: true,
    });
    expect(released.isError).toBe(false);
    // Seed the due instant directly: the retry-policy delay (60s) is a
    // backoff detail, not what the wait re-evaluation is about.
    await testDb.execute(
      `update work_orders set retry_at = now() + interval '700 milliseconds' where id = ${order.id}`,
    );
    const snap = await callTool(a.raw, 'wait_for_work', { agent_id: a.agent.id, timeout_ms: 0 });
    const waited = await callTool(a.raw, 'wait_for_work', {
      agent_id: a.agent.id,
      after_revision: snap.structured.revision,
      timeout_ms: 5_000,
    });
    expect(waited.isError).toBe(false);
    expect(waited.structured.changed).toBe(true);
    expect(waited.structured.revision).toEqual(snap.structured.revision);
  });

  it('wait_for_work (enabled): foreign agent is refused; timeout cap is 15s', async () => {
    app = createApp({ db: testDb, waitForWorkEnabled: true });
    const project = await seedManagedProject();
    const a = await seedIdentity({ projectIds: [project.id], label: 'a' });
    const b = await seedIdentity({ projectIds: [project.id], label: 'b' });
    const foreign = await callTool(a.raw, 'wait_for_work', { agent_id: b.agent.id, timeout_ms: 0 });
    expect(foreign.isError).toBe(true);
    expect(foreign.errorCode).toBe('NOT_OWNER');
    const { capWaitTimeoutMs } = await import('../../src/server/services/workQueue.js');
    expect(capWaitTimeoutMs(60_000)).toBe(15_000);
    expect(capWaitTimeoutMs(0)).toBe(0);
    expect(capWaitTimeoutMs(undefined)).toBe(15_000);
    expect(capWaitTimeoutMs(-5)).toBe(0);
    expect(capWaitTimeoutMs(123.9)).toBe(123);
  });

  it('wait_for_work (enabled): multi-project map never hides a quieter project bump behind a maximum', async () => {
    app = createApp({ db: testDb, waitForWorkEnabled: true });
    const p1 = await seedManagedProject('IS');
    const p2 = await seedManagedProject('TS');
    const a = await seedIdentity({ projectIds: [p1.id, p2.id], label: 'a' });
    const snap = await callTool(a.raw, 'wait_for_work', { agent_id: a.agent.id, timeout_ms: 0 });
    expect(Object.keys(snap.structured.revision as object).sort()).toEqual(
      [String(p1.id), String(p2.id)].sort(),
    );
    await approvedIssue(p2, { title: 'Quieter project' });
    const after = await callTool(a.raw, 'wait_for_work', {
      agent_id: a.agent.id,
      after_revision: snap.structured.revision,
      timeout_ms: 0,
    });
    expect(after.structured.changed).toBe(true);
    const rev = after.structured.revision as Record<string, number>;
    expect(rev[String(p1.id)]).toBe((snap.structured.revision as Record<string, number>)[String(p1.id)]);
    expect(rev[String(p2.id)]).toBeGreaterThan(
      (snap.structured.revision as Record<string, number>)[String(p2.id)]!,
    );
  });

});
