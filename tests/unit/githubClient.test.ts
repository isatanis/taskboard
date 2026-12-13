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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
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
    if (url.endsWith('/installation/repositories')) {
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
    if (url.endsWith('/app/installations')) {
      return jsonResponse([{ id: 42 }, { id: 7 }]);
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
        head: { ref: 'feature/fix' },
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
    const repoCall = calls.find((c) => c.url.endsWith('/installation/repositories'));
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
});

describe('GitHubAppClient unconfigured', () => {
  it('null config: connectionStatus is unconfigured and list throws 503', async () => {
    const { fetchFn } = makeMockFetch();
    const client = createGitHubAppClient(null, fetchFn);

    await expect(client.connectionStatus()).resolves.toEqual({
      configured: false,
      installationIds: [],
    });
    await expect(client.listInstallationRepositories(42)).rejects.toMatchObject({
      status: 503,
      message: 'GitHub App not configured',
    });
    await expect(client.listInstallationRepositories(42)).rejects.toBeInstanceOf(ApiError);
    await expect(client.getPullRequest('octo/hello', 5)).rejects.toMatchObject({ status: 503 });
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
        installationIds: [],
      });
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('GitHubAppClient.connectionStatus', () => {
  it('lists installation ids via the app-level call', async () => {
    const { fetchFn, calls } = makeMockFetch();
    const client = createGitHubAppClient(config, fetchFn);

    await expect(client.connectionStatus()).resolves.toEqual({
      configured: true,
      installationIds: [42, 7],
    });
    const appCall = calls.find((c) => c.url.endsWith('/app/installations'));
    // App JWT is a three-part JWT sent as Bearer.
    expect(appCall?.authorization).toMatch(/^Bearer eyJ[^.]+\.[^.]+\./);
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
    });
    expect(tokenCallCount()).toBe(1);
    const prCall = calls.find((c) => c.url.endsWith('/repos/octo/hello/pulls/5'));
    expect(prCall?.authorization).toBe('Bearer installation-token-42');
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
