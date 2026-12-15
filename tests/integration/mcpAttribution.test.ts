import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import { activities, apiTokens, sessions, users } from '../../src/server/db/schema.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { createProjectsService } from '../../src/server/services/projects.js';
import { createRepositoriesService } from '../../src/server/services/repositories.js';
import { createIssuesService } from '../../src/server/services/issues.js';

const RAW_TOKEN_A = 'tb_attribution-test-token-a';
const RAW_TOKEN_B = 'tb_attribution-test-token-b';
const TOKEN_HASH_A = hashToken(RAW_TOKEN_A);
const TOKEN_HASH_B = hashToken(RAW_TOKEN_B);
const SESSION_RAW = 'attribution-test-session-token';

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
  token: string,
): Promise<{ res: Response; body: JsonRpcResponse }> {
  const id = nextId++;
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  return { res, body: await parseJsonRpc(res, id) };
}

interface ToolCallOutcome {
  res: Response;
  body: JsonRpcResponse;
  isError: boolean;
  structured: Record<string, any>;
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  token: string,
): Promise<ToolCallOutcome> {
  const { res, body } = await rpc('tools/call', { name, arguments: args }, token);
  const result = body.result ?? {};
  return {
    res,
    body,
    isError: result.isError === true,
    structured: (result.structuredContent ?? {}) as Record<string, any>,
  };
}

/** Every wire body we collect is scanned for token plaintexts and hashes. */
const observedRawBodies: string[] = [];

function expectNoSecrets(haystack: string): void {
  observedRawBodies.push(haystack);
  for (const secret of [RAW_TOKEN_A, RAW_TOKEN_B, TOKEN_HASH_A, TOKEN_HASH_B]) {
    expect(haystack).not.toContain(secret);
  }
}

async function observedCallTool(
  name: string,
  args: Record<string, unknown>,
  token: string,
): Promise<ToolCallOutcome> {
  const outcome = await callTool(name, args, token);
  expectNoSecrets(JSON.stringify(outcome.body));
  expect(outcome.isError).toBe(false);
  return outcome;
}

