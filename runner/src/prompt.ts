import { isAbsolute, join } from 'node:path';
import type { ContextRepositoryPayload, IssueContextPayload } from './taskboardClient.js';

/**
 * Repository-folder resolution for the runner.
 *
 * There is deliberately no prompt renderer here: the spawn prompt is the
 * server-rendered `get_issue_context.prompt`, used verbatim by the runner
 * core. This module is standalone — the runner must not import
 * `src/server` (Taskboard-the-server never executes agent code, and the
 * runner is a separate program that may run on another machine) — but the
 * wire contract carries everything folder resolution needs (repo id/slug).
 */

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
 * Derives the fallback folder name for a repository: the server-provided
 * `slug` first, then the GitHub repo segment (`owner/repo` -> `repo`), then
 * the slugified display name.
 */
export function fallbackFolderName(repo: ContextRepositoryPayload): string {
  const slug = repo.slug?.trim();
  if (slug) return slug;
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

/**
 * One managed workspace entry for the prompt appendix. Built from the
 * local provisioner's result (`workspace.ts`) — paths are local facts the
 * server never sees, so they travel as a separate deterministic appendix
 * to the unchanged server prompt rather than inside it.
 */
export interface WorkspaceAppendixEntry {
  repositoryId: number;
  slug: string;
  path: string;
  branch: string;
  revision: string;
}

export interface WorkspaceAppendixOptions {
  /** Stable issue branch; null for read-only review/refine checkouts. */
  workBranch?: string | null;
  /** Runner-observed facts about a reused workspace (e.g. a diverged branch). */
  notes?: string[];
}

/**
 * Renders the local-paths appendix in repository-id order. Deterministic:
 * the same workspace always renders byte-identically (sorted ids, fixed
 * wording), so a resumed session sees the same block shape.
 */
export function buildWorkspaceAppendix(
  entries: WorkspaceAppendixEntry[],
  options: WorkspaceAppendixOptions = {},
): string {
  const workBranch = options.workBranch ?? null;
  const lines = ['## Local workspaces (runner-provisioned)', ''];
  if (entries.length === 0) {
    lines.push(
      'This run has no repositories. Work in the empty directory you were spawned in; do not create files in any other checkout.',
    );
  } else if (workBranch === null) {
    lines.push(
      'Work only in these per-run checkouts. They were created from the recorded revisions below; no other checkout on this machine is in scope for this run.',
      '',
    );
  } else {
    lines.push(
      `Work only in these worktrees. They are this issue's durable workspace on the branch ${workBranch}, reused by every attempt at the issue.`,
      '',
    );
  }
  for (const entry of [...entries].sort((a, b) => a.repositoryId - b.repositoryId)) {
    lines.push(
      `- repository ${entry.repositoryId} (${entry.slug}): ${entry.path} (branch ${entry.branch}, revision ${entry.revision})`,
    );
  }
  if (workBranch !== null) {
    lines.push(
      '',
      entries.length === 0
        ? 'This directory may already contain files from a previous attempt; inspect them first and continue from there instead of starting over.'
        : 'This workspace may already contain work from a previous attempt (committed, pushed, or uncommitted). Run `git status` and `git log` first and continue from there instead of starting over.',
    );
    if (entries.length > 0) {
      lines.push(
        `Stay on ${workBranch}: do not create another branch, and if a pull request for it already exists, push to it instead of opening another.`,
      );
    }
    for (const note of options.notes ?? []) lines.push('', `Runner note: ${note}`);
  }
  return lines.join('\n');
}

/**
 * Appends the workspace appendix to the server prompt. The server prompt
 * itself is passed through byte-identically as the prefix — the runner
 * never edits, re-renders, or reorders server instructions.
 */
export function withWorkspaceAppendix(
  prompt: string,
  entries: WorkspaceAppendixEntry[],
  options: WorkspaceAppendixOptions = {},
): string {
  return `${prompt}\n\n${buildWorkspaceAppendix(entries, options)}\n`;
}

export interface SkillIndexAppendix {
  role: string;
  alwaysOnRulePath: string | null;
  skillIds: string[];
  pinSha: string | null;
}

/**
 * Appends the materialized skill index to the prompt. The incoming
 * prompt (server text plus workspace appendix) stays byte-identical as
 * the prefix.
 */
export function withSkillAppendix(
  prompt: string,
  skillIndex: SkillIndexAppendix | null | undefined,
  skillPaths: Record<string, string>,
): string {
  if (!skillIndex) return prompt;
  const lines = [
    '## Skills (runner-materialized)',
    '',
    `Role: ${skillIndex.role}`,
    `Pin: ${skillIndex.pinSha ?? 'none'}`,
    '',
    'Read skills only from these pinned copies. Do not install them into a global Cursor or Claude skill home.',
    '',
  ];
  for (const id of skillIndex.skillIds) {
    const path = skillPaths[id];
    lines.push(path ? `- ${id}: ${path}` : `- ${id}: (not materialized)`);
  }
  if (skillIndex.alwaysOnRulePath) {
    const path = skillPaths[skillIndex.alwaysOnRulePath];
    lines.push(
      path
        ? `- always-on ${skillIndex.alwaysOnRulePath}: ${path}`
        : `- always-on ${skillIndex.alwaysOnRulePath}: (not materialized)`,
    );
  }
  const prefix = prompt.endsWith('\n') ? prompt : `${prompt}\n`;
  return `${prefix}\n${lines.join('\n')}\n`;
}
