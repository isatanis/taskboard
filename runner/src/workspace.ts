import { execFile } from 'node:child_process';
import { copyFile, cp, lstat, mkdir, readdir, realpath, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { RunnerRepositoryMapping } from './config.js';
import { expandHome, slugifyRepoName } from './prompt.js';

/**
 * Managed workspace provisioning (Taskboard packet 3B).
 *
 * One run = one isolated directory under a dedicated local root, with one
 * `git worktree` per repository created from an immutable recorded
 * revision. The operator's primary checkout is never checked out, switched,
 * or cleaned: provisioning only reads it. When `projectSlug` is set, a
 * durable clone under `projects/<slug>/repos/<repoSlug>/` is the worktree
 * fetch source; otherwise worktrees are added from the mapped checkout.
 * Worktrees isolate files, **not** OS permissions — the agent still runs
 * with the operator's ordinary user rights.
 *
 * Identity comes from the local allowlist (`RUNNER_REPOSITORIES`: server
 * repository id → checkout path + expected `origin`), never from a display
 * name and never from a server-supplied folder. A missing mapping, a wrong
 * remote, an unknown SHA, or unverifiable remote state is a typed setup
 * block raised before any child process could start.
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
  /** Handoff commit recorded by the previous attempt. */
  sha: string;
  /** Previous attempt's run branch, when the handoff named one. */
  branch?: string;
  /**
   * Retained worktree of the previous attempt, when its work was never
   * saved anywhere else. An unreadable retained worktree holds
   * provisioning; leftover files are copied into the retry when the
   * previous run directory is still present.
   */
  previousWorktreePath?: string;
}

export interface PrepareWorkspaceOptions {
  /** Dedicated managed root; defaults to `RUNNER_MANAGED_WORKSPACE_ROOT` callers pass through. */
  root?: string;
  homeDir?: string;
  cwd?: string;
  resume?: ResumeRef[];
  /**
   * Detached, branch-less provisioning (7C review runs): each
   * repository is checked out detached at its exact revision and the
   * runner creates/deletes no branch. The checkout is a normal
   * working tree (not an immutable filesystem) — this is provisioning
   * discipline, not a write barrier against a same-user child.
   */
  readOnly?: boolean;
  /**
   * When set, the run directory is
   * `<root>/projects/<projectSlug>/runs/<issueKey>-r<runId>/`.
   * Absent keeps the legacy `run-<runId>-<issueKey>` layout.
   */
  projectSlug?: string;
}

export interface CleanupResult {
  removedPaths: string[];
  /** Worktree directories deliberately kept (dirty, unpushed, or uncertain). */
  retainedPaths: string[];
}

export interface PreparedWorkspace {
  /** Spawn directory: the single worktree, the run directory, or the empty research dir. */
  cwd: string;
  pathsByRepositoryId: Record<number, string>;
  /** Recorded immutable revision per repository id. */
  revisions: Record<number, string>;
  /** True when this run inherited files or commits from a retained previous attempt. */
  continuedFromPrevious?: boolean;
  cleanup(): Promise<CleanupResult>;
}

export type WorkspaceSetupErrorCode = 'WORKSPACE_SETUP_BLOCKED' | 'WORKSPACE_HELD';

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
      code?: WorkspaceSetupErrorCode;
      repositoryId?: number;
      removedPaths?: string[];
      retainedPaths?: string[];
    } = {},
  ) {
    super(message);
    this.name = 'WorkspaceSetupError';
    this.code = init.code ?? 'WORKSPACE_SETUP_BLOCKED';
    this.repositoryId = init.repositoryId;
    this.removedPaths = init.removedPaths ?? [];
    this.retainedPaths = init.retainedPaths ?? [];
  }
}

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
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

/** Trailing-slash / `.git` differences must not read as a different remote. */
function normalizeRemote(remote: string): string {
  let value = remote.trim();
  value = value.replace(/\/+$/, '');
  if (value.toLowerCase().endsWith('.git')) value = value.slice(0, -4);
  return value.replace(/\/+$/, '');
}

