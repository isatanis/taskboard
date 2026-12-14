import { isAbsolute, join } from 'node:path';
import type { ContextRepositoryPayload, IssueContextPayload } from './taskboardClient.js';

/**
 * Renders the spawn prompt from a `get_issue_context` payload and resolves
 * the repository folder the agent command runs in.
 *
 * The prompt shape intentionally mirrors the server's `work_on_issue`
 * prompt, but this module is standalone: the runner must not import
 * `src/server` (Taskboard-the-server never executes agent code, and the
 * runner is a separate program that may run on another machine).
 */

export function renderContextPrompt(ctx: IssueContextPayload): string {
  const lines: string[] = [
    `Issue ${ctx.issue.key}: ${ctx.issue.title}`,
    `Status: ${ctx.issue.status} | Priority: ${ctx.issue.priority}`,
    '',
    'Description:',
    ctx.issue.descriptionMd || '(none)',
    '',
    'Acceptance criteria:',
    ctx.issue.acceptanceCriteriaMd ?? '(none)',
    '',
    'Repositories:',
  ];
  if (ctx.repositories.length === 0) {
    lines.push('- (none linked)');
  }
  for (const r of ctx.repositories) {
    const fullName = r.githubFullName ? ` (${r.githubFullName})` : '';
    lines.push(
      `- ${r.name}${fullName} folder_hint: ${r.folderHint ?? 'not set'} default_branch: ${r.defaultBranch}`,
    );
  }
  lines.push('', 'Pull requests:');
  if (ctx.pullRequests.length === 0) {
    lines.push('- (none linked yet)');
  }
  for (const pr of ctx.pullRequests) {
    lines.push(`- [${pr.state}] ${pr.url}${pr.branch ? ` branch: ${pr.branch}` : ''}`);
  }
  lines.push('', 'Recent comments:');
  if (ctx.recentComments.length === 0) {
    lines.push('- (none)');
  }
  for (const c of ctx.recentComments) {
    lines.push(`- [${c.authorKind}] ${c.bodyMd}`);
  }
  lines.push('', ctx.instruction);
  return lines.join('\n');
}

/** Expands a leading `~` (alone or `~/…`) against the given home directory. */
export function expandHome(path: string, homeDir: string): string {
  if (path === '~') return homeDir;
  if (path.startsWith('~/') || path.startsWith('~\\')) {
    return join(homeDir, path.slice(2));
  }
  return path;
}

/** Slugifies a repository name for the workspace-folder fallback. */
export function slugifyRepoName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Derives the fallback folder name for a repository. The context payload
 * carries no slug, so prefer the GitHub repo name (`owner/repo` -> `repo`)
 * and fall back to slugifying the display name.
 */
export function fallbackFolderName(repo: ContextRepositoryPayload): string {
  if (repo.githubFullName) {
    const parts = repo.githubFullName.split('/').filter((p) => p.trim() !== '');
    const last = parts[parts.length - 1];
    if (last) return last;
  }
  return slugifyRepoName(repo.name);
}

export interface ResolveRepoFolderOptions {
  /** `RUNNER_WORKSPACE_ROOT`; relative hints and fallbacks resolve under it. */
  workspaceRoot?: string;
  homeDir: string;
  cwd: string;
  exists: (path: string) => boolean;
}

export type RepoFolderResolution =
  | { ok: true; path: string; repository: ContextRepositoryPayload; source: 'folderHint' | 'workspace' }
  | { ok: false; reason: string };

/**
 * Resolves the spawn folder for the issue's first repository (v1 runs one
 * agent session per issue; extra repositories are named in the prompt for
 * the agent to navigate to itself).
 *
 * Order: `folderHint` (with `~` expanded) when set, otherwise
 * `<workspaceRoot>/<derived-slug>`. A set-but-missing folder is an error,
 * not a silent fallback: spawning in the wrong checkout would be worse
 * than asking a human to fix the hint.
 */
export function resolveRepoFolder(
  ctx: IssueContextPayload,
  options: ResolveRepoFolderOptions,
): RepoFolderResolution {
  const repo = ctx.repositories[0];
  if (!repo) {
    return {
      ok: false,
      reason: `issue ${ctx.issue.key} has no repository linked, so the runner does not know where to spawn the agent`,
    };
  }

  const base = options.workspaceRoot ?? options.cwd;
  const hint = repo.folderHint?.trim();
  if (hint) {
    const expanded = expandHome(hint, options.homeDir);
    const resolved = isAbsolute(expanded) ? expanded : join(base, expanded);
    if (!options.exists(resolved)) {
      return {
        ok: false,
        reason: `folder_hint "${hint}" for repository "${repo.name}" resolved to ${resolved}, which does not exist on this machine`,
      };
    }
    return { ok: true, path: resolved, repository: repo, source: 'folderHint' };
  }

  const folderName = fallbackFolderName(repo);
  if (!folderName) {
    return {
      ok: false,
      reason: `repository "${repo.name}" has no folder_hint and no usable name to derive a workspace folder from`,
    };
  }
  const candidate = join(base, folderName);
  if (!options.exists(candidate)) {
    return {
      ok: false,
      reason: `repository "${repo.name}" has no folder_hint and the workspace fallback folder ${candidate} does not exist (set RUNNER_WORKSPACE_ROOT or folder_hint)`,
    };
  }
  return { ok: true, path: candidate, repository: repo, source: 'workspace' };
}
