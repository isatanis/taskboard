import { execFile } from 'node:child_process';
import { lstat, mkdir, readdir, realpath, rmdir, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { RunnerRepositoryMapping } from './config.js';
import { expandHome, slugifyRepoName } from './prompt.js';

/**
 * Managed workspace provisioning.
 *
 * Implement/research work gets one durable workspace per issue,
 * `<root>/projects/<projectSlug>/issues/<issueKey>/`, holding one
 * `git worktree` per repository on the issue's stable `workBranch`. Every
 * attempt of the issue (first run, repair after review, crash retry) reuses
 * it, so an interrupted run resumes in place with its uncommitted files and
 * every repair pushes to the same branch and pull request. Review and
 * refine orders (no `workBranch`) still get a per-run directory,
 * `<root>/projects/<projectSlug>/runs/<issueKey>-r<runId>/`, with detached
 * worktrees at an exact revision and no branch. A review order that names its
 * source issue instead gets a runner-owned, read-only detached checkout
 * inside the source issue's tree,
 * `issues/<sourceKey>/.review/<repoSlug>/`, re-pointed to the delivered
 * head for every review. A QA order gets the same kind of checkout at
 * `issues/<sourceKey>/.qa/<repoSlug>/`, pinned to the merge commit. Neither
 * is removed by `cleanup()`; `cleanupIssueWorkspace` removes the whole issue
 * tree once QA has reported.
 *
 * Worktrees are added from a durable clone under
 * `projects/<slug>/repos/<repoSlug>/`. The clone is seeded from the operator
 * checkout in `RUNNER_REPOSITORIES` when a `path` is mapped, otherwise
 * cloned from the expected remote. The operator's primary checkout is never
 * checked out, switched, or cleaned: provisioning only reads it. Worktrees
 * isolate files, **not** OS permissions — the agent still runs with the
 * operator's ordinary user rights.
 *
 * Identity comes from the local allowlist (`RUNNER_REPOSITORIES`: server
 * repository id → expected `origin`, optional checkout path), never from a
 * display name and never from a server-supplied folder. A missing mapping, a
 * wrong remote, an unknown SHA, or unverifiable remote state is a typed
 * setup block raised before any child process could start.
 *
 * This module is standalone runner code: stdlib `child_process` git via
 * argv only (never a shell), and no import from `src/server`.
 */

export type { RunnerRepositoryMapping };

/** Structural mirror of the CONTRACT `Work` repository reference. */
export interface ManagedWorkRepository {
  id: number;
  slug: string;
  defaultBranch: string;
  /** Immutable base revision from the approved scope, or null. */
  baseSha: string | null;
}

/** Structural mirror of the CONTRACT `Work` type the provisioner needs. */
export interface ManagedWork {
  runId: number;
  orderId: number;
  issueKey: string;
  attempt: number;
  repositories: ManagedWorkRepository[];
}

export interface ResumeRef {
  repositoryId: number;
  /**
   * Known-good commit from an earlier delivery. Used as the start point
   * only when a repository workspace has to be created from scratch and
   * the work branch does not exist on the remote.
   */
  sha: string;
}

export interface PrepareWorkspaceOptions {
  /** Dedicated managed root; defaults to `RUNNER_MANAGED_WORKSPACE_ROOT` callers pass through. */
  root?: string;
  homeDir?: string;
  cwd?: string;
  resume?: ResumeRef[];
  /** Owning project slug; required — every managed work payload carries one. */
  projectSlug?: string;
  /**
   * Stable per-issue branch. Present: provision (or reuse) the issue
   * workspace on this branch. Absent (review/refine orders): provision a
   * per-run directory with detached, branch-less worktrees — a normal
   * working tree, not an immutable filesystem, so this is provisioning
   * discipline rather than a write barrier against a same-user child.
   */
  workBranch?: string | null;
  /**
   * Key of the issue under review. With no `workBranch`, the review
   * checkout is provisioned (and reused) at
   * `issues/<sourceIssueKey>/.review/<repoSlug>/`.
   */
  sourceIssueKey?: string | null;
  /**
   * Which read-only checkout a `sourceIssueKey` run gets: `review` (the
   * delivered head, `.review/`) or `qa` (the merge commit, `.qa/`).
   * Defaults to `review`.
   */
  checkoutKind?: 'review' | 'qa';
}

export interface CleanupResult {
  removedPaths: string[];
  /** Worktree directories deliberately kept (dirty, unpushed, or uncertain). */
  retainedPaths: string[];
}

export interface PreparedWorkspace {
  /** Spawn directory: the single worktree, the workspace directory, or the empty research dir. */
  cwd: string;
  /** Directory that holds the repository worktrees (never inside a git tree). */
  dir: string;
  pathsByRepositoryId: Record<number, string>;
  /** Checked-out revision per repository id. */
  revisions: Record<number, string>;
  /** True for the issue workspace, which `cleanup()` never removes. */
  persistent: boolean;
  /** Facts about reused workspaces the agent should know (e.g. a diverged local branch). */
  notes: string[];
  cleanup(): Promise<CleanupResult>;
}

export type WorkspaceSetupErrorCode = 'WORKSPACE_SETUP_BLOCKED';

/**
 * Typed setup block: raised before any child starts when local provisioning
 * cannot safely proceed. `removedPaths`/`retainedPaths` report the partial
 * unwind when creation failed part-way through a multi-repo run.
 */
export class WorkspaceSetupError extends Error {
  readonly code: WorkspaceSetupErrorCode;
  readonly repositoryId?: number;
  readonly removedPaths: string[];
  readonly retainedPaths: string[];

  constructor(
    message: string,
    init: {
      repositoryId?: number;
      removedPaths?: string[];
      retainedPaths?: string[];
    } = {},
  ) {
    super(message);
    this.name = 'WorkspaceSetupError';
    this.code = 'WORKSPACE_SETUP_BLOCKED';
    this.repositoryId = init.repositoryId;
    this.removedPaths = init.removedPaths ?? [];
    this.retainedPaths = init.retainedPaths ?? [];
  }
}

const execFileAsync = promisify(execFile);

export async function git(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      signal,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout.trim();
  } catch (err) {
    const detail =
      err && typeof err === 'object' && 'stderr' in err
        ? String((err as { stderr?: unknown }).stderr ?? '').trim()
        : err instanceof Error
          ? err.message
          : String(err);
    throw new Error(`git ${args.join(' ')} failed: ${detail || 'unknown error'}`);
  }
}

async function gitMaybe(cwd: string, args: string[]): Promise<string | null> {
  try {
    return await git(cwd, args);
  } catch {
    return null;
  }
}

async function gitSucceeds(cwd: string, args: string[]): Promise<boolean> {
  return (await gitMaybe(cwd, args)) !== null;
}

/** Trailing-slash / `.git` differences must not read as a different remote. */
function normalizeRemote(remote: string): string {
  let value = remote.trim();
  value = value.replace(/\/+$/, '');
  if (value.toLowerCase().endsWith('.git')) value = value.slice(0, -4);
  return value.replace(/\/+$/, '');
}

export function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent + sep);
}

