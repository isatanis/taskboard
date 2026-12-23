import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import { apiTokens } from '../../src/server/db/schema.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { createProjectsService } from '../../src/server/services/projects.js';

const RAW_TOKEN = 'tb_mcp-transport-test-token';
const TOKEN_HASH = hashToken(RAW_TOKEN);

type App = ReturnType<typeof createApp>;
let app: App;

interface JsonRpcResponse {
  jsonrpc: string;
  id?: number | string;
  result?: Record<string, any>;
  error?: { code: number; message: string; data?: unknown };
}

/** Parses a JSON-RPC HTTP response that may be plain JSON or an SSE stream. */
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
  params: Record<string, unknown> = {},
  opts: { token?: string | null } = {},
): Promise<{ res: Response; body: JsonRpcResponse }> {
  const id = nextId++;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (opts.token !== null) headers.authorization = `Bearer ${opts.token ?? RAW_TOKEN}`;
  const res = await app.request('/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  return { res, body: await parseJsonRpc(res, id) };
}

async function seedToken(): Promise<void> {
  await testDb.insert(apiTokens).values({ name: 'mcp test token', tokenHash: TOKEN_HASH });
}

async function seedProject() {
  return createProjectsService(testDb).createProject({
    name: 'Infra',
    slug: 'infra',
    keyPrefix: 'IS',
  });
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('MCP Streamable HTTP transport', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb });
    await seedToken();
  });

  it('no Authorization header returns 401', async () => {
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '0.1.0' },
        },
      }),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
  });

  it('bad bearer token returns 401', async () => {
    const { res } = await rpc('tools/list', {}, { token: 'tb_wrong-token' });
    expect(res.status).toBe(401);
  });

  it('initialize returns 200 with server name taskboard and no session id (stateless)', async () => {
    const { res, body } = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '0.1.0' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('mcp-session-id')).toBeNull();
    expect(body.error).toBeUndefined();
    expect(body.result?.serverInfo).toMatchObject({ name: 'taskboard' });
    expect(typeof body.result?.protocolVersion).toBe('string');
  });

  it('tools/list contains list_projects', async () => {
    const { res, body } = await rpc('tools/list');
    expect(res.status).toBe(200);
    expect(body.error).toBeUndefined();
    const tools = (body.result?.tools ?? []) as Array<{ name: string }>;
    expect(tools.map((t) => t.name)).toContain('list_projects');
    // Task 3.2 replaced the probe-only registration with the full toolset;
    // 3A added the six managed operations, 4A added submit_work, and 7D
    // added wait_for_work, and TB-56 added read_attachment. The exact 32
    // names are pinned in tests/integration/mcp.test.ts.
    expect(tools).toHaveLength(32);
    expect(tools.map((t) => t.name)).toContain('get_capabilities');
  });

  it('tools/call list_projects returns the seeded projects as structured content', async () => {
    const project = await seedProject();

    const { res, body } = await rpc('tools/call', { name: 'list_projects', arguments: {} });
    expect(res.status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.result?.isError).not.toBe(true);

    // structuredContent must be a JSON object on the wire (MCP 2025 era);
    // the projects payload itself is an array under `projects`.
    const structured = body.result?.structuredContent as { projects?: unknown } | undefined;
    expect(Array.isArray(structured?.projects)).toBe(true);
    const projects = structured!.projects as Array<Record<string, unknown>>;
    expect(projects).toMatchObject([
      { id: project.id, name: 'Infra', slug: 'infra', keyPrefix: 'IS' },
    ]);

    // The text content mirrors the structured payload as JSON.
    const content = body.result?.content as Array<{ type: string; text?: string }> | undefined;
    expect(content?.[0]?.type).toBe('text');
    const textPayload = JSON.parse(content![0].text!) as { projects: unknown[] };
    expect(Array.isArray(textPayload.projects)).toBe(true);
    expect(textPayload.projects).toMatchObject([{ slug: 'infra' }]);

    // The bearer token/hash never leaks into the MCP response.
    const raw = JSON.stringify(body);
    expect(raw).not.toContain(RAW_TOKEN);
    expect(raw).not.toContain(TOKEN_HASH);
  });

  it('is stateless: tools/list and tools/call succeed on independent requests with no session', async () => {
    await seedProject();
    // Each rpc() call is a fresh HTTP request with a fresh JSON-RPC id and
    // no initialize handshake or Mcp-Session-Id carried over.
    const list = await rpc('tools/list');
    expect(list.res.status).toBe(200);
    expect(list.res.headers.get('mcp-session-id')).toBeNull();

    const call = await rpc('tools/call', { name: 'list_projects', arguments: {} });
    expect(call.res.status).toBe(200);
    expect(call.body.result?.isError).not.toBe(true);
  });
});