function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent + sep);
}

/**
 * Per-repository creation guards, acquired in sorted canonical-path order
 * so concurrent runs in the same runner process serialize worktree creation
 * per source checkout without deadlocking on multi-repo runs. Guards cover
 * creation only — two runs still work in parallel once provisioned.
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
  /** Operator checkout used for identity. Worktrees are added from `source`. */
  mappedSource: string;
  expectedRemote: string;
  source: string;
  revision: string;
  resumeBranch?: string;
}

interface CreatedWorktree {
  repositoryId: number;
  source: string;
  dest: string;
  branch: string;
  revision: string;
}

const ISSUE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
export const PROJECT_SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const HEX_SHA_PATTERN = /^[0-9a-f]{4,64}$/i;

export function isSafeProjectSlug(slug: string): boolean {
  return PROJECT_SLUG_PATTERN.test(slug);
}

function block(message: string, repositoryId?: number): WorkspaceSetupError {
  return new WorkspaceSetupError(message, { repositoryId });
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
  mappedSource: string,
  dest: string,
  expectedRemote: string,
  root: string,
  repositoryId: number,
): Promise<string> {
  const before = await inspectManagedDir(dest, root, 'durable repository clone');
  if (before === 'missing') {
    try {
      await git(dirname(dest), ['clone', '--no-hardlinks', mappedSource, dest]);
    } catch (err) {
      throw block(
        `failed to create durable clone for repository ${repositoryId} at ${dest}: ${err instanceof Error ? err.message : String(err)}`,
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
  mappedSource: string,
  sha: string,
): Promise<void> {
  const have = await gitMaybe(durable, ['rev-parse', '--verify', `${sha}^{commit}`]);
  if (have !== null && have !== '') return;
  await git(durable, ['fetch', '--no-tags', mappedSource, sha]);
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

/**
 * Containment revalidation for cleanup: the recorded destination must still
 * be a real directory (never a symlink) strictly inside this run's directory
 * AND still registered as a worktree of the source repository. Anything else
 * (symlink swap, moved/replaced directory, deregistered worktree) retains
 * the path instead of letting status/remove act on an unverified location.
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
    // Plain `-d` only: a branch git refuses to delete stays for the operator.
    // Read-only (detached) worktrees recorded no branch to delete.
    if (item.branch !== '') {
      await gitMaybe(item.source, ['branch', '-d', item.branch]);
    }
  }
  // Remove the run directory only once it is actually empty (never forced).
  await rmdir(runDir).catch(() => undefined);
  return { removedPaths, retainedPaths };
}

function isSafeRelativePath(rel: string): boolean {
  if (rel === '' || isAbsolute(rel)) return false;
  return !rel.split(/[\\/]/).includes('..');
}

async function containedExistingDir(path: string, root: string): Promise<string | null> {
  const lst = await lstat(path).catch(() => null);
  if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) return null;
  const canon = await realpath(path).catch(() => null);
  if (!canon || canon === root || !isInside(canon, root)) return null;
  return canon;
}

async function findPreviousRunDir(
  work: ManagedWork,
  root: string,
  runDir: string,
  projectSlug: string | undefined,
): Promise<string | null> {
  const parent = dirname(runDir);
  const parentLst = await lstat(parent).catch(() => null);
  if (!parentLst || parentLst.isSymbolicLink() || !parentLst.isDirectory()) return null;
  const parentCanon = await realpath(parent).catch(() => null);
  if (parentCanon === null || (parentCanon !== root && !isInside(parentCanon, root))) return null;
  const entries = await readdir(parentCanon).catch(() => null);
  if (entries === null) return null;
  const pattern = projectSlug
    ? new RegExp(`^${work.issueKey}-r(\\d+)$`)
    : new RegExp(`^run-(\\d+)-${work.issueKey}$`);
  let bestId = 0;
  let bestPath: string | null = null;
  for (const name of entries) {
    const match = pattern.exec(name);
    if (!match) continue;
    const id = Number(match[1]);
    if (!Number.isInteger(id) || id < 1 || id >= work.runId || id <= bestId) continue;
    const candidate = await containedExistingDir(join(parentCanon, name), root);
    if (candidate === null) continue;
    const incomplete = await lstat(join(candidate, '.carry-incomplete')).catch(() => null);
    if (incomplete) continue;
    bestId = id;
    bestPath = candidate;
  }
  return bestPath;
}

async function worktreeHasCarryableWork(prevDest: string, newHead: string): Promise<boolean> {
  const status = await gitMaybe(prevDest, ['status', '--porcelain']);
  if (status === null) return true;
  if (status !== '') return true;
  const prevHead = await gitMaybe(prevDest, ['rev-parse', 'HEAD']);
  return prevHead !== null && prevHead !== newHead;
}

async function prepareDestPath(newDest: string, rel: string): Promise<string> {
  if (!isSafeRelativePath(rel)) {
    throw new Error(`refusing to write unsafe path "${rel}" in the retry worktree`);
  }
  const destRoot = await realpath(newDest);
  const parts = rel.split(/[\\/]/).filter((part) => part !== '' && part !== '.');
  if (parts.length === 0 || parts.includes('..')) {
    throw new Error(`refusing to write unsafe path "${rel}" in the retry worktree`);
  }
  let current = destRoot;
  for (let i = 0; i < parts.length - 1; i += 1) {
    current = join(current, parts[i]!);
    const lst = await lstat(current).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return null;
      throw err;
    });
    if (lst === null) {
      await mkdir(current);
      continue;
    }
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error(`retry worktree path "${rel}" crosses a symlink or non-directory; refusing to copy`);
    }
    const canon = await realpath(current);
    if (!isInside(canon, destRoot) || canon === destRoot) {
      throw new Error(`retry worktree path "${rel}" escapes the retry worktree; refusing to copy`);
    }
  }
  return join(destRoot, ...parts);
}

async function removeDestPath(to: string): Promise<void> {
  const lst = await lstat(to).catch(() => null);
  if (!lst) return;
  // Unlink a symlink itself; never recurse through it into the target.
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    await rm(to, { force: true });
    return;
  }
  await rm(to, { recursive: true, force: true });
}

async function assertSourceParents(prevDest: string, rel: string): Promise<string> {
  const srcRoot = await realpath(prevDest);
  const parts = rel.split(/[\\/]/).filter((part) => part !== '' && part !== '.');
  if (parts.length === 0 || parts.includes('..')) {
    throw new Error(`refusing to copy unsafe path "${rel}" from the previous worktree`);
  }
  let current = srcRoot;
  for (let i = 0; i < parts.length - 1; i += 1) {
    current = join(current, parts[i]!);
    const lst = await lstat(current).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return null;
      throw err;
    });
    if (lst === null) break;
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error(`previous worktree path "${rel}" crosses a symlink or non-directory; refusing to copy`);
    }
    const canon = await realpath(current);
    if (!isInside(canon, srcRoot) || canon === srcRoot) {
      throw new Error(`previous worktree path "${rel}" escapes the previous worktree; refusing to copy`);
    }
  }
  return join(srcRoot, ...parts);
}

async function copyRelativePath(prevDest: string, newDest: string, rel: string): Promise<void> {
  if (!isSafeRelativePath(rel)) {
    throw new Error(`refusing to copy unsafe path "${rel}" from the previous worktree`);
  }
  const from = await assertSourceParents(prevDest, rel);
  const to = await prepareDestPath(newDest, rel);
  const lst = await lstat(from).catch(() => null);
  if (lst === null) {
    await removeDestPath(to);
    return;
  }
  if (lst.isSymbolicLink()) {
    throw new Error(`previous worktree path "${rel}" is a symlink; refusing to copy it`);
  }
  await removeDestPath(to);
  if (lst.isDirectory()) {
    await cp(from, to, { recursive: true, dereference: false });
    return;
  }
  await copyFile(from, to);
}

async function carryWorkingTree(prevDest: string, newDest: string): Promise<void> {
  const diff = await git(prevDest, ['diff', '--name-status', '-z', 'HEAD']);
  const parts = diff === '' ? [] : diff.split('\0').filter((part) => part !== '');
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++] ?? '';
    if (status.startsWith('R') || status.startsWith('C')) {
      const fromRel = parts[i++] ?? '';
      const toRel = parts[i++] ?? '';
      if (status.startsWith('R') && isSafeRelativePath(fromRel)) {
        await removeDestPath(await prepareDestPath(newDest, fromRel));
      }
      await copyRelativePath(prevDest, newDest, toRel);
      continue;
    }
    const rel = parts[i++] ?? '';
    if (status.startsWith('D')) {
      await removeDestPath(await prepareDestPath(newDest, rel));
      continue;
    }
    await copyRelativePath(prevDest, newDest, rel);
  }
  const untracked = await git(prevDest, ['ls-files', '--others', '--exclude-standard', '-z']);
  for (const rel of untracked === '' ? [] : untracked.split('\0').filter((part) => part !== '')) {
    await copyRelativePath(prevDest, newDest, rel);
  }
}

async function carryRepoFromPrevious(
  prevDest: string,
  newItem: CreatedWorktree,
  root: string,
): Promise<boolean> {
  const prevCanon = await containedExistingDir(prevDest, root);
  if (prevCanon === null) return false;
  const newHead = await git(newItem.dest, ['rev-parse', 'HEAD']);
  if (!(await worktreeHasCarryableWork(prevCanon, newHead))) return false;
  const prevHead = await gitMaybe(prevCanon, ['rev-parse', 'HEAD']);
  if (prevHead === null) {
    throw new WorkspaceSetupError(
      `previous work for repository ${newItem.repositoryId} is unreadable in the retained worktree at ${prevCanon}`,
      { code: 'WORKSPACE_HELD', repositoryId: newItem.repositoryId, retainedPaths: [prevCanon] },
    );
  }
  try {
    if (prevHead !== newHead) {
      await git(newItem.dest, ['fetch', '--no-tags', prevCanon, 'HEAD']);
      await git(newItem.dest, ['reset', '--hard', 'FETCH_HEAD']);
    }
    await carryWorkingTree(prevCanon, newItem.dest);
  } catch (err) {
    if (err instanceof WorkspaceSetupError) throw err;
    throw new WorkspaceSetupError(
      `previous work for repository ${newItem.repositoryId} could not be copied from ${prevCanon}: ${err instanceof Error ? err.message : String(err)}`,
      { code: 'WORKSPACE_HELD', repositoryId: newItem.repositoryId, retainedPaths: [prevCanon] },
    );
  }
  return true;
}

async function restoreProvisionedWorktree(item: CreatedWorktree): Promise<void> {
  const lst = await lstat(item.dest).catch(() => null);
  if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) return;
  await git(item.dest, ['reset', '--hard', item.revision]);
  await git(item.dest, ['clean', '-fd']);
}

async function carryResearchFromPrevious(prevRunDir: string, researchDir: string, root: string): Promise<boolean> {
  const prevResearch = await containedExistingDir(join(prevRunDir, 'research'), root);
  if (prevResearch === null) return false;
  const entries = await readdir(prevResearch);
  if (entries.length === 0) return false;
  try {
    for (const name of entries) {
      if (!isSafeRelativePath(name)) continue;
      await copyRelativePath(prevResearch, researchDir, name);
    }
  } catch (err) {
    throw new WorkspaceSetupError(
      `previous research work could not be copied from ${prevResearch}: ${err instanceof Error ? err.message : String(err)}`,
      { code: 'WORKSPACE_HELD', retainedPaths: [prevResearch] },
    );
  }
  return true;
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
      'no managed workspace root configured: set RUNNER_MANAGED_WORKSPACE_ROOT to a dedicated local directory for per-run worktrees',
    );
  }
  const rootRaw = expandHome(rootInput, homeDir);
  const rootAbs = isAbsolute(rootRaw) ? rootRaw : resolve(cwdBase, rootRaw);
  await mkdir(rootAbs, { recursive: true });
  const root = await realpath(rootAbs);

  const projectSlug = options.projectSlug?.trim();
  let runDir: string;
  let reposDir: string | undefined;
  if (projectSlug) {
    if (!isSafeProjectSlug(projectSlug)) {
      throw block(
        `managed work projectSlug "${projectSlug}" is not a safe directory component`,
      );
    }
    // Prove each durable component stays inside the managed root before
    // mkdir: a symlink at `projects` or `projects/<slug>` must not create
    // directories at the target (including an operator checkout).
    const projectsRoot = await ensureContainedDir(join(root, 'projects'), root, 'projects directory');
    const projectRoot = await ensureContainedDir(
      join(projectsRoot, projectSlug),
      root,
      'project directory',
    );
    reposDir = await ensureContainedDir(join(projectRoot, 'repos'), root, 'project repos directory');
    const runsRoot = await ensureContainedDir(join(projectRoot, 'runs'), root, 'project runs directory');
    runDir = join(runsRoot, `${work.issueKey}-r${work.runId}`);
  } else {
    runDir = join(root, `run-${work.runId}-${work.issueKey}`);
  }
  try {
    const existing = await lstat(runDir);
    if (existing.isSymbolicLink()) {
      throw block(`run directory ${runDir} is a symlink escaping the managed root; refusing to use it`);
    }
    throw block(`run directory ${runDir} already exists; one run gets exactly one workspace, never a shared one`);
  } catch (err) {
    if (err instanceof WorkspaceSetupError) throw err;
    // ENOENT is the expected path: the directory is created below.
  }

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
    const expanded = expandHome(mapping.path.trim(), homeDir);
    const abs = isAbsolute(expanded) ? expanded : resolve(cwdBase, expanded);
    let source: string;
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
    // would let run directories land in the operator's working tree, and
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
    plans.push({
      repo,
      mappedSource: source,
      expectedRemote: mapping.expectedRemote,
      source,
      revision: '',
    });
  }

  if (reposDir !== undefined) {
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
  }

  // --- Resolve every immutable revision before creating anything -----------
  const resumeById = new Map((options.resume ?? []).map((r) => [r.repositoryId, r]));
  for (const plan of plans) {
    const { repo, source } = plan;
    const resume = resumeById.get(repo.id);
    if (resume) {
      if (resume.previousWorktreePath) {
        const prev = resume.previousWorktreePath;
        const prevStatus = await gitMaybe(prev, ['status', '--porcelain']);
        if (prevStatus === null) {
          throw new WorkspaceSetupError(
            `previous work for repository ${repo.id} is unreadable in the retained worktree at ${prev}`,
            { code: 'WORKSPACE_HELD', repositoryId: repo.id, retainedPaths: [prev] },
          );
        }
      }
      if (reposDir !== undefined) {
        // Project runs keep handoff commits on the durable clone. The
        // mapped checkout may not have that SHA; finalize after fetch.
        plan.revision = resume.sha;
        plan.resumeBranch = resume.branch;
        continue;
      }
      try {
        plan.revision = await verifyCommit(source, resume.sha);
      } catch (err) {
        throw block(
          `handoff SHA for repository ${repo.id} cannot be used: ${err instanceof Error ? err.message : String(err)}`,
          repo.id,
        );
      }
      if (resume.branch) {
        const branchTip = await gitMaybe(source, ['rev-parse', '--verify', `refs/heads/${resume.branch}^{commit}`]);
        if (branchTip === null) {
          throw block(
            `handoff branch "${resume.branch}" for repository ${repo.id} does not exist in the expected repository`,
            repo.id,
          );
        }
        if (branchTip !== plan.revision) {
          throw block(
            `handoff branch "${resume.branch}" for repository ${repo.id} points at ${branchTip}, not the handoff SHA ${plan.revision}`,
            repo.id,
          );
        }
      }
      continue;
    }
    if (repo.baseSha === undefined || (repo.baseSha !== null && typeof repo.baseSha !== 'string')) {
      throw block(
        `repository ${repo.id} baseSha is missing or not a string (expected a commit SHA or null); refusing to guess a base revision`,
        repo.id,
      );
    }
    if (repo.baseSha !== null) {
      try {
        plan.revision = await verifyCommit(source, repo.baseSha);
      } catch (err) {
        throw block(
          `base SHA for repository ${repo.id} cannot be used: ${err instanceof Error ? err.message : String(err)}; sync the local checkout with the expected remote before retrying`,
          repo.id,
        );
      }
      continue;
    }
    // No specific SHA: the configured remote-tracking default branch. Never
    // the developer's current HEAD, and never a silent branch switch.
    const branch = repo.defaultBranch.trim();
    if (
      branch === '' ||
      branch.startsWith('-') ||
      branch.includes('..') ||
      branch.includes('@{') ||
      branch.includes('~') ||
      branch.includes(':') ||
      branch.endsWith('/') ||
      branch.endsWith('.lock') ||
      /\s/.test(branch)
    ) {
      throw block(`repository ${repo.id} default branch "${repo.defaultBranch}" is not a usable branch name`, repo.id);
    }
    const resolved = await gitMaybe(source, ['rev-parse', '--verify', `refs/remotes/origin/${branch}^{commit}`]);
    if (resolved === null || resolved === '') {
      throw block(
        `cannot verify remote-tracking branch origin/${branch} for repository ${repo.id} in ${source}; require a local sync (git fetch origin ${branch}) before retrying — refusing to fall back to the current HEAD`,
        repo.id,
      );
    }
    plan.revision = resolved;
  }

  // --- Create per-run worktrees under creation guards -----------------------
  const durableGuardKeys =
    reposDir === undefined
      ? []
      : plans.map((plan) => join(reposDir, durableRepoDirName(plan.repo))).sort();
  const guardKeys = [...new Set(reposDir === undefined ? plans.map((p) => p.source) : durableGuardKeys)];
  const releases: Array<() => void> = [];
  const created: CreatedWorktree[] = [];
  let researchDir: string | undefined;
  try {
    for (const key of guardKeys) releases.push(await acquireGuard(key));
    if (reposDir !== undefined) {
      for (const plan of plans) {
        const durable = await ensureDurableClone(
          plan.mappedSource,
          join(reposDir, durableRepoDirName(plan.repo)),
          plan.expectedRemote,
          root,
          plan.repo.id,
        );
        const resume = resumeById.get(plan.repo.id);
        if (resume) {
          if (!HEX_SHA_PATTERN.test(resume.sha.trim())) {
            throw block(
              `handoff SHA for repository ${plan.repo.id} cannot be used: "${resume.sha}" is not a commit SHA`,
              plan.repo.id,
            );
          }
          try {
            await fetchRevisionIntoDurable(durable, plan.mappedSource, resume.sha.trim());
          } catch (err) {
            throw block(
              `handoff SHA for repository ${plan.repo.id} cannot be fetched: ${err instanceof Error ? err.message : String(err)}`,
              plan.repo.id,
            );
          }
          try {
            plan.revision = await verifyCommit(durable, resume.sha);
          } catch (err) {
            throw block(
              `handoff SHA for repository ${plan.repo.id} cannot be used: ${err instanceof Error ? err.message : String(err)}`,
              plan.repo.id,
            );
          }
          if (plan.resumeBranch) {
            let branchTip = await gitMaybe(durable, [
              'rev-parse',
              '--verify',
              `refs/heads/${plan.resumeBranch}^{commit}`,
            ]);
            if (branchTip === null) {
              try {
                await git(durable, [
                  'fetch',
                  '--no-tags',
                  plan.mappedSource,
                  `refs/heads/${plan.resumeBranch}:refs/heads/${plan.resumeBranch}`,
                ]);
              } catch (err) {
                throw block(
                  `handoff branch "${plan.resumeBranch}" for repository ${plan.repo.id} cannot be fetched: ${err instanceof Error ? err.message : String(err)}`,
                  plan.repo.id,
                );
              }
              branchTip = await gitMaybe(durable, [
                'rev-parse',
                '--verify',
                `refs/heads/${plan.resumeBranch}^{commit}`,
              ]);
            }
            if (branchTip === null) {
              throw block(
                `handoff branch "${plan.resumeBranch}" for repository ${plan.repo.id} does not exist in the expected repository`,
                plan.repo.id,
              );
            }
            if (branchTip !== plan.revision) {
              throw block(
                `handoff branch "${plan.resumeBranch}" for repository ${plan.repo.id} points at ${branchTip}, not the handoff SHA ${plan.revision}`,
                plan.repo.id,
              );
            }
          }
        } else {
          try {
            await fetchRevisionIntoDurable(durable, plan.mappedSource, plan.revision);
          } catch (err) {
            throw block(
              `revision ${plan.revision} for repository ${plan.repo.id} cannot be fetched into the durable clone: ${err instanceof Error ? err.message : String(err)}`,
              plan.repo.id,
            );
          }
          try {
            plan.revision = await verifyCommit(durable, plan.revision);
          } catch (err) {
            throw block(
              `revision ${plan.revision} for repository ${plan.repo.id} is missing from the durable clone: ${err instanceof Error ? err.message : String(err)}`,
              plan.repo.id,
            );
          }
        }
        plan.source = durable;
      }
    }
    await mkdir(runDir);
    const runDirCanon = await realpath(runDir);
    if (!isInside(runDirCanon, root) || runDirCanon === root) {
      throw block(`run directory ${runDir} escapes the managed root ${root}; refusing to continue`);
    }
    // Unwinds this attempt's earlier worktrees and probes the failed
    // candidate: a partially created destination or branch must be reported
    // in retainedPaths, never left as silent residue.
    const unwindForFailure = async (
      plan: RepoPlan,
      candidate: CreatedWorktree,
      message: string,
    ): Promise<WorkspaceSetupError> => {
      const report = await cleanupWorktrees(created, runDir);
      const retainedPaths = [...report.retainedPaths];
      const destExists = await lstat(candidate.dest)
        .then(() => true)
        .catch(() => false);
      const branchExists =
        candidate.branch !== '' &&
        !destExists &&
        (await gitMaybe(plan.source, [
          'rev-parse',
          '--verify',
          `refs/heads/${candidate.branch}^{commit}`,
        ])) !== null;
      if ((destExists || branchExists) && !retainedPaths.includes(candidate.dest)) {
        retainedPaths.push(candidate.dest);
      }
      return new WorkspaceSetupError(message, {
        repositoryId: plan.repo.id,
        removedPaths: report.removedPaths,
        retainedPaths,
      });
    };
    for (const plan of plans) {
      const slugPart = slugifyRepoName(plan.repo.slug) || `repo-${plan.repo.id}`;
      const dest = join(runDir, `${plan.repo.id}-${slugPart}`);
      // Read-only review provisioning (7C) checks out detached at the
      // exact revision and creates no branch at all.
      const branch = options.readOnly ? '' : `${work.issueKey}-r${work.runId}-${plan.repo.id}`;
      // Candidate recorded BEFORE the call, so any residue it leaves behind
      // (partial directory, created branch) is owned and reported.
      const candidate: CreatedWorktree = {
        repositoryId: plan.repo.id,
        source: plan.source,
        dest,
        branch,
        revision: plan.revision,
      };
      // Explicit containment recheck immediately before `worktree add`:
      // the run dir must not have been swapped for a symlink, the
      // destination must not pre-exist, and the source must still resolve
      // to the canonical checkout validated above.
      const runDirStat = await lstat(runDir).catch(() => null);
      const runDirNow = await realpath(runDir).catch(() => null);
      const sourceNow = await realpath(plan.source).catch(() => null);
      const destStat = await lstat(dest).catch(() => null);
      if (!runDirStat || runDirStat.isSymbolicLink() || runDirNow !== runDirCanon) {
        throw await unwindForFailure(
          plan,
          candidate,
          `run directory ${runDir} changed during provisioning (symlink or moved); refusing to create repository ${plan.repo.id} worktree`,
        );
      }
      if (sourceNow !== plan.source) {
        throw await unwindForFailure(
          plan,
          candidate,
          `mapped checkout for repository ${plan.repo.id} changed during provisioning (${plan.source} → ${String(sourceNow)}); refusing to continue`,
        );
      }
      if (destStat !== null) {
        throw await unwindForFailure(
          plan,
          candidate,
          `destination ${dest} for repository ${plan.repo.id} already exists; refusing to create a worktree over it`,
        );
      }
      try {
        await git(
          plan.source,
          options.readOnly
            ? ['worktree', 'add', '--detach', dest, plan.revision]
            : ['worktree', 'add', '-b', branch, dest, plan.revision],
        );
      } catch (err) {
        throw await unwindForFailure(
          plan,
          candidate,
          `failed to create worktree for repository ${plan.repo.id} from ${plan.source}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      // Recorded before the next repository is touched, so unwind knows
      // exactly which directories this attempt owns.
      created.push(candidate);
    }
    if (plans.length === 0) {
      researchDir = join(runDir, 'research');
      await mkdir(researchDir);
    }
  } finally {
    for (const release of releases.reverse()) release();
  }

  let continuedFromPrevious = false;
  if (!options.readOnly) {
    const previousRunDir = await findPreviousRunDir(work, root, runDir, projectSlug);
    if (previousRunDir !== null) {
      try {
        if (plans.length === 0 && researchDir !== undefined) {
          continuedFromPrevious = await carryResearchFromPrevious(previousRunDir, researchDir, root);
        } else {
          for (const item of created) {
            const repo = plans.find((plan) => plan.repo.id === item.repositoryId)?.repo;
            const slugPart = repo ? slugifyRepoName(repo.slug) || `repo-${repo.id}` : `repo-${item.repositoryId}`;
            const carried = await carryRepoFromPrevious(
              join(previousRunDir, `${item.repositoryId}-${slugPart}`),
              item,
              root,
            );
            continuedFromPrevious = continuedFromPrevious || carried;
          }
        }
      } catch (err) {
        for (const item of created) {
          await restoreProvisionedWorktree(item).catch(() => undefined);
        }
        if (researchDir !== undefined) {
          await rm(researchDir, { recursive: true, force: true }).catch(() => undefined);
        }
        const report = await cleanupWorktrees(created, runDir);
        const leftover = await lstat(runDir).catch(() => null);
        if (report.retainedPaths.length > 0 || leftover !== null) {
          await writeFile(join(runDir, '.carry-incomplete'), '1\n').catch(() => undefined);
        }
        throw err;
      }
    }
  }

  const pathsByRepositoryId: Record<number, string> = {};
  const revisions: Record<number, string> = {};
  for (const item of created) {
    pathsByRepositoryId[item.repositoryId] = item.dest;
    revisions[item.repositoryId] = await git(item.dest, ['rev-parse', 'HEAD']);
  }
  const cwd =
    plans.length === 0
      ? (researchDir as string)
      : plans.length === 1
        ? created[0].dest
        : runDir;

  let cleanedUp = false;
  return {
    cwd,
    pathsByRepositoryId,
    revisions,
    continuedFromPrevious,
    async cleanup(): Promise<CleanupResult> {
      if (cleanedUp) return { removedPaths: [], retainedPaths: [] };
      cleanedUp = true;
      if (plans.length === 0) {
        const entries = await readdir(cwd).catch(() => null);
        if (entries === null) return { removedPaths: [], retainedPaths: [] };
        if (entries.length > 0) {
          return { removedPaths: [], retainedPaths: [cwd] };
        }
        await rmdir(cwd).catch(() => undefined);
        await rmdir(runDir).catch(() => undefined);
        return { removedPaths: [cwd], retainedPaths: [] };
      }
      return cleanupWorktrees(created, runDir);
    },
  };
}