/**
 * Per-repository creation guards, acquired in sorted canonical-path order
 * so concurrent runs in the same runner process serialize clone, fetch and
 * worktree creation per durable clone without deadlocking on multi-repo
 * runs. Guards cover creation only — two runs still work in parallel once
 * provisioned.
 */
const creationGuards = new Map<string, Promise<void>>();

async function acquireGuard(key: string): Promise<() => void> {
  while (creationGuards.has(key)) {
    await creationGuards.get(key);
  }
  let release!: () => void;
  const held = new Promise<void>((resolveHeld) => {
    release = resolveHeld;
  });
  creationGuards.set(key, held);
  return () => {
    creationGuards.delete(key);
    release();
  };
}

interface RepoPlan {
  repo: ManagedWorkRepository;
  /** Operator checkout the durable clone is seeded from, when one is mapped. */
  mappedSource?: string;
  expectedRemote: string;
  /** Durable clone, set once it exists. */
  durable: string;
  revision: string;
}

interface CreatedWorktree {
  repositoryId: number;
  source: string;
  dest: string;
  revision: string;
}

const ISSUE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const PROJECT_SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const WORK_BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const HEX_SHA_PATTERN = /^[0-9a-f]{4,64}$/i;

export function isSafeIssueKey(key: string): boolean {
  return ISSUE_KEY_PATTERN.test(key);
}

export function isSafeProjectSlug(slug: string): boolean {
  return PROJECT_SLUG_PATTERN.test(slug);
}

/** A single git ref component: no slash, `..`, or lock suffix, never option-like. */
export function isSafeWorkBranch(branch: string): boolean {
  return (
    WORK_BRANCH_PATTERN.test(branch) &&
    !branch.includes('..') &&
    !branch.endsWith('.') &&
    !branch.endsWith('.lock')
  );
}

function block(message: string, repositoryId?: number): WorkspaceSetupError {
  return new WorkspaceSetupError(message, { repositoryId });
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Prove `path` is a real directory strictly inside `root` without following
 * a symlink. Missing paths are allowed: the caller creates them only after
 * the parent has already been proven contained.
 */
async function inspectManagedDir(
  path: string,
  root: string,
  label: string,
): Promise<'missing' | 'ok'> {
  const lst = await lstat(path).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT') return null;
    throw err;
  });
  if (!lst) return 'missing';
  if (lst.isSymbolicLink()) {
    throw block(
      `${label} ${path} is a symlink; refusing to create project directories through it`,
    );
  }
  if (!lst.isDirectory()) {
    throw block(`${label} ${path} is not a directory`);
  }
  const canon = await realpath(path);
  if (canon === root || !isInside(canon, root)) {
    throw block(`${label} ${path} escapes the managed root ${root}; refusing to continue`);
  }
  return 'ok';
}

async function ensureContainedDir(path: string, root: string, label: string): Promise<string> {
  const before = await inspectManagedDir(path, root, label);
  if (before === 'missing') {
    await mkdir(path);
  }
  const after = await inspectManagedDir(path, root, label);
  if (after !== 'ok') {
    throw block(`${label} ${path} could not be created inside the managed root ${root}`);
  }
  return realpath(path);
}

function durableRepoDirName(repo: ManagedWorkRepository): string {
  return slugifyRepoName(repo.slug) || `repo-${repo.id}`;
}

async function ensureDurableClone(
  mappedSource: string | undefined,
  dest: string,
  expectedRemote: string,
  root: string,
  repositoryId: number,
  signal?: AbortSignal,
): Promise<string> {
  const before = await inspectManagedDir(dest, root, 'durable repository clone');
  if (before === 'missing') {
    try {
      await git(
        dirname(dest),
        [
          'clone',
          ...(mappedSource === undefined ? [] : ['--no-hardlinks']),
          mappedSource ?? expectedRemote,
          dest,
        ],
        signal,
      );
    } catch (err) {
      throw block(
        `failed to create durable clone for repository ${repositoryId} at ${dest}: ${errorText(err)}`,
        repositoryId,
      );
    }
    await git(dest, ['remote', 'set-url', 'origin', expectedRemote]);
  }
  const after = await inspectManagedDir(dest, root, 'durable repository clone');
  if (after !== 'ok') {
    throw block(
      `durable clone for repository ${repositoryId} at ${dest} could not be created inside the managed root ${root}`,
      repositoryId,
    );
  }
  const canon = await realpath(dest);
  const toplevel = await gitMaybe(canon, ['rev-parse', '--show-toplevel']);
  if (toplevel === null) {
    throw block(
      `durable clone for repository ${repositoryId} at ${canon} is not a git working tree`,
      repositoryId,
    );
  }
  const origin = await gitMaybe(canon, ['remote', 'get-url', 'origin']);
  if (origin === null || origin === '' || normalizeRemote(origin) !== normalizeRemote(expectedRemote)) {
    throw block(
      `durable clone for repository ${repositoryId} at ${canon} has remote origin "${origin ?? ''}", expected "${expectedRemote}"`,
      repositoryId,
    );
  }
  return canon;
}

async function fetchRevisionIntoDurable(
  durable: string,
  mappedSource: string | undefined,
  sha: string,
): Promise<void> {
  const have = await gitMaybe(durable, ['rev-parse', '--verify', `${sha}^{commit}`]);
  if (have !== null && have !== '') return;
  await git(durable, ['fetch', '--no-tags', mappedSource ?? 'origin', sha]);
}

async function verifyCommit(source: string, sha: string): Promise<string> {
  if (!HEX_SHA_PATTERN.test(sha.trim())) {
    throw new Error(`"${sha}" is not a commit SHA`);
  }
  const resolved = await gitMaybe(source, ['rev-parse', '--verify', `${sha.trim()}^{commit}`]);
  if (resolved === null || resolved === '') {
    throw new Error(`commit ${sha} does not exist in this repository`);
  }
  return resolved;
}

function isUsableBranchName(branch: string): boolean {
  return !(
    branch === '' ||
    branch.startsWith('-') ||
    branch.includes('..') ||
    branch.includes('@{') ||
    branch.includes('~') ||
    branch.includes(':') ||
    branch.endsWith('/') ||
    branch.endsWith('.lock') ||
    /\s/.test(branch)
  );
}

/**
 * Pure payload checks, run before anything is created: a missing `baseSha`
 * field or an unusable default branch name must block without touching disk.
 */
function validateBaseSpec(plan: RepoPlan, hasResume: boolean): void {
  if (hasResume) return;
  const { repo } = plan;
  if (repo.baseSha === undefined || (repo.baseSha !== null && typeof repo.baseSha !== 'string')) {
    throw block(
      `repository ${repo.id} baseSha is missing or not a string (expected a commit SHA or null); refusing to guess a base revision`,
      repo.id,
    );
  }
  if (repo.baseSha === null && !isUsableBranchName(repo.defaultBranch.trim())) {
    throw block(
      `repository ${repo.id} default branch "${repo.defaultBranch}" is not a usable branch name`,
      repo.id,
    );
  }
}

