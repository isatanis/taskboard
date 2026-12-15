import { execFile } from 'node:child_process';
import { access, lstat, mkdir, readdir, realpath, rmdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { RunnerRepositoryMapping } from './config.js';
import { expandHome, slugifyRepoName } from './prompt.js';

/**
 * Managed workspace provisioning (Taskboard packet 3B).
 *
 * One run = one isolated directory under a dedicated local root, with one
 * `git worktree` per repository created from an immutable recorded
 * revision. The operator's primary checkout is never checked out, switched,
 * or cleaned: provisioning only reads it and asks git to add a worktree
 * elsewhere. Worktrees isolate files, **not** OS permissions — the agent
 * still runs with the operator's ordinary user rights.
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
   * saved anywhere else. A dirty retained worktree holds provisioning:
   * the operator must save that work first (see module docs).
   */
  previousWorktreePath?: string;
}

export interface PrepareWorkspaceOptions {
  /** Dedicated managed root; defaults to `RUNNER_MANAGED_WORKSPACE_ROOT` callers pass through. */
  root?: string;
  homeDir?: string;
  cwd?: string;
  resume?: ResumeRef[];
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
  source: string;
  revision: string;
}

interface CreatedWorktree {
  repositoryId: number;
  source: string;
  dest: string;
  branch: string;
  revision: string;
}

const ISSUE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const HEX_SHA_PATTERN = /^[0-9a-f]{4,64}$/i;

function block(message: string, repositoryId?: number): WorkspaceSetupError {
  return new WorkspaceSetupError(message, { repositoryId });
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

async function cleanupWorktrees(
  created: CreatedWorktree[],
  runDir: string,
): Promise<CleanupResult> {
  const removedPaths: string[] = [];
  const retainedPaths: string[] = [];
  for (const item of created) {
    try {
      await access(item.dest);
    } catch {
      continue; // Already gone (e.g. a second cleanup call).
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
    const removed = await gitMaybe(item.source, ['worktree', 'remove', item.dest]);
    if (removed === null) {
      retainedPaths.push(item.dest);
      continue;
    }
    removedPaths.push(item.dest);
    // Plain `-d` only: a branch git refuses to delete stays for the operator.
    await gitMaybe(item.source, ['branch', '-d', item.branch]);
  }
  // Remove the run directory only once it is actually empty (never forced).
  await rmdir(runDir).catch(() => undefined);
  return { removedPaths, retainedPaths };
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

  const runDir = join(root, `run-${work.runId}-${work.issueKey}`);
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
    if (mappingById.has(mapping.id)) {
      throw block(`duplicate RUNNER_REPOSITORIES mapping for repository id ${mapping.id}`, mapping.id);
    }
    mappingById.set(mapping.id, mapping);
  }
  const seenRepoIds = new Set<number>();
  for (const repo of work.repositories) {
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
    plans.push({ repo, source, revision: '' });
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
        if (prevStatus === null || prevStatus !== '') {
          throw new WorkspaceSetupError(
            `previous work for repository ${repo.id} still exists only as uncommitted changes in the retained worktree at ${prev}; save it (commit or push) before resuming — a fresh checkout never contains uncommitted changes`,
            { code: 'WORKSPACE_HELD', repositoryId: repo.id, retainedPaths: [prev] },
          );
        }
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
    if (branch === '' || branch.startsWith('-') || branch.includes('..') || /\s/.test(branch)) {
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
  const guardKeys = [...new Set(plans.map((p) => p.source))].sort();
  const releases: Array<() => void> = [];
  const created: CreatedWorktree[] = [];
  let researchDir: string | undefined;
  try {
    for (const key of guardKeys) releases.push(await acquireGuard(key));
    await mkdir(runDir);
    const runDirCanon = await realpath(runDir);
    if (!isInside(runDirCanon, root) || runDirCanon === root) {
      throw block(`run directory ${runDir} escapes the managed root ${root}; refusing to continue`);
    }
    for (const plan of plans) {
      const slugPart = slugifyRepoName(plan.repo.slug) || `repo-${plan.repo.id}`;
      const dest = join(runDir, `${plan.repo.id}-${slugPart}`);
      const branch = `${work.issueKey}-r${work.runId}-${plan.repo.id}`;
      try {
        await git(plan.source, ['worktree', 'add', '-b', branch, dest, plan.revision]);
      } catch (err) {
        const report = await cleanupWorktrees(created, runDir);
        throw new WorkspaceSetupError(
          `failed to create worktree for repository ${plan.repo.id} from ${plan.source}: ${err instanceof Error ? err.message : String(err)}`,
          { repositoryId: plan.repo.id, removedPaths: report.removedPaths, retainedPaths: report.retainedPaths },
        );
      }
      // Recorded before the next repository is touched, so unwind knows
      // exactly which directories this attempt owns.
      created.push({
        repositoryId: plan.repo.id,
        source: plan.source,
        dest,
        branch,
        revision: plan.revision,
      });
    }
    if (plans.length === 0) {
      researchDir = join(runDir, 'research');
      await mkdir(researchDir);
    }
  } finally {
    for (const release of releases.reverse()) release();
  }

  const pathsByRepositoryId: Record<number, string> = {};
  const revisions: Record<number, string> = {};
  for (const item of created) {
    pathsByRepositoryId[item.repositoryId] = item.dest;
    revisions[item.repositoryId] = item.revision;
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
