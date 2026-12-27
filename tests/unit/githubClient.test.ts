import { createHmac, generateKeyPairSync } from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import {
  createGitHubAppClient,
  verifyGithubSignature,
} from '../../src/server/github/client.js';
import { parseEnv } from '../../src/server/env.js';
import { ApiError } from '../../src/server/lib/errors.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privateKeyPem = privateKey.export({
  type: 'pkcs8',
  format: 'pem',
}) as string;

interface RecordedCall {
  url: string;
  method: string;
  authorization: string | null;
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...extraHeaders },
  });
}

function pathOf(url: string): string {
  return url.split('?')[0] ?? url;
}

function makeMockFetch() {
  const calls: RecordedCall[] = [];
  let tokenCalls = 0;

  const fetchFn = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const authorization = new Headers(init?.headers).get('authorization');
    calls.push({ url, method, authorization });

    if (method === 'POST' && url.endsWith('/app/installations/42/access_tokens')) {
      tokenCalls += 1;
      return jsonResponse({
        token: 'installation-token-42',
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    if (pathOf(url).endsWith('/installation/repositories')) {
      return jsonResponse({
        total_count: 2,
        repositories: [
          {
            id: 101,
            full_name: 'octo/hello',
            html_url: 'https://github.com/octo/hello',
            default_branch: 'main',
            description: 'Hello repo',
          },
          {
            id: 102,
            full_name: 'octo/world',
            html_url: 'https://github.com/octo/world',
            default_branch: 'develop',
            description: null,
          },
        ],
      });
    }
    if (pathOf(url).endsWith('/app/installations')) {
      return jsonResponse([
        {
          id: 42,
          account: { login: 'acme', type: 'Organization' },
          target_type: 'Organization',
        },
        // No `login`/`type` on the account: `slug`/`target_type` are the fallbacks.
        { id: 7, account: { slug: 'isa' }, target_type: 'User' },
      ]);
    }
    if (url.endsWith('/repos/octo/hello/installation')) {
      return jsonResponse({ id: 42 });
    }
    if (url.endsWith('/repos/octo/hello/pulls/5')) {
      return jsonResponse({
        title: 'Fix the thing',
        state: 'open',
        merged_at: null,
        html_url: 'https://github.com/octo/hello/pull/5',
        head: { ref: 'feature/fix', sha: 'a'.repeat(40) },
        mergeable_state: 'clean',
        user: { login: 'dev' },
      });
    }
    return jsonResponse({ message: 'Not Found' }, 404);
  });

  return { fetchFn, calls, tokenCallCount: () => tokenCalls };
}

const config = { appId: '123', privateKeyPem };

describe('GitHubAppClient.listInstallationRepositories', () => {
  it('maps API items and sends the installation token as Bearer', async () => {
    const { fetchFn, calls } = makeMockFetch();
    const client = createGitHubAppClient(config, fetchFn);

    const repos = await client.listInstallationRepositories(42);

    expect(repos).toEqual([
      {
        githubRepoId: 101,
        fullName: 'octo/hello',
        htmlUrl: 'https://github.com/octo/hello',
        defaultBranch: 'main',
        description: 'Hello repo',
      },
      {
        githubRepoId: 102,
        fullName: 'octo/world',
        htmlUrl: 'https://github.com/octo/world',
        defaultBranch: 'develop',
        description: null,
      },
    ]);
    const repoCall = calls.find((c) => pathOf(c.url).endsWith('/installation/repositories'));
    expect(repoCall?.authorization).toBe('Bearer installation-token-42');
  });

  it('calls the token endpoint once across two list calls (cache)', async () => {
    const { fetchFn, tokenCallCount } = makeMockFetch();
    const client = createGitHubAppClient(config, fetchFn);

    await client.listInstallationRepositories(42);
    await client.listInstallationRepositories(42);

    expect(tokenCallCount()).toBe(1);
  });

  it('accepts a private key with escaped \\n newlines', async () => {
    const { fetchFn, tokenCallCount } = makeMockFetch();
    const escaped = { appId: '123', privateKeyPem: privateKeyPem.replace(/\n/g, '\\n') };
    const client = createGitHubAppClient(escaped, fetchFn);

    await expect(client.listInstallationRepositories(42)).resolves.toHaveLength(2);
    expect(tokenCallCount()).toBe(1);
  });

  it('merges repositories across 2 pages in order (total_count)', async () => {
    const calls: RecordedCall[] = [];
    const fetchFn = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const authorization = new Headers(init?.headers).get('authorization');
      calls.push({ url, method, authorization });
      if (method === 'POST' && url.endsWith('/app/installations/42/access_tokens')) {
        return jsonResponse({
          token: 'installation-token-42',
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      }
      if (pathOf(url).endsWith('/installation/repositories')) {
        const page = new URL(url).searchParams.get('page') ?? '1';
        if (page === '2') {
          return jsonResponse({
            total_count: 3,
            repositories: [
              {
                id: 103,
                full_name: 'octo/third',
                html_url: 'https://github.com/octo/third',
                default_branch: 'main',
                description: 'Third repo',
              },
            ],
          });
        }
        return jsonResponse({
          total_count: 3,
          repositories: [
            {
              id: 101,
              full_name: 'octo/hello',
              html_url: 'https://github.com/octo/hello',
              default_branch: 'main',
              description: 'Hello repo',
            },
            {
              id: 102,
              full_name: 'octo/world',
              html_url: 'https://github.com/octo/world',
              default_branch: 'develop',
              description: null,
            },
          ],
        });
      }
      return jsonResponse({ message: 'Not Found' }, 404);
    });
    const client = createGitHubAppClient(config, fetchFn);

    const repos = await client.listInstallationRepositories(42);

    expect(repos.map((r) => r.githubRepoId)).toEqual([101, 102, 103]);
    expect(repos[2]).toEqual({
      githubRepoId: 103,
      fullName: 'octo/third',
      htmlUrl: 'https://github.com/octo/third',
      defaultBranch: 'main',
      description: 'Third repo',
    });
    const repoCalls = calls.filter((c) =>
      pathOf(c.url).endsWith('/installation/repositories'),
    );
    expect(repoCalls).toHaveLength(2);
    expect(repoCalls[0]?.url).toContain('per_page=100');
    expect(repoCalls[0]?.url).toContain('page=1');
    expect(repoCalls[1]?.url).toContain('page=2');
    expect(repoCalls.every((c) => c.authorization === 'Bearer installation-token-42')).toBe(
      true,
    );
  });
});

describe('GitHubAppClient unconfigured', () => {
  it('null config: connectionStatus is unconfigured and list throws 503', async () => {
    const { fetchFn } = makeMockFetch();
    const client = createGitHubAppClient(null, fetchFn);

    await expect(client.connectionStatus()).resolves.toEqual({
      configured: false,
      installations: [],
    });
    await expect(client.listInstallationRepositories(42)).rejects.toMatchObject({
      status: 503,
      message: 'GitHub App not configured',
    });
    await expect(client.listInstallationRepositories(42)).rejects.toBeInstanceOf(ApiError);
    await expect(client.getPullRequest('octo/hello', 5)).rejects.toMatchObject({ status: 503 });
    await expect(client.listPullRequestFiles('octo/hello', 5)).rejects.toMatchObject({ status: 503 });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('empty-string config values are treated as unconfigured', async () => {
    const { fetchFn } = makeMockFetch();
    for (const cfg of [
      { appId: '', privateKeyPem },
      { appId: '123', privateKeyPem: '' },
      { appId: '  ', privateKeyPem: '   ' },
    ]) {
      const client = createGitHubAppClient(cfg, fetchFn);
      await expect(client.connectionStatus()).resolves.toEqual({
        configured: false,
        installations: [],
      });
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('GitHubAppClient.connectionStatus', () => {
  it('lists installations with their account via the app-level call', async () => {
    const { fetchFn, calls } = makeMockFetch();
    const client = createGitHubAppClient(config, fetchFn);

    await expect(client.connectionStatus()).resolves.toEqual({
      configured: true,
      installations: [
        { id: 42, accountLogin: 'acme', accountType: 'Organization' },
        { id: 7, accountLogin: 'isa', accountType: 'User' },
      ],
    });
    const appCall = calls.find((c) => pathOf(c.url).endsWith('/app/installations'));
    // App JWT is a three-part JWT sent as Bearer.
    expect(appCall?.authorization).toMatch(/^Bearer eyJ[^.]+\.[^.]+\./);
  });

  it('merges installations across 2 pages in order (Link header)', async () => {
    const calls: RecordedCall[] = [];
    const nextUrl =
      'https://api.github.com/app/installations?per_page=100&page=2';
    const fetchFn = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const authorization = new Headers(init?.headers).get('authorization');
      calls.push({ url, method, authorization });
      if (pathOf(url).endsWith('/app/installations')) {
        if (url === nextUrl || new URL(url).searchParams.get('page') === '2') {
          return jsonResponse([{ id: 99 }]);
        }
        return jsonResponse([{ id: 42 }, { id: 7 }], 200, {
          link: `<${nextUrl}>; rel="next", <${nextUrl}>; rel="last"`,
        });
      }
      return jsonResponse({ message: 'Not Found' }, 404);
    });
    const client = createGitHubAppClient(config, fetchFn);

    await expect(client.connectionStatus()).resolves.toEqual({
      configured: true,
      installations: [
        // No account reported: login/type stay null so the UI falls back to the id.
        { id: 42, accountLogin: null, accountType: null },
        { id: 7, accountLogin: null, accountType: null },
        { id: 99, accountLogin: null, accountType: null },
      ],
    });
    const appCalls = calls.filter((c) => pathOf(c.url).endsWith('/app/installations'));
    expect(appCalls).toHaveLength(2);
    expect(appCalls[1]?.url).toBe(nextUrl);
  });

  it('merges installations across a full first page (per_page=100, no Link)', async () => {
    const calls: RecordedCall[] = [];
    const fetchFn = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const authorization = new Headers(init?.headers).get('authorization');
      calls.push({ url, method, authorization });
      if (pathOf(url).endsWith('/app/installations')) {
        const page = new URL(url).searchParams.get('page') ?? '1';
        if (page === '2') {
          return jsonResponse([{ id: 101 }]);
        }
        return jsonResponse(
          Array.from({ length: 100 }, (_, i) => ({ id: i + 1 })),
        );
      }
      return jsonResponse({ message: 'Not Found' }, 404);
    });
    const client = createGitHubAppClient(config, fetchFn);

    const status = await client.connectionStatus();

    expect(status.configured).toBe(true);
    expect(status.installations).toHaveLength(101);
    expect(status.installations[0]?.id).toBe(1);
    expect(status.installations[99]?.id).toBe(100);
    expect(status.installations[100]?.id).toBe(101);
    const appCalls = calls.filter((c) => pathOf(c.url).endsWith('/app/installations'));
    expect(appCalls).toHaveLength(2);
    expect(appCalls[1]?.url).toContain('page=2');
  });
});

describe('GitHubAppClient.getPullRequest', () => {
  it('maps title/state/branch/author/htmlUrl using the repo installation token', async () => {
    const { fetchFn, calls, tokenCallCount } = makeMockFetch();
    const client = createGitHubAppClient(config, fetchFn);

    await expect(client.getPullRequest('octo/hello', 5)).resolves.toEqual({
      title: 'Fix the thing',
      state: 'open',
      branch: 'feature/fix',
      authorLogin: 'dev',
      htmlUrl: 'https://github.com/octo/hello/pull/5',
      headSha: 'a'.repeat(40),
      mergeableState: 'clean',
    });
    expect(tokenCallCount()).toBe(1);
    const prCall = calls.find((c) => c.url.endsWith('/repos/octo/hello/pulls/5'));
    expect(prCall?.authorization).toBe('Bearer installation-token-42');
  });
});

describe('GitHubAppClient.listPullRequestFiles', () => {
  it('returns filenames and previous names, and marks a 3000-file list truncated', async () => {
    const fetchFn = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.endsWith('/app/installations/42/access_tokens')) {
        return jsonResponse({
          token: 'installation-token-42',
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      }
      if (url.endsWith('/repos/octo/hello/installation')) {
        return jsonResponse({ id: 42 });
      }
      if (pathOf(url).endsWith('/repos/octo/hello/pulls/5/files')) {
        return jsonResponse([
          { filename: 'docs/runner.md' },
          { filename: 'src/server/lib/qaRisk.ts', previous_filename: 'src/server/auth/middleware.ts' },
        ]);
      }
      return jsonResponse({ message: 'Not Found' }, 404);
    });
    const client = createGitHubAppClient(config, fetchFn);
    await expect(client.listPullRequestFiles('octo/hello', 5)).resolves.toEqual({
      files: [
        { filename: 'docs/runner.md', previousFilename: null },
        {
          filename: 'src/server/lib/qaRisk.ts',
          previousFilename: 'src/server/auth/middleware.ts',
        },
      ],
      truncated: false,
    });

    const capped = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.endsWith('/app/installations/42/access_tokens')) {
        return jsonResponse({
          token: 'installation-token-42',
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      }
      if (url.endsWith('/repos/octo/hello/installation')) {
        return jsonResponse({ id: 42 });
      }
      if (pathOf(url).endsWith('/repos/octo/hello/pulls/5/files')) {
        return jsonResponse(
          Array.from({ length: 100 }, (_, index) => ({ filename: `src/file-${String(index)}.ts` })),
        );
      }
      return jsonResponse({ message: 'Not Found' }, 404);
    });
    const cappedClient = createGitHubAppClient(config, capped);
    const listed = await cappedClient.listPullRequestFiles('octo/hello', 5);
    expect(listed.files).toHaveLength(3000);
    expect(listed.truncated).toBe(true);

    const unreadable = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.endsWith('/app/installations/42/access_tokens')) {
        return jsonResponse({
          token: 'installation-token-42',
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      }
      if (url.endsWith('/repos/octo/hello/installation')) {
        return jsonResponse({ id: 42 });
      }
      if (pathOf(url).endsWith('/repos/octo/hello/pulls/5/files')) {
        return jsonResponse({ message: 'unexpected' });
      }
      return jsonResponse({ message: 'Not Found' }, 404);
    });
    await expect(
      createGitHubAppClient(config, unreadable).listPullRequestFiles('octo/hello', 5),
    ).resolves.toEqual({ files: [], truncated: true });
  });
});

describe('verifyGithubSignature', () => {
  const body = Buffer.from('{"action":"opened"}');
  const secret = 'webhook-secret';
  const header =
    'sha256=' + createHmac('sha256', secret).update(body).digest('hex');

  it('accepts a correct signature', () => {
    expect(verifyGithubSignature(body, header, secret)).toBe(true);
  });

  it('rejects a wrong secret', () => {
    expect(verifyGithubSignature(body, header, 'other-secret')).toBe(false);
  });

  it('rejects a signature without the sha256= prefix', () => {
    expect(verifyGithubSignature(body, header.slice('sha256='.length), secret)).toBe(false);
  });

  it('rejects a tampered body', () => {
    expect(verifyGithubSignature(Buffer.from('{"action":"closed"}'), header, secret)).toBe(false);
  });

  it('rejects a missing header', () => {
    expect(verifyGithubSignature(body, undefined, secret)).toBe(false);
  });
});

describe('parseEnv GitHub vars', () => {
  const base = { DATABASE_URL: 'postgres://x', SESSION_SECRET: 's' };

  it('maps empty-string GitHub vars to undefined', () => {
    const env = parseEnv({
      ...base,
      GITHUB_APP_ID: '',
      GITHUB_APP_PRIVATE_KEY: '',
      GITHUB_WEBHOOK_SECRET: '',
    });
    expect(env.GITHUB_APP_ID).toBeUndefined();
    expect(env.GITHUB_APP_PRIVATE_KEY).toBeUndefined();
    expect(env.GITHUB_WEBHOOK_SECRET).toBeUndefined();
  });

  it('preserves configured GitHub vars', () => {
    const env = parseEnv({ ...base, GITHUB_APP_ID: '123', GITHUB_WEBHOOK_SECRET: 'shh' });
    expect(env.GITHUB_APP_ID).toBe('123');
    expect(env.GITHUB_WEBHOOK_SECRET).toBe('shh');
  });
});
