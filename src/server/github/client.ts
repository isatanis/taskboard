import { createHmac, timingSafeEqual } from 'node:crypto';
import { createAppAuth, type StrategyOptions } from '@octokit/auth-app';
import { Octokit } from 'octokit';
import { ApiError } from '../lib/errors.js';
import type { PrState } from '../../shared/contracts.js';

export interface GitHubAppConfig {
  appId: string | number;
  privateKeyPem: string;
}

export interface GitHubInstallationRepository {
  githubRepoId: number;
  fullName: string;
  htmlUrl: string;
  defaultBranch: string;
  description: string | null;
}

export interface GitHubPullRequestInfo {
  title: string;
  state: PrState;
  branch: string;
  authorLogin: string | null;
  htmlUrl: string;
}

export interface GitHubAppClient {
  listInstallationRepositories(
    installationId: number,
  ): Promise<GitHubInstallationRepository[]>;
  getPullRequest(fullName: string, number: number): Promise<GitHubPullRequestInfo>;
  connectionStatus(): Promise<{ configured: boolean; installationIds: number[] }>;
}

export function verifyGithubSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!signatureHeader?.startsWith('sha256=')) return false;
  const expected =
    'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(signatureHeader);
  return a.length === b.length && timingSafeEqual(a, b);
}

const TOKEN_EXPIRY_SKEW_MS = 60_000;

export function createGitHubAppClient(
  github: GitHubAppConfig | null,
  fetchFn: typeof fetch = fetch,
): GitHubAppClient {
  const appId = github?.appId;
  const rawPrivateKey = github?.privateKeyPem;
  const configured =
    github !== null &&
    appId !== undefined &&
    String(appId).trim() !== '' &&
    typeof rawPrivateKey === 'string' &&
    rawPrivateKey.trim() !== '';

  if (!configured || !github || typeof rawPrivateKey !== 'string' || appId === undefined) {
    return {
      async listInstallationRepositories() {
        throw new ApiError(503, 'GitHub App not configured');
      },
      async getPullRequest() {
        throw new ApiError(503, 'GitHub App not configured');
      },
      async connectionStatus() {
        return { configured: false, installationIds: [] };
      },
    };
  }

  const privateKeyPem = rawPrivateKey.replace(/\\n/g, '\n');

  const octokit = new Octokit({
    request: { fetch: fetchFn },
    throttle: { enabled: false },
    retry: { enabled: false },
  });
  const auth = createAppAuth({
    appId,
    privateKey: privateKeyPem,
    request: octokit.request as unknown as NonNullable<StrategyOptions['request']>,
  });

  const tokenCache = new Map<number, { token: string; expiresAtMs: number }>();

  async function getInstallationToken(installationId: number): Promise<string> {
    const cached = tokenCache.get(installationId);
    if (cached && cached.expiresAtMs - TOKEN_EXPIRY_SKEW_MS > Date.now()) {
      return cached.token;
    }
    const authentication = await auth({
      type: 'installation',
      installationId,
    });
    tokenCache.set(installationId, {
      token: authentication.token,
      expiresAtMs: Date.parse(authentication.expiresAt),
    });
    return authentication.token;
  }

  async function getAppToken(): Promise<string> {
    const authentication = await auth({ type: 'app' });
    return authentication.token;
  }

  function bearer(token: string): { authorization: string } {
    return { authorization: `Bearer ${token}` };
  }

  return {
    async listInstallationRepositories(installationId) {
      const token = await getInstallationToken(installationId);
      const { data } = await octokit.request('GET /installation/repositories', {
        headers: bearer(token),
      });
      return data.repositories.map((repo) => ({
        githubRepoId: Number(repo.id),
        fullName: repo.full_name,
        htmlUrl: repo.html_url,
        defaultBranch: repo.default_branch,
        description: repo.description ?? null,
      }));
    },

    async getPullRequest(fullName, number) {
      const slash = fullName.indexOf('/');
      if (slash <= 0 || slash === fullName.length - 1) {
        throw new ApiError(400, `Invalid repository full name "${fullName}"`);
      }
      const owner = fullName.slice(0, slash);
      const repo = fullName.slice(slash + 1);

      let installationId: number | undefined;
      try {
        const appToken = await getAppToken();
        const { data: installation } = await octokit.request(
          'GET /repos/{owner}/{repo}/installation',
          { owner, repo, headers: bearer(appToken) },
        );
        installationId = installation.id;
      } catch {
        installationId = undefined;
      }
      const token =
        installationId !== undefined
          ? await getInstallationToken(installationId)
          : await getAppToken();

      const { data: pr } = await octokit.request(
        'GET /repos/{owner}/{repo}/pulls/{pull_number}',
        { owner, repo, pull_number: number, headers: bearer(token) },
      );
      const state: PrState = pr.merged_at
        ? 'merged'
        : pr.state === 'open'
          ? 'open'
          : 'closed';
      return {
        title: pr.title,
        state,
        branch: pr.head.ref,
        authorLogin: pr.user?.login ?? null,
        htmlUrl: pr.html_url,
      };
    },

    async connectionStatus() {
      const token = await getAppToken();
      const { data } = await octokit.request('GET /app/installations', {
        headers: bearer(token),
      });
      return {
        configured: true,
        installationIds: data.map((installation) => installation.id),
      };
    },
  };
}
