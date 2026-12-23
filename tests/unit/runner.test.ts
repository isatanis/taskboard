import { describe, it, expect } from 'vitest';
import { parseRepositoryMappings, parseRunnerConfig } from '../../runner/src/config.js';
import {
  buildWorkspaceAppendix,
  expandHome,
  withWorkspaceAppendix,
} from '../../runner/src/prompt.js';
import {
  HttpMcpClient,
  TaskboardHttpError,
  type CapabilitiesPayload,
} from '../../runner/src/taskboardClient.js';

const CAPABLE_TOOLS = ['claim_next_issue', 'get_capabilities', 'submit_work'];

function capablePayload(overrides: Partial<CapabilitiesPayload> = {}): CapabilitiesPayload {
  return {
    protocolVersion: 1,
    features: ['managed_v2'],
    tools: [...CAPABLE_TOOLS],
    ...overrides,
  };
}

describe('parseRunnerConfig', () => {
  const baseEnv = {
    RUNNER_API_TOKEN: 'tb_test-token',
    RUNNER_AGENT_COMMAND: 'fake-agent {prompt}',
    RUNNER_AGENT_ID: '1',
  };

  it('applies documented defaults', () => {
    const config = parseRunnerConfig({ ...baseEnv });
    expect(config.baseUrl).toBe('http://localhost:8787');
    expect(config.pollIntervalMs).toBe(30_000);
    expect(config.maxConcurrent).toBe(1);
    expect(config.runTimeoutMs).toBe(30 * 60_000);
  });

  it('parses overrides and strips trailing slashes from the base URL', () => {
    const config = parseRunnerConfig({
      ...baseEnv,
      RUNNER_BASE_URL: 'https://board.example.com:8443/',
      RUNNER_POLL_INTERVAL_MS: '5000',
      RUNNER_MAX_CONCURRENT: '2',
    });
    expect(config.baseUrl).toBe('https://board.example.com:8443');
    expect(config.pollIntervalMs).toBe(5_000);
    expect(config.maxConcurrent).toBe(2);
  });

  it('starts with removed variables still set and ignores them, whatever their value', () => {
    // Live runner.env files may still carry these.
    const removed = {
      RUNNER_WORKSPACE_ROOT: '/home/tester/Projects',
      RUNNER_MAX_RETRIES: '0',
      RUNNER_RETRY_BACKOFF_MS: 'soon',
      RUNNER_RETRY_MAX_BACKOFF_MS: '-1',
    };
    expect(parseRunnerConfig({ ...baseEnv, ...removed })).toEqual(parseRunnerConfig(baseEnv));
  });

  it('requires a token and an agent command, naming the variable', () => {
    expect(() => parseRunnerConfig({ RUNNER_AGENT_COMMAND: 'x' })).toThrow(/RUNNER_API_TOKEN/);
    expect(() => parseRunnerConfig({ RUNNER_API_TOKEN: 'tb_x' })).toThrow(
      /RUNNER_AGENT_COMMAND/,
    );
  });

  it('rejects a non-tb_ token without echoing its value', () => {
    let message = '';
    try {
      parseRunnerConfig({ ...baseEnv, RUNNER_API_TOKEN: 'super-secret-value' });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain('tb_');
    expect(message).not.toContain('super-secret-value');
  });

  it('rejects invalid numeric values', () => {
    expect(() =>
      parseRunnerConfig({ ...baseEnv, RUNNER_POLL_INTERVAL_MS: 'soon' }),
    ).toThrow(/RUNNER_POLL_INTERVAL_MS/);
    expect(() =>
      parseRunnerConfig({ ...baseEnv, RUNNER_MAX_CONCURRENT: '0' }),
    ).toThrow(/RUNNER_MAX_CONCURRENT/);
  });

  it('treats empty strings as unset', () => {
    const config = parseRunnerConfig({ ...baseEnv, RUNNER_BASE_URL: '  ' });
    expect(config.baseUrl).toBe('http://localhost:8787');
  });

  it('parses the managed repository allowlist and workspace root', () => {
    const config = parseRunnerConfig({
      ...baseEnv,
      RUNNER_MANAGED_WORKSPACE_ROOT: '/srv/taskboard-runs',
      RUNNER_REPOSITORIES: JSON.stringify([
        { id: 7, path: '~/Projects/app', expectedRemote: 'https://github.com/octo/app.git' },
        { id: 8, path: '/srv/lib', expectedRemote: '/srv/remotes/lib.git' },
      ]),
    });
    expect(config.managedWorkspaceRoot).toBe('/srv/taskboard-runs');
    expect(config.repositories).toEqual([
      { id: 7, path: '~/Projects/app', expectedRemote: 'https://github.com/octo/app.git' },
      { id: 8, path: '/srv/lib', expectedRemote: '/srv/remotes/lib.git' },
    ]);
    // `path` is optional: such a repository is cloned from its remote.
    const cloned = parseRepositoryMappings(
      JSON.stringify([{ id: 9, expectedRemote: 'https://github.com/octo/other.git' }]),
    );
    expect(cloned).toEqual([{ id: 9, expectedRemote: 'https://github.com/octo/other.git' }]);
    // Legacy-only setups may omit both entirely.
    const legacy = parseRunnerConfig({ ...baseEnv });
    expect(legacy.repositories).toEqual([]);
    expect(legacy.managedWorkspaceRoot).toBeUndefined();
  });

  it('rejects malformed RUNNER_REPOSITORIES without echoing entry values', () => {
    expect(() => parseRepositoryMappings('not json')).toThrow(/RUNNER_REPOSITORIES/);
    expect(() => parseRepositoryMappings('{"id":7}')).toThrow(/RUNNER_REPOSITORIES/);
    expect(() =>
      parseRepositoryMappings(JSON.stringify([{ id: 0, path: '/x', expectedRemote: 'r' }])),
    ).toThrow(/RUNNER_REPOSITORIES/);
    expect(() =>
      parseRepositoryMappings(JSON.stringify([{ id: 7, path: ' ', expectedRemote: 'r' }])),
    ).toThrow(/RUNNER_REPOSITORIES/);
    expect(() =>
      parseRepositoryMappings(JSON.stringify([{ id: 7, path: 5, expectedRemote: 'r' }])),
    ).toThrow(/RUNNER_REPOSITORIES/);
    expect(() =>
      parseRepositoryMappings(
        JSON.stringify([
          { id: 7, path: '/x', expectedRemote: 'r1' },
          { id: 7, path: '/y', expectedRemote: 'r2' },
        ]),
      ),
    ).toThrow(/duplicate.*7/);
    expect(() =>
      parseRepositoryMappings(
        JSON.stringify([
          { id: 7, path: '/x', expectedRemote: 'r1' },
          { id: 8, path: '/x', expectedRemote: 'r2' },
        ]),
      ),
    ).toThrow(/repeats/);
  });
});

describe('workspace prompt appendix', () => {
  const entries = [
    {
      repositoryId: 8,
      slug: 'lib',
      path: '/runs/run-1/8-lib',
      branch: 'IS-12-r1-8',
      revision: 'b'.repeat(40),
    },
    {
      repositoryId: 7,
      slug: 'app',
      path: '/runs/run-1/7-app',
      branch: 'IS-12-r1-7',
      revision: 'a'.repeat(40),
    },
  ];

  it('renders deterministically in repository-id order regardless of input order', () => {
    const forward = buildWorkspaceAppendix(entries);
    const reversed = buildWorkspaceAppendix([...entries].reverse());
    expect(forward).toBe(reversed);
    expect(forward.indexOf('repository 7')).toBeLessThan(forward.indexOf('repository 8'));
    expect(forward).toContain('/runs/run-1/7-app');
    expect(forward).toContain(`revision ${'a'.repeat(40)}`);
  });

  it('leaves the server prompt byte-identical as the prefix', () => {
    const serverPrompt = 'SERVER PROMPT\nwith server lines';
    const combined = withWorkspaceAppendix(serverPrompt, entries);
    expect(combined.startsWith(`${serverPrompt}\n\n## Local workspaces`)).toBe(true);
  });

  it('renders an explicit no-repositories appendix for repo-less work', () => {
    expect(buildWorkspaceAppendix([])).toContain('no repositories');
    expect(buildWorkspaceAppendix(entries)).not.toContain('tb-with-db');
    expect(buildWorkspaceAppendix(entries, { sandboxTools: true })).toContain('tb-with-db <command>');
    expect(withWorkspaceAppendix('PROMPT', [])).toContain('no repositories');
  });
});

// ---------------------------------------------------------------------------
// HttpMcpClient over a fake transport
// ---------------------------------------------------------------------------

describe('HttpMcpClient', () => {
  const token = 'tb_client-test-token';

  function fakeFetch(
    respond: (body: Record<string, unknown>) => Response,
  ): { fetchFn: typeof fetch; requests: Array<{ url: string; body: Record<string, any>; headers: Record<string, string> }> } {
    const requests: Array<{ url: string; body: Record<string, any>; headers: Record<string, string> }> = [];
    const fetchFn = (async (input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, any>;
      requests.push({ url: String(input), body, headers: (init?.headers ?? {}) as Record<string, string> });
      return respond(body);
    }) as typeof fetch;
    return { fetchFn, requests };
  }

  function toolResultResponse(structured: object, id: unknown): Response {
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(structured) }],
          structuredContent: structured,
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }

  it('sends bearer-authenticated requests to /mcp', async () => {
    const { fetchFn, requests } = fakeFetch((body) => toolResultResponse(capablePayload(), body.id));
    const client = new HttpMcpClient({ baseUrl: 'http://board.test:8787/', token, fetchFn });

    await client.getCapabilities();
    expect(requests[0]!.url).toBe('http://board.test:8787/mcp');
    expect(requests[0]!.headers.authorization).toBe(`Bearer ${token}`);
  });

  it('parses SSE-framed JSON-RPC responses', async () => {
    const payload = capablePayload();
    const { fetchFn } = fakeFetch((body) => {
      const frame = JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { structuredContent: payload },
      });
      return new Response(`event: message\ndata: ${frame}\n\n`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    const client = new HttpMcpClient({ baseUrl: 'http://board.test', token, fetchFn });
    await expect(client.getCapabilities()).resolves.toEqual(payload);
  });

  it('listTools sends tools/list and returns the advertised tool names', async () => {
    // A real `tools/list` result carries `tools` directly under `result`
    // (no structuredContent wrapper like tools/call).
    const { fetchFn, requests } = fakeFetch((body) =>
      new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { tools: CAPABLE_TOOLS.map((name) => ({ name })) },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const client = new HttpMcpClient({ baseUrl: 'http://board.test', token, fetchFn });
    await expect(client.listTools()).resolves.toEqual(CAPABLE_TOOLS);
    expect(requests[0]!.body.method).toBe('tools/list');
  });

  it('getCapabilities calls get_capabilities and returns the validated payload', async () => {
    const payload = capablePayload();
    const { fetchFn, requests } = fakeFetch((body) => toolResultResponse(payload, body.id));
    const client = new HttpMcpClient({ baseUrl: 'http://board.test', token, fetchFn });
    await expect(client.getCapabilities()).resolves.toEqual(payload);
    expect(requests[0]!.body.method).toBe('tools/call');
    expect(requests[0]!.body.params).toEqual({ name: 'get_capabilities', arguments: {} });
  });

  it('getCapabilities rejects a malformed payload missing features/tools', async () => {
    const { fetchFn } = fakeFetch((body) =>
      toolResultResponse({ protocolVersion: 1 }, body.id),
    );
    const client = new HttpMcpClient({ baseUrl: 'http://board.test', token, fetchFn });
    await expect(client.getCapabilities()).rejects.toThrow(/capabilit/i);
  });

  it('getCapabilities rejects a mismatched protocolVersion', async () => {
    const { fetchFn } = fakeFetch((body) =>
      toolResultResponse(capablePayload({ protocolVersion: 2 }), body.id),
    );
    const client = new HttpMcpClient({ baseUrl: 'http://board.test', token, fetchFn });
    await expect(client.getCapabilities()).rejects.toThrow(/capabilit/i);
  });

  it('maps 401 without leaking the token into the error', async () => {
    const { fetchFn } = fakeFetch(() => new Response('{}', { status: 401 }));
    const client = new HttpMcpClient({ baseUrl: 'http://board.test', token, fetchFn });
    const err = await client.getCapabilities().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TaskboardHttpError);
    expect((err as Error).message).not.toContain(token);
    expect((err as Error).message).toContain('RUNNER_API_TOKEN');
  });
});

describe('expandHome', () => {
  it('only expands a leading ~', () => {
    expect(expandHome('~', '/home/tester')).toBe('/home/tester');
    expect(expandHome('~/x', '/home/tester')).toBe('/home/tester/x');
    expect(expandHome('/abs/~x', '/home/tester')).toBe('/abs/~x');
  });
});
