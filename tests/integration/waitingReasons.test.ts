import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import { agents, apiTokens, issueLinks, projects, users } from '../../src/server/db/schema.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { createAgentsService, MAX_RUNNER_PAUSE_MS } from '../../src/server/services/agents.js';
import { createReconcileDeliveryService } from '../../src/server/services/reconcileDelivery.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { createWorkOverviewService } from '../../src/server/services/workOverview.js';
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

async function seedProject() {
  const [project] = await testDb
    .insert(projects)
    .values({ name: 'Project IS', slug: 'is', keyPrefix: 'IS', executionMode: 'managed' })
    .returning();
  return project!;
}

async function seedToken(label: string) {
  const raw = `tb_waiting-${label}-token`;
  const [token] = await testDb
    .insert(apiTokens)
    .values({ name: `waiting-${label}`, tokenHash: hashToken(raw) })
    .returning();
  return { raw, token: token! };
}

async function seedAgent(label: string, projectId: number) {
  const { raw, token } = await seedToken(label);
  const agent = await createAgentsService(testDb).registerAgent({
    tokenId: token.id,
    displayName: `Agent ${label}`,
    kind: 'runner',
    capacity: 1,
    allowedProjectIds: [projectId],
    allowedRepositoryIds: [],
    capabilityLabels: [],
  });
  return { raw, agent };
}

async function queued(projectId: number, title = 'Queued task') {
  const issue = await insertUnqueuedIssue(testDb, { projectId, title, priority: 'none' });
  const [user] = await testDb
    .insert(users)
    .values({ email: `approver-${randomUUID()}@example.com`, passwordHash: 'hash' })
    .returning();
  await createWorkOrdersService(testDb).approve(
    issue.id,
    1,
    RESEARCH_SNAPSHOT,
    `user:${user!.id}`,
    randomUUID(),
  );
  return issue;
}

const waitingOf = async (issueId: number) =>
  (await createReconcileDeliveryService(testDb).getIssueWork(issueId)).waiting;

const readyWaiting = async () =>
  (await createWorkOverviewService(testDb).getOverview()).sections.ready.items.map(
    (item) => item.waiting,
  );

async function agentRow(id: number) {
  const [row] = await testDb.select().from(agents).where(eq(agents.id, id));
  return row!;
}

const inOneHour = () => new Date(Date.now() + 3_600_000).toISOString();
const claim = (raw: string, agentId: number) =>
  callTool(raw, 'claim_next_issue', { agent_id: agentId, request_id: randomUUID() });

describe.skipIf(!url)('why queued work has not started', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb });
  });

  it('says offline until the agent has been heard from', async () => {
    const project = await seedProject();
    const issue = await queued(project.id);
    expect(await waitingOf(issue.id)).toEqual({ kind: 'no_agent' });
    const a = await seedAgent('a', project.id);
    expect(await waitingOf(issue.id)).toEqual({ kind: 'offline' });
    await callTool(a.raw, 'get_capabilities', {});
    expect(await waitingOf(issue.id)).toBeNull();
    expect(await readyWaiting()).toEqual([null]);
  });

  it('records a pause for the calling token only, expires it, and clears it on claim', async () => {
    const project = await seedProject();
    const issue = await queued(project.id);
    const a = await seedAgent('a', project.id);
    const until = inOneHour();

    const reported = await callTool(a.raw, 'report_runner_pause', { reason: 'usage_cap', until });
    expect(reported.isError).toBe(false);
    expect(reported.structured).toEqual({ pausedUntil: until });
    const sentence = { kind: 'paused', cause: 'usage_cap', until };
    expect(await waitingOf(issue.id)).toEqual(sentence);
    expect(await readyWaiting()).toEqual([sentence]);

    await testDb
      .update(agents)
      .set({ pausedUntil: new Date(Date.now() - 1) })
      .where(eq(agents.id, a.agent.id));
    expect(await waitingOf(issue.id)).toBeNull();

    await callTool(a.raw, 'report_runner_pause', { reason: 'account_limit', until });
    expect((await claim(a.raw, a.agent.id)).isError).toBe(false);
    expect(await agentRow(a.agent.id)).toMatchObject({ pauseReason: null, pausedUntil: null });
  });

  it('does not let another token set an agent state, and bounds the input', async () => {
    const project = await seedProject();
    const a = await seedAgent('a', project.id);
    const b = await seedAgent('b', project.id);
    const stranger = await seedToken('stranger');
    const args = { reason: 'usage_cap', until: inOneHour() };

    const unregistered = await callTool(stranger.raw, 'report_runner_pause', {
      ...args,
      agent_id: a.agent.id,
    });
    expect(unregistered.errorCode).toBe('NOT_ELIGIBLE');
    await callTool(b.raw, 'report_runner_pause', { ...args, agent_id: a.agent.id });
    expect((await agentRow(a.agent.id)).pausedUntil).toBeNull();
    expect((await agentRow(b.agent.id)).pauseReason).toBe('usage_cap');

    for (const bad of [
      { ...args, until: new Date(Date.now() - 1000).toISOString() },
      { ...args, until: 'tomorrow' },
      { ...args, reason: 'You have hit your limit' },
    ]) {
      expect((await callTool(a.raw, 'report_runner_pause', bad)).isError).toBe(true);
    }
    expect((await agentRow(a.agent.id)).pausedUntil).toBeNull();

    await callTool(a.raw, 'report_runner_pause', { ...args, until: '2999-01-01T00:00:00.000Z' });
    expect((await agentRow(a.agent.id)).pausedUntil!.getTime()).toBeLessThanOrEqual(
      Date.now() + MAX_RUNNER_PAUSE_MS,
    );
  });

  it('says busy when the slots are full, and names unfinished prerequisites', async () => {
    const project = await seedProject();
    const first = await queued(project.id, 'First');
    const second = await queued(project.id, 'Second');
    const a = await seedAgent('a', project.id);
    expect((await claim(a.raw, a.agent.id)).isError).toBe(false);
    expect(await waitingOf(second.id)).toEqual({ kind: 'busy' });
    expect(await readyWaiting()).toEqual([{ kind: 'busy' }]);

    await testDb
      .insert(issueLinks)
      .values({ sourceId: first.id, targetId: second.id, kind: 'blocks' });
    const blocked = {
      kind: 'prerequisites',
      issues: [{ key: first.key, status: 'in_progress' }],
    };
    expect(await waitingOf(second.id)).toEqual(blocked);
    const overview = await createWorkOverviewService(testDb).getOverview();
    expect(
      overview.sections.needsAttention.items.find((item) => item.issueId === second.id)?.waiting,
    ).toEqual(blocked);
  });
});
