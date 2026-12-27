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

export interface GitHubInstallation {
  id: number;
  accountLogin: string | null;
  accountType: string | null;
}

export interface GitHubPullRequestInfo {
  title: string;
  state: PrState;
  branch: string;
  authorLogin: string | null;
  htmlUrl: string;
  /** Current head SHA of the pull request branch. */
  headSha?: string;
  /** GitHub `mergeable_state` (`dirty` = conflicts); null while GitHub computes it. */
  mergeableState?: string | null;
}

export interface GitHubCheckRun {
  name: string;
  status: string;
  conclusion: string | null;
  outputTitle: string | null;
  outputSummary: string | null;
}

export interface GitHubCheckRunList {
  totalCount: number;
  runs: GitHubCheckRun[];
}

export interface GitHubCommitStatus {
  context: string;
  state: string;
  description: string | null;
}

export interface GitHubCombinedStatus {
  /** `success`, `pending`, `failure` or `error`; `pending` with zero statuses. */
  state: string;
  totalCount: number;
  statuses: GitHubCommitStatus[];
}

export interface GitHubMergeInput {
  /** Head SHA the merge is guarded by; GitHub refuses (409) when the head moved. */
  sha: string;
  method: 'squash' | 'merge' | 'rebase';
}

export interface GitHubMergeResult {
  merged: boolean;
  sha: string | null;
}

export type GitHubReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';

export interface GitHubReviewComment {
  path: string;
  line: number;
  body: string;
}

export interface GitHubReviewInput {
  /** Head SHA the review is anchored to; inline lines refer to this revision. */
  commitId: string;
  event: GitHubReviewEvent;
  body: string;
  comments: GitHubReviewComment[];
}

export interface GitHubReviewResult {
  id: number;
  htmlUrl: string;
}

export interface GitHubPullRequestFile {
  filename: string;
  previousFilename: string | null;
}

export interface GitHubPullRequestFileList {
  files: GitHubPullRequestFile[];
  /** True when GitHub's 3000-file cap or an incomplete page hid paths. */
  truncated: boolean;
}

/** GitHub returns at most this many files for one pull request. */
export const GITHUB_PR_FILES_CAP = 3000;

