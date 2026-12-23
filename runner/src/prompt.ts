import { join } from 'node:path';

/**
 * Local path helpers and prompt appendices for the runner.
 *
 * There is deliberately no prompt renderer here: the spawn prompt is the
 * server-rendered work prompt, used verbatim as the prefix. This module is
 * standalone — the runner must not import `src/server`
 * (Taskboard-the-server never executes agent code, and the runner is a
 * separate program that may run on another machine).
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
  /** The runner is in the sandbox image, which ships a browser and Postgres. */
  sandboxTools?: boolean;
  /** QA runs: the hex commit the deployed app reported before the spawn. */
  deployedCommit?: string | null;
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
  if (options.deployedCommit) {
    lines.push(
      '',
      `The deployed app reported commit ${options.deployedCommit} before this run started: the merged commit, or a newer one that contains it, so it may include later changes. The checkouts above stay at the merged commit.`,
    );
  }
  if (options.sandboxTools) {
    lines.push(
      '',
      'Installed here, so do not install your own: headless Chromium at /usr/bin/chromium (for Playwright, pass it as `executablePath`) and `tb-with-db <command>`, which runs the command with TEST_DATABASE_URL and DATABASE_URL set to a throwaway Postgres.',
    );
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