function activityPayload(
  structured: Record<string, any>,
  kind: string,
): Record<string, any> {
  const timeline = structured.timeline as Array<Record<string, any>>;
  const item = timeline.find((t) => t.kind === 'activity' && t.activity.kind === kind);
  expect(item, `timeline should contain a ${kind} activity`).toBeDefined();
  return item!.activity.payload as Record<string, any>;
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('MCP token attribution (TB-9)', () => {
  let tokenAId: number;
  let tokenBId: number;

  beforeAll(setupTestDb);
  afterAll(closeTestDb);

  beforeEach(async () => {
    await truncateAll(testDb);
    observedRawBodies.length = 0;
    app = createApp({ db: testDb });

    const [a] = await testDb
      .insert(apiTokens)
      .values({ name: 'agent-a', tokenHash: TOKEN_HASH_A })
      .returning({ id: apiTokens.id });
    const [b] = await testDb
      .insert(apiTokens)
      .values({ name: 'agent-b', tokenHash: TOKEN_HASH_B })
      .returning({ id: apiTokens.id });
    tokenAId = a.id;
    tokenBId = b.id;
    expect(tokenAId).not.toBe(tokenBId);
  });

  it('claim/complete/create activities carry the calling token; two tokens are distinguishable', async () => {
    const project = await createProjectsService(testDb).createProject({
      name: 'Infra',
      slug: 'infra',
      keyPrefix: 'IS',
    });
    expect(project.keyPrefix).toBe('IS');
    const ghRepo = await createRepositoriesService(testDb).createRepository({
      name: 'App GH',
      slug: 'app-gh',
      githubFullName: 'octo/app',
    });

    // create_issue attributes the `created` activity to the calling token.
    const createdA = await observedCallTool(
      'create_issue',
      { project_key: 'IS', title: 'Issue A' },
      RAW_TOKEN_A,
    );
    expect(createdA.structured).toMatchObject({ key: 'IS-1' });
    expect(activityPayload(createdA.structured, 'created')).toMatchObject({
      agentTokenId: tokenAId,
      agentTokenName: 'agent-a',
    });

    const createdB = await observedCallTool(
      'create_issue',
      { project_key: 'IS', title: 'Issue B' },
      RAW_TOKEN_B,
    );
    expect(createdB.structured).toMatchObject({ key: 'IS-2' });
    expect(activityPayload(createdB.structured, 'created')).toMatchObject({
      agentTokenId: tokenBId,
      agentTokenName: 'agent-b',
    });

    // claim_issue attributes the `status_changed` activity; a different
    // token claiming a different issue is distinguishable from the first.
    const claimedA = await observedCallTool(
      'claim_issue',
      { issue_key: 'IS-1' },
      RAW_TOKEN_A,
    );
    expect(claimedA.structured).toMatchObject({ status: 'in_progress', assigneeKind: 'agent' });
    expect(activityPayload(claimedA.structured, 'status_changed')).toMatchObject({
      from: 'backlog',
      to: 'in_progress',
      agentTokenId: tokenAId,
      agentTokenName: 'agent-a',
    });

    const claimedB = await observedCallTool(
      'claim_issue',
      { issue_key: 'IS-2' },
      RAW_TOKEN_B,
    );
    expect(activityPayload(claimedB.structured, 'status_changed')).toMatchObject({
      agentTokenId: tokenBId,
      agentTokenName: 'agent-b',
    });

    // update_issue status transitions carry the calling token too.
    const blocked = await observedCallTool(
      'update_issue',
      { issue_key: 'IS-1', status: 'blocked' },
      RAW_TOKEN_A,
    );
    const statusChanges = (blocked.structured.timeline as Array<Record<string, any>>)
      .filter((t) => t.kind === 'activity' && t.activity.kind === 'status_changed')
      .map((t) => t.activity.payload as Record<string, any>);
    expect(statusChanges).toContainEqual(
      expect.objectContaining({
        from: 'in_progress',
        to: 'blocked',
        agentTokenId: tokenAId,
        agentTokenName: 'agent-a',
      }),
    );

    // v1 comment contract: `authorKind=agent` only — the comments table has
    // no metadata column for the token name (see issues service comment).
    const comment = await observedCallTool(
      'add_comment',
      { issue_key: 'IS-1', body_md: 'Working on it' },
      RAW_TOKEN_A,
    );
    expect(comment.structured).toMatchObject({ authorKind: 'agent', bodyMd: 'Working on it' });

    // complete_issue: linked-PR activity carries the completing token; the
    // summary lands as an agent comment.
    const completed = await observedCallTool(
      'complete_issue',
      {
        issue_key: 'IS-2',
        summary: 'Done via B',
        pull_request_urls: ['https://github.com/octo/app/pull/7'],
      },
      RAW_TOKEN_B,
    );
    expect(activityPayload(completed.structured, 'pr_linked')).toMatchObject({
      url: 'https://github.com/octo/app/pull/7',
      agentTokenId: tokenBId,
      agentTokenName: 'agent-b',
    });
    const timeline = completed.structured.timeline as Array<Record<string, any>>;
    const summary = timeline
      .filter((t) => t.kind === 'comment')
      .map((t) => t.comment as { bodyMd: string; authorKind: string })
      .find((c) => c.bodyMd === 'Done via B');
    expect(summary?.authorKind).toBe('agent');
    expect(completed.structured.pullRequests).toContainEqual(
      expect.objectContaining({ number: 7, repositoryId: ghRepo.id }),
    );

    // Persisted payloads themselves carry ids/names only — never secrets.
    const rows = await testDb.select().from(activities);
    expectNoSecrets(JSON.stringify(rows.map((r) => r.payload)));
    const attributed = rows
      .map((r) => r.payload as Record<string, unknown>)
      .filter((p) => 'agentTokenId' in p);
    expect(attributed.length).toBeGreaterThanOrEqual(5);
    for (const payload of attributed) {
      expect(payload.agentTokenName).toBeTypeOf('string');
      expect([tokenAId, tokenBId]).toContain(payload.agentTokenId);
    }

    // REST sees the same timeline shape (service-layer payloads), and its
    // response is likewise secret-free.
    const [user] = await testDb
      .insert(users)
      .values({ email: 'owner@example.com', passwordHash: 'not-a-real-hash' })
      .returning({ id: users.id });
    await testDb.insert(sessions).values({
      userId: user.id,
      tokenHash: hashToken(SESSION_RAW),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    const rest = await app.request('/api/v1/issues/key/IS-1', {
      headers: { cookie: `tb_session=${SESSION_RAW}` },
    });
    expect(rest.status).toBe(200);
    const restText = await rest.text();
    expectNoSecrets(restText);
    const restBody = JSON.parse(restText) as Record<string, any>;
    expect(activityPayload(restBody, 'created')).toMatchObject({
      agentTokenId: tokenAId,
      agentTokenName: 'agent-a',
    });
  });

  it('service calls without an actor keep the pre-TB-9 payloads (REST/webhook shape unchanged)', async () => {
    const project = await createProjectsService(testDb).createProject({
      name: 'Infra',
      slug: 'infra',
      keyPrefix: 'IS',
    });
    const detail = await createIssuesService(testDb).createIssue({
      projectId: project.id,
      title: 'REST-created',
    });
    const created = detail.timeline.find(
      (t) => t.kind === 'activity' && t.activity.kind === 'created',
    );
    expect(created?.kind).toBe('activity');
    if (created?.kind === 'activity') {
      expect(created.activity.payload).toEqual({});
    }
  });

  it('lifecycle: MCP manual in_progress carries token attribution but stamps no lease; reassignment away clears a real claim', async () => {
    await createProjectsService(testDb).createProject({
      name: 'Infra',
      slug: 'infra',
      keyPrefix: 'IS',
    });
    const created = await observedCallTool(
      'create_issue',
      { project_key: 'IS', title: 'Manual move' },
      RAW_TOKEN_A,
    );

    // A manual move to in_progress over MCP (not claim_issue) must not be
    // read as an agent lease, but the status change is still attributed.
    const manual = await observedCallTool(
      'update_issue',
      { issue_key: 'IS-1', status: 'in_progress' },
      RAW_TOKEN_A,
    );
    expect(manual.structured).toMatchObject({
      status: 'in_progress',
      claimedAt: null,
      heartbeatAt: null,
    });
    expect(activityPayload(manual.structured, 'status_changed')).toMatchObject({
      from: 'backlog',
      to: 'in_progress',
      agentTokenId: tokenAId,
      agentTokenName: 'agent-a',
    });

    // Reset, take a real claim, then reassign away over MCP: lease clears.
    await observedCallTool('update_issue', { issue_key: 'IS-1', status: 'todo' }, RAW_TOKEN_A);
    const claimed = await observedCallTool('claim_issue', { issue_key: 'IS-1' }, RAW_TOKEN_B);
    expect(claimed.structured.claimedAt).not.toBeNull();
    expect(claimed.structured.heartbeatAt).not.toBeNull();
    const reassigned = await observedCallTool(
      'update_issue',
      { issue_key: 'IS-1', assignee_kind: 'user' },
      RAW_TOKEN_B,
    );
    expect(reassigned.structured).toMatchObject({
      status: 'in_progress',
      assigneeKind: 'user',
      claimedAt: null,
      heartbeatAt: null,
    });
    expect(created.structured.key).toBe('IS-1');
  });
});