export interface GitHubAppClient {
  listInstallationRepositories(
    installationId: number,
  ): Promise<GitHubInstallationRepository[]>;
  getPullRequest(fullName: string, number: number): Promise<GitHubPullRequestInfo>;
  /**
   * Changed paths of a pull request, including the previous name of a
   * rename. `truncated` is true when the list is incomplete.
   */
  listPullRequestFiles(fullName: string, number: number): Promise<GitHubPullRequestFileList>;
  /**
   * Publishes a pull request review as the App. When GitHub rejects the
   * inline comments (422: a line is not part of the diff) the review is
   * retried once with every comment rendered into the body.
   */
  createPullRequestReview(
    fullName: string,
    number: number,
    input: GitHubReviewInput,
  ): Promise<GitHubReviewResult>;
  /** Check runs of a commit (first page, up to 100). */
  listCheckRuns(fullName: string, sha: string): Promise<GitHubCheckRunList>;
  getCombinedStatus(fullName: string, sha: string): Promise<GitHubCombinedStatus>;
  /**
   * Merges a pull request, guarded by the head SHA. GitHub's refusals
   * (405 not mergeable, 409 head moved) surface as errors carrying `status`.
   */
  mergePullRequest(
    fullName: string,
    number: number,
    input: GitHubMergeInput,
  ): Promise<GitHubMergeResult>;
  connectionStatus(): Promise<{ configured: boolean; installations: GitHubInstallation[] }>;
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
const PER_PAGE = 100;

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function nextLinkUrl(
  headers: Record<string, string | undefined> | undefined,
): string | null {
  const link = headers?.link ?? headers?.Link;
  if (!link) return null;
  return link.match(/<([^>]+)>\s*;\s*rel="next"/)?.[1] ?? null;
}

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
      async listPullRequestFiles() {
        throw new ApiError(503, 'GitHub App not configured');
      },
      async createPullRequestReview() {
        throw new ApiError(503, 'GitHub App not configured');
      },
      async listCheckRuns() {
        throw new ApiError(503, 'GitHub App not configured');
      },
      async getCombinedStatus() {
        throw new ApiError(503, 'GitHub App not configured');
      },
      async mergePullRequest() {
        throw new ApiError(503, 'GitHub App not configured');
      },
      async connectionStatus() {
        return { configured: false, installations: [] };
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

  function splitFullName(fullName: string): { owner: string; repo: string } {
    const slash = fullName.indexOf('/');
    if (slash <= 0 || slash === fullName.length - 1) {
      throw new ApiError(400, `Invalid repository full name "${fullName}"`);
    }
    return { owner: fullName.slice(0, slash), repo: fullName.slice(slash + 1) };
  }

  async function resolveRepoAccess(
    fullName: string,
  ): Promise<{ owner: string; repo: string; token: string }> {
    const { owner, repo } = splitFullName(fullName);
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
    return { owner, repo, token };
  }

  return {
    async listInstallationRepositories(installationId) {
      const token = await getInstallationToken(installationId);
      const repositories: Array<{
        id: number;
        full_name: string;
        html_url: string;
        default_branch: string;
        description: string | null;
      }> = [];
      let page = 1;
      let nextUrl: string | null = null;
      let totalCount: number | undefined;
      let prevPageSignature: string | null = null;
      const visited = new Set<string>();
      while (true) {
        if (nextUrl !== null) {
          if (visited.has(nextUrl)) break;
          visited.add(nextUrl);
        }
        const response = (
          nextUrl !== null
            ? await octokit.request(nextUrl, { headers: bearer(token) })
            : await octokit.request('GET /installation/repositories', {
                per_page: PER_PAGE,
                page,
                headers: bearer(token),
              })
        ) as unknown as {
          data: {
            total_count?: number;
            repositories: typeof repositories;
          };
          headers: Record<string, string | undefined>;
        };
        const { data } = response;
        if (data.repositories.length === 0) break;
        const pageSignature = data.repositories.map((r) => r.id).join(',');
        if (pageSignature === prevPageSignature) break;
        prevPageSignature = pageSignature;
        repositories.push(...data.repositories);
        if (typeof data.total_count === 'number') {
          totalCount = data.total_count;
        }
        const linkNext = nextLinkUrl(response.headers);
        if (linkNext !== null) {
          nextUrl = /^https?:\/\//i.test(linkNext) ? linkNext : null;
          page += 1;
          continue;
        }
        if (totalCount !== undefined && repositories.length < totalCount) {
          nextUrl = null;
          page += 1;
          continue;
        }
        if (
          data.repositories.length === PER_PAGE &&
          (totalCount === undefined || repositories.length < totalCount)
        ) {
          nextUrl = null;
          page += 1;
          continue;
        }
        break;
      }
      return repositories.map((repo) => ({
        githubRepoId: Number(repo.id),
        fullName: repo.full_name,
        htmlUrl: repo.html_url,
        defaultBranch: repo.default_branch,
        description: repo.description ?? null,
      }));
    },

    async listPullRequestFiles(fullName, number) {
      const { owner, repo, token } = await resolveRepoAccess(fullName);
      const files: GitHubPullRequestFile[] = [];
      let page = 1;
      let nextUrl: string | null = null;
      const visited = new Set<string>();
      while (true) {
        if (nextUrl !== null) {
          if (visited.has(nextUrl)) {
            return { files, truncated: true };
          }
          visited.add(nextUrl);
        }
        const response = (
          nextUrl !== null
            ? await octokit.request(nextUrl, { headers: bearer(token) })
            : await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}/files', {
                owner,
                repo,
                pull_number: number,
                per_page: PER_PAGE,
                page,
                headers: bearer(token),
              })
        ) as unknown as {
          data: Array<{ filename?: unknown; previous_filename?: unknown }>;
          headers: Record<string, string | undefined>;
        };
        if (!Array.isArray(response.data)) {
          return { files, truncated: true };
        }
        const pageFiles = response.data;
        for (const entry of pageFiles) {
          if (typeof entry.filename !== 'string' || entry.filename.trim() === '') {
            return { files, truncated: true };
          }
          files.push({
            filename: entry.filename,
            previousFilename:
              typeof entry.previous_filename === 'string' && entry.previous_filename.trim() !== ''
                ? entry.previous_filename
                : null,
          });
        }
        if (files.length >= GITHUB_PR_FILES_CAP) {
          return { files, truncated: true };
        }
        const linkNext = nextLinkUrl(response.headers);
        if (linkNext !== null) {
          nextUrl = /^https?:\/\//i.test(linkNext) ? linkNext : null;
          if (nextUrl === null) return { files, truncated: true };
          page += 1;
          continue;
        }
        if (pageFiles.length === PER_PAGE) {
          nextUrl = null;
          page += 1;
          continue;
        }
        break;
      }
      return { files, truncated: false };
    },

    async getPullRequest(fullName, number) {
      const { owner, repo, token } = await resolveRepoAccess(fullName);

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
        headSha: pr.head.sha,
        mergeableState: pr.mergeable_state ?? null,
      };
    },

    async listCheckRuns(fullName, sha) {
      const { owner, repo, token } = await resolveRepoAccess(fullName);
      const { data } = await octokit.request(
        'GET /repos/{owner}/{repo}/commits/{ref}/check-runs',
        { owner, repo, ref: sha, per_page: PER_PAGE, headers: bearer(token) },
      );
      return {
        totalCount: data.total_count,
        runs: data.check_runs.map((run) => ({
          name: run.name,
          status: run.status,
          conclusion: run.conclusion ?? null,
          outputTitle: run.output?.title ?? null,
          outputSummary: run.output?.summary ?? null,
        })),
      };
    },

    async getCombinedStatus(fullName, sha) {
      const { owner, repo, token } = await resolveRepoAccess(fullName);
      const { data } = await octokit.request('GET /repos/{owner}/{repo}/commits/{ref}/status', {
        owner,
        repo,
        ref: sha,
        per_page: PER_PAGE,
        headers: bearer(token),
      });
      return {
        state: data.state,
        totalCount: data.total_count,
        statuses: data.statuses.map((status) => ({
          context: status.context,
          state: status.state,
          description: status.description ?? null,
        })),
      };
    },

    async mergePullRequest(fullName, number, input) {
      const { owner, repo, token } = await resolveRepoAccess(fullName);
      const { data } = await octokit.request(
        'PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge',
        {
          owner,
          repo,
          pull_number: number,
          sha: input.sha,
          merge_method: input.method,
          headers: bearer(token),
        },
      );
      return { merged: data.merged, sha: data.sha ?? null };
    },

    async createPullRequestReview(fullName, number, input) {
      const { owner, repo, token } = await resolveRepoAccess(fullName);
      const send = async (body: string, comments: GitHubReviewComment[]) => {
        const { data } = await octokit.request(
          'POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews',
          {
            owner,
            repo,
            pull_number: number,
            commit_id: input.commitId,
            event: input.event,
            body,
            ...(comments.length > 0
              ? {
                  comments: comments.map((comment) => ({
                    path: comment.path,
                    line: comment.line,
                    side: 'RIGHT' as const,
                    body: comment.body,
                  })),
                }
              : {}),
            headers: bearer(token),
          },
        );
        return { id: Number(data.id), htmlUrl: data.html_url };
      };
      try {
        return await send(input.body, input.comments);
      } catch (err) {
        const status = (err as { status?: unknown } | null)?.status;
        if (status !== 422 || input.comments.length === 0) throw err;
        const rendered = input.comments
          .map((comment) => `- \`${comment.path}:${String(comment.line)}\` ${comment.body}`)
          .join('\n');
        return send(`${input.body}\n\n${rendered}`, []);
      }
    },

    async connectionStatus() {
      const token = await getAppToken();
      const installations: GitHubInstallation[] = [];
      let page = 1;
      let nextUrl: string | null = null;
      let prevPageSignature: string | null = null;
      const visited = new Set<string>();
      while (true) {
        if (nextUrl !== null) {
          if (visited.has(nextUrl)) break;
          visited.add(nextUrl);
        }
        const response = (
          nextUrl !== null
            ? await octokit.request(nextUrl, { headers: bearer(token) })
            : await octokit.request('GET /app/installations', {
                per_page: PER_PAGE,
                page,
                headers: bearer(token),
              })
        ) as unknown as {
          data: Array<{
            id: number;
            account?: {
              login?: string;
              slug?: string;
              type?: string;
            } | null;
            target_type?: string;
          }>;
          headers: Record<string, string | undefined>;
        };
        const { data } = response;
        if (data.length === 0) break;
        const pageSignature = data.map((installation) => installation.id).join(',');
        if (pageSignature === prevPageSignature) break;
        prevPageSignature = pageSignature;
        installations.push(
          ...data.map((installation) => ({
            id: Number(installation.id),
            accountLogin:
              nonEmptyString(installation.account?.login) ??
              nonEmptyString(installation.account?.slug),
            accountType:
              nonEmptyString(installation.account?.type) ??
              nonEmptyString(installation.target_type),
          })),
        );
        const linkNext = nextLinkUrl(response.headers);
        if (linkNext !== null) {
          nextUrl = /^https?:\/\//i.test(linkNext) ? linkNext : null;
          page += 1;
          continue;
        }
        if (data.length === PER_PAGE) {
          nextUrl = null;
          page += 1;
          continue;
        }
        break;
      }
      return {
        configured: true,
        installations,
      };
    },
  };
}