/**
 * Resolves the immutable start revision for a repository and makes sure
 * the durable clone has it: a known-good commit, else the approved base SHA,
 * else the remote-tracking default branch — never the operator's HEAD.
 */
async function resolveStartRevision(plan: RepoPlan, resumeSha: string | undefined): Promise<string> {
  const { repo, mappedSource, durable } = plan;
  if (resumeSha !== undefined) {
    if (!HEX_SHA_PATTERN.test(resumeSha.trim())) {
      throw block(
        `handoff SHA for repository ${repo.id} cannot be used: "${resumeSha}" is not a commit SHA`,
        repo.id,
      );
    }
    try {
      await fetchRevisionIntoDurable(durable, mappedSource, resumeSha.trim());
    } catch (err) {
      throw block(
        `handoff SHA for repository ${repo.id} cannot be fetched: ${errorText(err)}`,
        repo.id,
      );
    }
    try {
      return await verifyCommit(durable, resumeSha);
    } catch (err) {
      throw block(
        `handoff SHA for repository ${repo.id} cannot be used: ${errorText(err)}`,
        repo.id,
      );
    }
  }
  let sha: string;
  if (repo.baseSha !== null) {
    if (mappedSource !== undefined) {
      try {
        sha = await verifyCommit(mappedSource, repo.baseSha);
      } catch (err) {
        throw block(
          `base SHA for repository ${repo.id} cannot be used: ${errorText(err)}; sync the local checkout with the expected remote before retrying`,
          repo.id,
        );
      }
    } else {
      sha = repo.baseSha;
    }
  } else {
    const branch = repo.defaultBranch.trim();
    if (mappedSource !== undefined) {
      const resolved = await gitMaybe(mappedSource, [
        'rev-parse',
        '--verify',
        `refs/remotes/origin/${branch}^{commit}`,
      ]);
      if (resolved === null || resolved === '') {
        throw block(
          `cannot verify remote-tracking branch origin/${branch} for repository ${repo.id} in ${mappedSource}; require a local sync (git fetch origin ${branch}) before retrying — refusing to fall back to the current HEAD`,
          repo.id,
        );
      }
      sha = resolved;
    } else {
      try {
        await git(durable, [
          'fetch',
          '--no-tags',
          'origin',
          `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
        ]);
      } catch (err) {
        throw block(
          `cannot fetch origin/${branch} for repository ${repo.id}: ${errorText(err)}`,
          repo.id,
        );
      }
      const resolved = await gitMaybe(durable, [
        'rev-parse',
        '--verify',
        `refs/remotes/origin/${branch}^{commit}`,
      ]);
      if (resolved === null || resolved === '') {
        throw block(
          `cannot verify remote-tracking branch origin/${branch} for repository ${repo.id} after fetching it from the remote`,
          repo.id,
        );
      }
      sha = resolved;
    }
  }
  try {
    await fetchRevisionIntoDurable(durable, mappedSource, sha);
  } catch (err) {
    throw block(
      `revision ${sha} for repository ${repo.id} cannot be fetched into the durable clone: ${errorText(err)}`,
      repo.id,
    );
  }
  try {
    return await verifyCommit(durable, sha);
  } catch (err) {
    throw block(
      `revision ${sha} for repository ${repo.id} is missing from the durable clone: ${errorText(err)}`,
      repo.id,
    );
  }
}

/**
 * Containment revalidation for per-run cleanup: the recorded destination
 * must still be a real directory (never a symlink) strictly inside this
 * run's directory AND still registered as a worktree of the source
 * repository. Anything else (symlink swap, moved/replaced directory,
 * deregistered worktree) retains the path instead of letting status/remove
 * act on an unverified location.
 */
async function isVerifiedWorktree(
  item: CreatedWorktree,
  runDirCanon: string,
): Promise<boolean> {
  const lst = await lstat(item.dest).catch(() => null);
  if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) return false;
  const destCanon = await realpath(item.dest).catch(() => null);
  if (!destCanon || destCanon === runDirCanon || !isInside(destCanon, runDirCanon)) {
    return false;
  }
  const list = await gitMaybe(item.source, ['worktree', 'list', '--porcelain']);
  if (list === null) return false;
  for (const line of list.split('\n')) {
    if (!line.startsWith('worktree ')) continue;
    const listed = line.slice('worktree '.length).trim();
    const listedCanon = await realpath(listed).catch(() => listed);
    if (listedCanon === destCanon) return true;
  }
  return false;
}

async function cleanupWorktrees(
  created: CreatedWorktree[],
  runDir: string,
): Promise<CleanupResult> {
  const removedPaths: string[] = [];
  const retainedPaths: string[] = [];
  const runDirCanon = await realpath(runDir).catch(() => runDir);
  for (const item of created) {
    const existing = await lstat(item.dest).catch(() => null);
    if (!existing) {
      continue; // Already gone (e.g. a second cleanup call).
    }
    // Revalidate containment/registration immediately before acting on the
    // path — a swapped-in symlink must be retained, never followed.
    if (!(await isVerifiedWorktree(item, runDirCanon))) {
      retainedPaths.push(item.dest);
      continue;
    }
    // Retain anything dirty, unpushed, or uncertain: a worktree we cannot
    // prove clean is the operator's recovery location, never force-removed.
    let retain = false;
    const status = await gitMaybe(item.dest, ['status', '--porcelain']);
    if (status === null || status !== '') retain = true;
    if (!retain) {
      const head = await gitMaybe(item.dest, ['rev-parse', 'HEAD']);
      if (head === null) {
        retain = true;
      } else if (head !== item.revision) {
        const pushed = await gitMaybe(item.source, ['branch', '-r', '--contains', head]);
        if (pushed === null || pushed === '') retain = true;
      }
    }
    if (retain) {
      retainedPaths.push(item.dest);
      continue;
    }
    // Explicit recheck immediately before removal (state may have changed
    // during the status probes above).
    if (!(await isVerifiedWorktree(item, runDirCanon))) {
      retainedPaths.push(item.dest);
      continue;
    }
    const removed = await gitMaybe(item.source, ['worktree', 'remove', item.dest]);
    if (removed === null) {
      retainedPaths.push(item.dest);
      continue;
    }
    removedPaths.push(item.dest);
  }
  // Remove the run directory only once it is actually empty (never forced).
  await rmdir(runDir).catch(() => undefined);
  return { removedPaths, retainedPaths };
}

async function branchExists(durable: string, ref: string): Promise<boolean> {
  return gitSucceeds(durable, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
}

/**
 * Brings a reused (or re-attached) issue worktree up to date with the
 * remote without ever discarding local work: a strictly-behind branch
 * fast-forwards, a diverged or ahead one is left alone, and uncommitted
 * files are never touched. Returns a note for the agent when the local
 * branch could not simply be advanced.
 */
async function syncWorkBranch(
  plan: RepoPlan,
  dest: string,
  workBranch: string,
): Promise<string | null> {
  const remoteRef = `refs/remotes/origin/${workBranch}`;
  if (!(await branchExists(dest, remoteRef))) return null;
  const local = await gitMaybe(dest, ['rev-parse', 'HEAD']);
  const remote = await gitMaybe(dest, ['rev-parse', remoteRef]);
  if (local === null || remote === null || local === remote) return null;
  if (await gitSucceeds(dest, ['merge-base', '--is-ancestor', remote, local])) {
    return null; // Local is ahead of the remote: unpushed commits, nothing to pull.
  }
  const label = `repository ${plan.repo.id} (${plan.repo.slug})`;
  if (await gitSucceeds(dest, ['merge-base', '--is-ancestor', local, remote])) {
    if (await gitSucceeds(dest, ['merge', '--ff-only', remoteRef])) return null;
    return `${label}: local branch ${workBranch} is behind origin/${workBranch}, but fast-forwarding would overwrite uncommitted changes; it was left as is.`;
  }
  return `${label}: local branch ${workBranch} has diverged from origin/${workBranch}; it was left untouched (never reset). Reconcile it deliberately, for example by rebasing or merging origin/${workBranch}.`;
}

/**
 * Proves an existing directory is a real worktree of the durable clone,
 * strictly inside `parentCanon`; anything else is a typed block rather than
 * a directory the agent could silently corrupt.
 */
async function verifyWorktreeOfDurable(
  plan: RepoPlan,
  dest: string,
  parentCanon: string,
  label: string,
): Promise<string> {
  const id = plan.repo.id;
  const lst = await lstat(dest);
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    throw block(`${label} path ${dest} for repository ${id} is a symlink or not a directory`, id);
  }
  const destCanon = await realpath(dest);
  if (destCanon === parentCanon || !isInside(destCanon, parentCanon)) {
    throw block(`${label} path ${dest} for repository ${id} escapes its parent directory`, id);
  }
  const toplevel = await gitMaybe(destCanon, ['rev-parse', '--show-toplevel']);
  const toplevelCanon = toplevel === null ? null : await realpath(toplevel).catch(() => toplevel);
  if (toplevelCanon !== destCanon) {
    throw block(`${label} path ${destCanon} for repository ${id} is not a git worktree root`, id);
  }
  const commonDir = await gitMaybe(destCanon, ['rev-parse', '--git-common-dir']);
  const commonCanon =
    commonDir === null ? null : await realpath(resolve(destCanon, commonDir)).catch(() => null);
  const durableGit = await realpath(join(plan.durable, '.git')).catch(() => null);
  if (commonCanon === null || durableGit === null || commonCanon !== durableGit) {
    throw block(
      `${label} path ${destCanon} for repository ${id} is not a worktree of the durable clone ${plan.durable}`,
      id,
    );
  }
  return destCanon;
}

/** An existing issue worktree must also be on the expected branch before reuse. */
async function verifyReusableWorktree(
  plan: RepoPlan,
  dest: string,
  issueDirCanon: string,
  workBranch: string,
): Promise<string> {
  const destCanon = await verifyWorktreeOfDurable(plan, dest, issueDirCanon, 'issue workspace');
  const current = await gitMaybe(destCanon, ['branch', '--show-current']);
  if (current !== workBranch) {
    throw block(
      `issue workspace ${destCanon} for repository ${plan.repo.id} is on ${current === null || current === '' ? 'a detached HEAD' : `branch "${current}"`}, expected "${workBranch}"; check out ${workBranch} there or remove the directory, then retry`,
      plan.repo.id,
    );
  }
  return destCanon;
}

/**
 * The delivered head of a review: already in the durable clone when the
 * implementer's worktree produced it, otherwise fetched like any base SHA.
 */
async function resolveReviewRevision(plan: RepoPlan): Promise<string> {
  const sha = plan.repo.baseSha?.trim() ?? null;
  if (sha !== null && HEX_SHA_PATTERN.test(sha)) {
    const have = await gitMaybe(plan.durable, ['rev-parse', '--verify', `${sha}^{commit}`]);
    if (have !== null && have !== '') return have;
  }
  return resolveStartRevision(plan, undefined);
}

/**
 * The merge commit a QA run tests. Squash merges are not in the durable
 * clone until the next fetch, so fetch the remote before giving up.
 */
async function resolveQaRevision(plan: RepoPlan): Promise<string> {
  const id = plan.repo.id;
  const sha = plan.repo.baseSha?.trim() ?? '';
  if (!HEX_SHA_PATTERN.test(sha)) {
    throw block(`QA merge commit for repository ${id} is missing or not a commit SHA`, id);
  }
  const lookup = () => gitMaybe(plan.durable, ['rev-parse', '--verify', `${sha}^{commit}`]);
  let have = await lookup();
  if (have === null || have === '') {
    try {
      await git(plan.durable, ['fetch', '--no-tags', 'origin']);
    } catch (err) {
      throw block(
        `cannot fetch origin for repository ${id} to find merge commit ${sha}: ${errorText(err)}`,
        id,
      );
    }
    have = await lookup();
  }
  if (have === null || have === '') {
    throw block(`merge commit ${sha} for repository ${id} is not on the remote`, id);
  }
  return have;
}

/**
 * Re-points the runner-owned review or QA checkout at its revision. The
 * checkout is detached and read-only by contract, so after proving it is
 * clean a plain detached checkout is safe; a dirty tree is never reset or
 * stashed.
 */
async function provisionDetachedCheckout(
  plan: RepoPlan,
  dest: string,
  parentCanon: string,
  checkoutKind: 'review' | 'qa',
): Promise<string> {
  const id = plan.repo.id;
  const label = `${checkoutKind} checkout`;
  const revision =
    checkoutKind === 'qa' ? await resolveQaRevision(plan) : await resolveReviewRevision(plan);
  plan.revision = revision;
  const exists = await lstat(dest).catch(() => null);
  if (exists) {
    const canon = await verifyWorktreeOfDurable(plan, dest, parentCanon, label);
    const status = await gitMaybe(canon, ['status', '--porcelain']);
    if (status === null || status !== '') {
      throw block(
        `${label} ${canon} for repository ${id} has uncommitted changes; the runner never resets it. Clean or remove that directory, then retry`,
        id,
      );
    }
    try {
      await git(canon, ['checkout', '--detach', revision]);
    } catch (err) {
      throw block(
        `failed to check out ${revision} in the ${label} ${canon} for repository ${id}: ${errorText(err)}`,
        id,
      );
    }
    return canon;
  }
  await gitMaybe(plan.durable, ['worktree', 'prune']);
  try {
    await git(plan.durable, ['worktree', 'add', '--detach', dest, revision]);
  } catch (err) {
    await rm(dest, { recursive: true, force: true }).catch(() => undefined);
    await gitMaybe(plan.durable, ['worktree', 'prune']);
    throw block(
      `failed to create the ${label} for repository ${id} from ${plan.durable}: ${errorText(err)}`,
      id,
    );
  }
  return realpath(dest);
}

async function createIssueWorktree(
  plan: RepoPlan,
  dest: string,
  workBranch: string,
  resumeSha: string | undefined,
): Promise<void> {
  const id = plan.repo.id;
  // A leftover registration for a deleted directory would make git refuse
  // to reuse the branch; pruning only drops records of missing directories.
  await gitMaybe(plan.durable, ['worktree', 'prune']);
  let args: string[];
  if (await branchExists(plan.durable, `refs/heads/${workBranch}`)) {
    args = ['worktree', 'add', dest, workBranch];
  } else if (await branchExists(plan.durable, `refs/remotes/origin/${workBranch}`)) {
    args = ['worktree', 'add', '-b', workBranch, dest, `origin/${workBranch}`];
  } else {
    plan.revision = await resolveStartRevision(plan, resumeSha);
    args = ['worktree', 'add', '-b', workBranch, dest, plan.revision];
  }
  try {
    await git(plan.durable, args);
  } catch (err) {
    await rm(dest, { recursive: true, force: true }).catch(() => undefined);
    await gitMaybe(plan.durable, ['worktree', 'prune']);
    throw block(
      `failed to create the ${workBranch} worktree for repository ${id} from ${plan.durable}: ${errorText(err)}`,
      id,
    );
  }
}

export async function prepareWorkspace(
  work: ManagedWork,
  mappings: RunnerRepositoryMapping[],
  options: PrepareWorkspaceOptions = {},
): Promise<PreparedWorkspace> {
  if (!Number.isInteger(work.runId) || work.runId < 1) {
    throw block(`managed work runId must be a positive integer (got ${String(work.runId)})`);
  }
  if (!ISSUE_KEY_PATTERN.test(work.issueKey)) {
    throw block(`managed work issueKey "${work.issueKey}" is not a safe branch/directory component`);
  }
  const homeDir = options.homeDir ?? homedir();
  const cwdBase = options.cwd ?? process.cwd();
  const rootInput = options.root?.trim();
  if (!rootInput) {
    throw block(
      'no managed workspace root configured: set RUNNER_MANAGED_WORKSPACE_ROOT to a dedicated local directory for managed workspaces',
    );
  }
  const rootRaw = expandHome(rootInput, homeDir);
  const rootAbs = isAbsolute(rootRaw) ? rootRaw : resolve(cwdBase, rootRaw);
  await mkdir(rootAbs, { recursive: true });
  const root = await realpath(rootAbs);

  const projectSlug = options.projectSlug?.trim();
  if (!projectSlug) {
    throw block('managed work carries no projectSlug; the server always sends one, so refusing to guess a workspace location');
  }
  if (!isSafeProjectSlug(projectSlug)) {
    throw block(`managed work projectSlug "${projectSlug}" is not a safe directory component`);
  }
  const workBranch = options.workBranch ?? null;
  if (workBranch !== null && !isSafeWorkBranch(workBranch)) {
    throw block(`work branch "${workBranch}" is not a safe git ref component`);
  }

  const sourceIssueKey = options.sourceIssueKey?.trim() || null;
  if (sourceIssueKey !== null && !ISSUE_KEY_PATTERN.test(sourceIssueKey)) {
    throw block(`review source issue key "${sourceIssueKey}" is not a safe directory component`);
  }
  const reviewMode = workBranch === null && sourceIssueKey !== null;
  const checkoutKind = options.checkoutKind ?? 'review';
  const checkoutDirName = checkoutKind === 'qa' ? '.qa' : '.review';

  // --- Validate the mapping allowlist against the work scope ---------------
  const mappingById = new Map<number, RunnerRepositoryMapping>();
  for (const mapping of mappings) {
    if (!Number.isInteger(mapping.id) || mapping.id < 1) {
      throw block(
        `RUNNER_REPOSITORIES mapping id must be a positive integer (got ${String(mapping.id)})`,
        typeof mapping.id === 'number' ? mapping.id : undefined,
      );
    }
    if (mappingById.has(mapping.id)) {
      throw block(`duplicate RUNNER_REPOSITORIES mapping for repository id ${mapping.id}`, mapping.id);
    }
    mappingById.set(mapping.id, mapping);
  }
  const seenRepoIds = new Set<number>();
  for (const repo of work.repositories) {
    if (!Number.isInteger(repo.id) || repo.id < 1) {
      throw block(
        `work repository id must be a positive integer (got ${String(repo.id)})`,
        typeof repo.id === 'number' ? repo.id : undefined,
      );
    }
    if (seenRepoIds.has(repo.id)) {
      throw block(`work for run ${work.runId} lists repository ${repo.id} twice`, repo.id);
    }
    seenRepoIds.add(repo.id);
  }

  const resumeById = new Map((options.resume ?? []).map((r) => [r.repositoryId, r.sha]));
  const sortedRepos = [...work.repositories].sort((a, b) => a.id - b.id);
  const sources: string[] = [];
  const plans: RepoPlan[] = [];

  for (const repo of sortedRepos) {
    const mapping = mappingById.get(repo.id);
    if (!mapping) {
      throw block(
        `no RUNNER_REPOSITORIES mapping for repository ${repo.id} (${repo.slug}); add one locally before retrying — the runner never guesses a checkout from the display name or a server folder`,
        repo.id,
      );
    }
    let source: string | undefined;
    if (mapping.path !== undefined) {
      const expanded = expandHome(mapping.path.trim(), homeDir);
      const abs = isAbsolute(expanded) ? expanded : resolve(cwdBase, expanded);
      try {
        source = await realpath(abs);
      } catch {
        throw block(`mapped checkout for repository ${repo.id} does not exist at ${abs}`, repo.id);
      }
      const info = await stat(source).catch(() => null);
      if (!info?.isDirectory()) {
        throw block(`mapped checkout for repository ${repo.id} at ${source} is not a directory`, repo.id);
      }
      if (isInside(source, root)) {
        throw block(
          `mapped checkout for repository ${repo.id} at ${source} is inside the managed workspace root; map a primary checkout instead`,
          repo.id,
        );
      }
      // Bidirectional: a managed root inside (or equal to) a source checkout
      // would let workspaces land in the operator's working tree, and
      // source-overlap checks below could not see the nesting (both canonical).
      if (isInside(root, source)) {
        throw block(
          `managed workspace root ${root} is inside the mapped checkout for repository ${repo.id} at ${source}; configure a dedicated root outside every mapped checkout`,
          repo.id,
        );
      }
      for (const other of sources) {
        if (isInside(source, other) || isInside(other, source)) {
          throw block(
            `mapped checkouts for this run overlap (${source} vs ${other}); destinations must be non-overlapping`,
            repo.id,
          );
        }
      }
      sources.push(source);

      // Git identity: the mapped path must be a checkout top level whose
      // origin is the expected remote. This is what makes it *this* repo.
      const toplevel = await gitMaybe(source, ['rev-parse', '--show-toplevel']);
      if (toplevel === null) {
        throw block(`mapped checkout for repository ${repo.id} at ${source} is not a git working tree`, repo.id);
      }
      const toplevelCanon = await realpath(toplevel).catch(() => toplevel);
      if (toplevelCanon !== source) {
        throw block(
          `mapped checkout for repository ${repo.id} resolves to ${toplevelCanon}, not ${source}; it is not the expected checkout top level`,
          repo.id,
        );
      }
      const bare = await gitMaybe(source, ['rev-parse', '--is-bare-repository']);
      if (bare !== 'false') {
        throw block(`mapped checkout for repository ${repo.id} at ${source} is a bare repository; map a working-tree checkout`, repo.id);
      }
      const origin = await gitMaybe(source, ['remote', 'get-url', 'origin']);
      if (origin === null || origin === '') {
        throw block(
          `repository ${repo.id} checkout at ${source} has no origin remote, so its remote-tracking default branch cannot be verified; run a local sync (git fetch/pull against the expected remote) before retrying`,
          repo.id,
        );
      }
      if (normalizeRemote(origin) !== normalizeRemote(mapping.expectedRemote)) {
        throw block(
          `repository ${repo.id} checkout at ${source} has remote origin "${origin}", expected "${mapping.expectedRemote}"; refusing to provision the wrong repository (remote identity mismatch)`,
          repo.id,
        );
      }
    }
    const plan: RepoPlan = {
      repo,
      ...(source !== undefined ? { mappedSource: source } : {}),
      expectedRemote: mapping.expectedRemote,
      durable: '',
      revision: '',
    };
    validateBaseSpec(plan, resumeById.has(repo.id));
    plans.push(plan);
  }

  const seenDurable = new Map<string, number>();
  for (const plan of plans) {
    const name = durableRepoDirName(plan.repo);
    const prior = seenDurable.get(name);
    if (prior !== undefined) {
      throw block(
        `repositories ${prior} and ${plan.repo.id} resolve to the same durable clone directory "${name}"`,
        plan.repo.id,
      );
    }
    seenDurable.set(name, plan.repo.id);
  }

  // --- Directories: prove each durable component stays inside the root ------
  // before mkdir, so a symlink at `projects` or `projects/<slug>` can never
  // create directories at its target (including an operator checkout).
  const projectsRoot = await ensureContainedDir(join(root, 'projects'), root, 'projects directory');
  const projectRoot = await ensureContainedDir(join(projectsRoot, projectSlug), root, 'project directory');
  const reposDir = await ensureContainedDir(join(projectRoot, 'repos'), root, 'project repos directory');
  const issueMode = workBranch !== null;
  const parentDir = await ensureContainedDir(
    join(projectRoot, issueMode || reviewMode ? 'issues' : 'runs'),
    root,
    issueMode || reviewMode ? 'project issues directory' : 'project runs directory',
  );
  let workDir: string;
  if (reviewMode) {
    const sourceDir = await ensureContainedDir(
      join(parentDir, sourceIssueKey as string),
      root,
      'source issue directory',
    );
    workDir = join(sourceDir, checkoutDirName);
    await ensureContainedDir(workDir, root, `${checkoutKind} checkout directory`);
  } else if (issueMode) {
    workDir = join(parentDir, work.issueKey);
    // Reused across attempts, so an existing directory is expected.
    await ensureContainedDir(workDir, root, 'issue workspace directory');
  } else {
    workDir = join(parentDir, `${work.issueKey}-r${work.runId}`);
    const existing = await lstat(workDir).catch(() => null);
    if (existing?.isSymbolicLink()) {
      throw block(`run directory ${workDir} is a symlink escaping the managed root; refusing to use it`);
    }
    if (existing) {
      throw block(`run directory ${workDir} already exists; one run gets exactly one workspace, never a shared one`);
    }
  }

  // --- Create or reuse worktrees under creation guards ----------------------
  const guardKeys = [...new Set(plans.map((plan) => join(reposDir, durableRepoDirName(plan.repo))))].sort();
  const releases: Array<() => void> = [];
  const created: CreatedWorktree[] = [];
  const pathsByRepositoryId: Record<number, string> = {};
  const notes: string[] = [];
  let workDirCanon = '';
  let researchDir: string | undefined;
  try {
    for (const key of guardKeys) releases.push(await acquireGuard(key));
    for (const plan of plans) {
      plan.durable = await ensureDurableClone(
        plan.mappedSource,
        join(reposDir, durableRepoDirName(plan.repo)),
        plan.expectedRemote,
        root,
        plan.repo.id,
      );
    }

    if (issueMode) {
      workDirCanon = await realpath(workDir);
      for (const plan of plans) {
        const dest = join(workDirCanon, durableRepoDirName(plan.repo));
        const exists = await lstat(dest).catch(() => null);
        let fetchError: string | null = null;
        try {
          // Pruning drops remote-tracking refs inherited from the operator
          // checkout that the real remote does not have.
          await git(plan.durable, ['fetch', '--no-tags', '--prune', 'origin']);
        } catch (err) {
          fetchError = errorText(err);
        }
        if (exists) {
          // Resume in place: the worktree keeps its uncommitted files, and an
          // unreachable remote must not stop a retry that needs no network.
          const canon = await verifyReusableWorktree(plan, dest, workDirCanon, workBranch);
          if (fetchError !== null) {
            notes.push(
              `repository ${plan.repo.id} (${plan.repo.slug}): git fetch origin failed, so the remote state of ${workBranch} is unverified.`,
            );
          }
          const note = await syncWorkBranch(plan, canon, workBranch);
          if (note !== null) notes.push(note);
          pathsByRepositoryId[plan.repo.id] = canon;
        } else {
          if (fetchError !== null) {
            throw block(
              `cannot fetch origin for repository ${plan.repo.id} before creating ${workBranch}: ${fetchError}`,
              plan.repo.id,
            );
          }
          await createIssueWorktree(plan, dest, workBranch, resumeById.get(plan.repo.id));
          const canon = await realpath(dest);
          const note = await syncWorkBranch(plan, canon, workBranch);
          if (note !== null) notes.push(note);
          pathsByRepositoryId[plan.repo.id] = canon;
        }
      }
      if (plans.length === 0) {
        researchDir = join(workDirCanon, 'research');
        await mkdir(researchDir, { recursive: true });
      }
    } else if (reviewMode) {
      workDirCanon = await realpath(workDir);
      for (const plan of plans) {
        pathsByRepositoryId[plan.repo.id] = await provisionDetachedCheckout(
          plan,
          join(workDirCanon, durableRepoDirName(plan.repo)),
          workDirCanon,
          checkoutKind,
        );
      }
      if (plans.length === 0) {
        researchDir = join(workDirCanon, 'research');
        await mkdir(researchDir, { recursive: true });
      }
    } else {
      // Resolve every immutable revision before creating any worktree.
      for (const plan of plans) {
        plan.revision = await resolveStartRevision(plan, resumeById.get(plan.repo.id));
      }
      await mkdir(workDir);
      workDirCanon = await realpath(workDir);
      if (!isInside(workDirCanon, root) || workDirCanon === root) {
        throw block(`run directory ${workDir} escapes the managed root ${root}; refusing to continue`);
      }
      for (const plan of plans) {
        const dest = join(workDir, durableRepoDirName(plan.repo));
        // Candidate recorded BEFORE the call, so any residue it leaves behind
        // (partial directory) is owned and reported.
        const candidate: CreatedWorktree = {
          repositoryId: plan.repo.id,
          source: plan.durable,
          dest,
          revision: plan.revision,
        };
        // Recheck immediately before `worktree add`: the run dir must not
        // have been swapped for a symlink and the destination must be free.
        const runDirStat = await lstat(workDir).catch(() => null);
        const runDirNow = await realpath(workDir).catch(() => null);
        const destStat = await lstat(dest).catch(() => null);
        let failure: string | null = null;
        if (!runDirStat || runDirStat.isSymbolicLink() || runDirNow !== workDirCanon) {
          failure = `run directory ${workDir} changed during provisioning (symlink or moved); refusing to create repository ${plan.repo.id} worktree`;
        } else if (destStat !== null) {
          failure = `destination ${dest} for repository ${plan.repo.id} already exists; refusing to create a worktree over it`;
        } else {
          try {
            await git(plan.durable, ['worktree', 'add', '--detach', dest, plan.revision]);
          } catch (err) {
            failure = `failed to create worktree for repository ${plan.repo.id} from ${plan.durable}: ${errorText(err)}`;
          }
        }
        if (failure !== null) {
          // Unwind this attempt's earlier worktrees and report the failed
          // candidate's partial directory, never leaving silent residue.
          const report = await cleanupWorktrees(created, workDir);
          const retainedPaths = [...report.retainedPaths];
          if (await lstat(dest).then(() => true, () => false)) retainedPaths.push(dest);
          throw new WorkspaceSetupError(failure, {
            repositoryId: plan.repo.id,
            removedPaths: report.removedPaths,
            retainedPaths,
          });
        }
        created.push(candidate);
        pathsByRepositoryId[plan.repo.id] = dest;
      }
      if (plans.length === 0) {
        researchDir = join(workDir, 'research');
        await mkdir(researchDir);
      }
    }
  } finally {
    for (const release of releases.reverse()) release();
  }

  const revisions: Record<number, string> = {};
  for (const plan of plans) {
    revisions[plan.repo.id] = await git(pathsByRepositoryId[plan.repo.id]!, ['rev-parse', 'HEAD']);
  }
  const cwd =
    plans.length === 0
      ? (researchDir as string)
      : plans.length === 1
        ? pathsByRepositoryId[plans[0]!.repo.id]!
        : workDirCanon;

  let cleanedUp = false;
  return {
    cwd,
    dir: workDirCanon,
    pathsByRepositoryId,
    revisions,
    persistent: issueMode || reviewMode,
    notes,
    async cleanup(): Promise<CleanupResult> {
      if (cleanedUp) return { removedPaths: [], retainedPaths: [] };
      cleanedUp = true;
      // The issue workspace and the review checkout are reused by the next run.
      if (issueMode || reviewMode) return { removedPaths: [], retainedPaths: [] };
      if (plans.length === 0) {
        const entries = await readdir(cwd).catch(() => null);
        if (entries === null) return { removedPaths: [], retainedPaths: [] };
        if (entries.length > 0) {
          return { removedPaths: [], retainedPaths: [cwd] };
        }
        await rmdir(cwd).catch(() => undefined);
        await rmdir(workDir).catch(() => undefined);
        return { removedPaths: [cwd], retainedPaths: [] };
      }
      return cleanupWorktrees(created, workDir);
    },
  };
}

const DEPLOY_FETCH_TIMEOUT_MS = 60_000;
const DEPLOY_CLONE_TIMEOUT_MS = 5 * 60_000;
const DEPLOY_GIT_RETRY_MS = 60_000;

export interface DeployedCommitCheckOptions {
  repositories: readonly ManagedWorkRepository[];
  /** Merge commit per repository; containing any one of them counts. */
  targets: ReadonlyArray<{ repositoryId: number; sha: string }>;
  mappings: readonly RunnerRepositoryMapping[];
  root?: string;
  homeDir?: string;
  cwd?: string;
  projectSlug?: string;
  /** Aborts an in-flight clone or fetch when the run is lost. */
  signal?: AbortSignal;
  now?: () => number;
}

/**
 * Answers whether the commit a deployed app reports is a descendant of a
 * merge commit, using the runner's durable clones. `observed` comes from an
 * untrusted HTTP response: only hex reaches git, and it must resolve to the
 * object it abbreviates, never to a ref that happens to be named like one.
 * Anything unproven is `false`.
 */
export function createDeployedCommitCheck(
  options: DeployedCommitCheckOptions,
): (observed: string) => Promise<boolean> {
  const now = options.now ?? Date.now;
  const clones = new Map<number, string>();
  const fetched = new Set<string>();
  const retryAt = new Map<number, number>();

  const bounded = (ms: number): AbortSignal =>
    options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(ms)])
      : AbortSignal.timeout(ms);

  async function openClone(repo: ManagedWorkRepository): Promise<string | null> {
    const mapping = options.mappings.find((m) => m.id === repo.id);
    const rootInput = options.root?.trim();
    const projectSlug = options.projectSlug?.trim() ?? '';
    if (!mapping || !rootInput || !isSafeProjectSlug(projectSlug)) return null;
    const homeDir = options.homeDir ?? homedir();
    const cwdBase = options.cwd ?? process.cwd();
    const absolute = (path: string): string => resolve(cwdBase, expandHome(path, homeDir));
    await mkdir(absolute(rootInput), { recursive: true });
    const root = await realpath(absolute(rootInput));
    // As in provisioning: never create directories inside an operator checkout.
    for (const other of options.mappings) {
      if (other.path === undefined) continue;
      const source = await realpath(absolute(other.path.trim())).catch(() => null);
      if (source !== null && isInside(root, source)) return null;
    }
    const projects = await ensureContainedDir(join(root, 'projects'), root, 'projects directory');
    const project = await ensureContainedDir(join(projects, projectSlug), root, 'project directory');
    const repos = await ensureContainedDir(join(project, 'repos'), root, 'project repos directory');
    const dest = join(repos, durableRepoDirName(repo));
    const release = await acquireGuard(dest);
    try {
      return await ensureDurableClone(
        undefined,
        dest,
        mapping.expectedRemote,
        root,
        repo.id,
        bounded(DEPLOY_CLONE_TIMEOUT_MS),
      );
    } finally {
      release();
    }
  }

  async function resolveObserved(clone: string, observed: string): Promise<string | null> {
    const full = await gitMaybe(clone, ['rev-parse', '--verify', '--quiet', `${observed}^{commit}`]);
    return full !== null && full.toLowerCase().startsWith(observed.toLowerCase()) ? full : null;
  }

  async function contains(
    repo: ManagedWorkRepository,
    target: string,
    observed: string,
  ): Promise<boolean> {
    if (now() < (retryAt.get(repo.id) ?? 0)) return false;
    try {
      let clone = clones.get(repo.id);
      if (clone === undefined) {
        const opened = await openClone(repo);
        if (opened === null) return false;
        clones.set(repo.id, opened);
        clone = opened;
      }
      let full = await resolveObserved(clone, observed);
      const fetchKey = `${repo.id}:${observed.toLowerCase()}`;
      if (full === null && !fetched.has(fetchKey)) {
        const release = await acquireGuard(clone);
        try {
          await git(clone, ['fetch', '--no-tags', 'origin'], bounded(DEPLOY_FETCH_TIMEOUT_MS));
        } finally {
          release();
        }
        fetched.add(fetchKey);
        full = await resolveObserved(clone, observed);
      }
      return (
        full !== null &&
        (await gitSucceeds(clone, ['merge-base', '--is-ancestor', target, full]))
      );
    } catch {
      retryAt.set(repo.id, now() + DEPLOY_GIT_RETRY_MS);
      return false;
    }
  }

  return async (observed) => {
    if (!HEX_SHA_PATTERN.test(observed)) return false;
    for (const { repositoryId, sha } of options.targets) {
      if (options.signal?.aborted) return false;
      const repo = options.repositories.find((r) => r.id === repositoryId);
      if (repo === undefined || !HEX_SHA_PATTERN.test(sha)) continue;
      if (await contains(repo, sha, observed)) return true;
    }
    return false;
  };
}

export interface CleanupIssueWorkspaceOptions {
  root?: string;
  homeDir?: string;
  cwd?: string;
  projectSlug: string;
  issueKey: string;
  /**
   * `review` limits the sweep to the issue's `.review/` checkouts, for the
   * runner that ran the review: it may not run the QA that removes the whole
   * tree, and the issue's branch worktrees may still be in use on this host.
   */
  only?: 'review';
}

/**
 * Removes a finished issue's whole workspace tree
 * (`issues/<issueKey>/`: the branch worktrees, `.review/` and `.qa/`
 * checkouts, and runner-owned `.skills` and `.attachments`). Never forced: a worktree is
 * removed only when it is a verified worktree of a durable clone under this
 * managed root, its tree is clean, and its HEAD is contained in a remote
 * ref (pushed or merged). Everything else is retained and reported, and the
 * tree is left in place around it.
 */
export async function cleanupIssueWorkspace(
  options: CleanupIssueWorkspaceOptions,
): Promise<CleanupResult> {
  const result: CleanupResult = { removedPaths: [], retainedPaths: [] };
  const rootInput = options.root?.trim();
  if (!rootInput) return result;
  if (!isSafeProjectSlug(options.projectSlug) || !ISSUE_KEY_PATTERN.test(options.issueKey)) {
    return result;
  }
  const homeDir = options.homeDir ?? homedir();
  const rootRaw = expandHome(rootInput, homeDir);
  const rootAbs = isAbsolute(rootRaw) ? rootRaw : resolve(options.cwd ?? process.cwd(), rootRaw);
  const root = await realpath(rootAbs).catch(() => null);
  if (root === null) return result;

  const projectDir = join(root, 'projects', options.projectSlug);
  const issueDir = join(projectDir, 'issues', options.issueKey);
  const issueLst = await lstat(issueDir).catch(() => null);
  if (!issueLst) return result;
  if (issueLst.isSymbolicLink() || !issueLst.isDirectory()) {
    result.retainedPaths.push(issueDir);
    return result;
  }
  const issueCanon = await realpath(issueDir);
  const reposDir = await realpath(join(projectDir, 'repos')).catch(() => null);
  if (reposDir === null || !isInside(issueCanon, root) || issueCanon === root) {
    result.retainedPaths.push(issueDir);
    return result;
  }

  const worktreeDirs: string[] = [];
  const extras: string[] = [];
  const reviewOnly = options.only === 'review';
  if (reviewOnly) {
    const reviewLst = await lstat(join(issueCanon, '.review')).catch(() => null);
    if (reviewLst === null) return result;
    if (reviewLst.isSymbolicLink() || !reviewLst.isDirectory()) {
      result.retainedPaths.push(join(issueCanon, '.review'));
      return result;
    }
  }
  const groups = reviewOnly
    ? [join(issueCanon, '.review')]
    : [issueCanon, join(issueCanon, '.review'), join(issueCanon, '.qa')];
  for (const group of groups) {
    const entries = await readdir(group, { withFileTypes: true }).catch(() => null);
    if (entries === null) continue;
    for (const entry of entries) {
      const path = join(group, entry.name);
      const owned =
        group === issueCanon
          ? ['.review', '.qa', '.skills', '.attachments', 'research']
          : ['.skills', '.attachments'];
      if (owned.includes(entry.name)) continue;
      const gitFile = await lstat(join(path, '.git')).catch(() => null);
      if (entry.isDirectory() && gitFile?.isFile()) worktreeDirs.push(path);
      else extras.push(path);
    }
  }

  const fetched = new Set<string>();
  for (const dest of worktreeDirs) {
    const common = await gitMaybe(dest, ['rev-parse', '--git-common-dir']);
    const durable = common === null || common === '' ? null : dirname(resolve(dest, common));
    const durableCanon = durable === null ? null : await realpath(durable).catch(() => null);
    if (durableCanon === null || !isInside(durableCanon, reposDir) || durableCanon === reposDir) {
      result.retainedPaths.push(dest);
      continue;
    }
    if (!fetched.has(durableCanon)) {
      fetched.add(durableCanon);
      await gitMaybe(durableCanon, ['fetch', '--no-tags', 'origin']);
    }
    const status = await gitMaybe(dest, ['status', '--porcelain']);
    const head = await gitMaybe(dest, ['rev-parse', 'HEAD']);
    const remotes = head === null ? null : await gitMaybe(durableCanon, ['branch', '-r', '--contains', head]);
    if (status === null || status !== '' || remotes === null || remotes === '') {
      result.retainedPaths.push(dest);
      continue;
    }
    if ((await gitMaybe(durableCanon, ['worktree', 'remove', dest])) === null) {
      result.retainedPaths.push(dest);
      continue;
    }
    result.removedPaths.push(dest);
  }
  result.retainedPaths.push(...extras);

  if (result.retainedPaths.length === 0 && reviewOnly) {
    for (const leftover of [join(issueCanon, '.review', '.skills'), join(issueCanon, '.review', '.attachments')]) {
      const lst = await lstat(leftover).catch(() => null);
      if (lst && !lst.isSymbolicLink() && lst.isDirectory()) {
        await rm(leftover, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    await rmdir(join(issueCanon, '.review')).catch(() => undefined);
    await rmdir(issueCanon).catch(() => undefined);
  } else if (result.retainedPaths.length === 0) {
    for (const leftover of [
      join(issueCanon, '.skills'),
      join(issueCanon, '.attachments'),
      join(issueCanon, '.review', '.skills'),
      join(issueCanon, '.review', '.attachments'),
      join(issueCanon, '.qa', '.skills'),
      join(issueCanon, '.qa', '.attachments'),
    ]) {
      const lst = await lstat(leftover).catch(() => null);
      if (lst && !lst.isSymbolicLink() && lst.isDirectory()) {
        await rm(leftover, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    await rmdir(join(issueCanon, 'research')).catch(() => undefined);
    await rmdir(join(issueCanon, '.review')).catch(() => undefined);
    await rmdir(join(issueCanon, '.qa')).catch(() => undefined);
    await rmdir(issueCanon).catch(() => undefined);
  }
  return result;
}
