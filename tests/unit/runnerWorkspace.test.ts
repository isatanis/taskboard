import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, symlink, rm, readdir, realpath, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WorkspaceSetupError,
  cleanupIssueWorkspace,
  createDeployedCommitCheck,
  isSafeWorkBranch,
  prepareWorkspace,
  type ManagedWork,
  type PrepareWorkspaceOptions,
} from '../../runner/src/workspace.js';

// Real git processes in this file outlast the local 5s default on slower machines.
vi.setConfig({ testTimeout: 30_000 });

const exec = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd });
  return stdout.trim();
}

// An empty template keeps `git init` from chmod-ing sample hooks, which
// restricted sandboxes refuse; fixtures never need hooks.
let templateDirPromise: Promise<string> | undefined;
function emptyTemplate(): Promise<string> {
  templateDirPromise ??= mkdtemp(join(tmpdir(), 'tb-3b-template-'));
  return templateDirPromise;
}
async function gitInit(cwd: string, bare = false): Promise<void> {
  const args = ['init', `--template=${await emptyTemplate()}`];
  if (bare) args.push('--bare');
  await git(cwd, ...args);
}

interface FixtureRepo {
  /** Primary checkout other runs must never disturb. */
  source: string;
  /** Bare origin the source clones from; also the expectedRemote value. */
  origin: string;
  headSha: string;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

async function makeRepo(label: string): Promise<FixtureRepo> {
  const base = await mkdtemp(join(tmpdir(), `tb-3b-${label}-`));
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const seed = join(base, 'seed');
  const origin = join(base, 'origin.git');
  const source = join(base, 'checkout');
  await mkdir(seed);
  await gitInit(seed);
  await git(seed, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  await git(seed, 'config', 'user.email', 'test@example.invalid');
  await git(seed, 'config', 'user.name', 'Test');
  await writeFile(join(seed, 'file.txt'), 'base\n');
  await git(seed, 'add', '.');
  await git(seed, '-c', 'commit.gpgsign=false', 'commit', '-m', 'base');
  const headSha = await git(seed, 'rev-parse', 'HEAD');
  await mkdir(origin);
  await gitInit(origin, true);
  await git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  await git(seed, 'remote', 'add', 'origin', origin);
  await git(seed, 'push', 'origin', 'main');
  await exec('git', ['clone', origin, source]);
  await git(source, 'config', 'user.email', 'test@example.invalid');
  await git(source, 'config', 'user.name', 'Test');
  return { source, origin, headSha };
}

function work(
  runId: number,
  repos: ManagedWork['repositories'],
  issueKey = 'IS-12',
): ManagedWork {
  return { runId, orderId: 900 + runId, issueKey, attempt: 1, repositories: repos };
}

function repoRef(id: number, slug: string, baseSha: string | null = null) {
  return { id, slug, defaultBranch: 'main', baseSha };
}

async function managedRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'tb-3b-root-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function currentHead(cwd: string): Promise<string> {
  return git(cwd, 'rev-parse', 'HEAD');
}

async function worktreeList(source: string): Promise<string> {
  return git(source, 'worktree', 'list', '--porcelain');
}

const SLUG = 'taskboard';
const BRANCH = 'IS-12-fix-login';

function issueOpts(root: string, extra: Partial<PrepareWorkspaceOptions> = {}): PrepareWorkspaceOptions {
  return { root, projectSlug: SLUG, workBranch: BRANCH, ...extra };
}

function reviewOpts(root: string, extra: Partial<PrepareWorkspaceOptions> = {}): PrepareWorkspaceOptions {
  return { root, projectSlug: SLUG, ...extra };
}

async function durablePath(root: string, repoDir = 'app'): Promise<string> {
  return join(await realpath(root), 'projects', SLUG, 'repos', repoDir);
}

async function commitAll(cwd: string, message: string): Promise<string> {
  await git(cwd, 'config', 'user.email', 'test@example.invalid');
  await git(cwd, 'config', 'user.name', 'Test');
  await git(cwd, 'add', '.');
  await git(cwd, '-c', 'commit.gpgsign=false', 'commit', '-m', message);
  return currentHead(cwd);
}

/** Pushes a commit onto `branch` of the bare origin from a throwaway clone. */
async function pushRemoteCommit(
  repo: FixtureRepo,
  branch: string,
  file: string,
  content: string,
  from = 'main',
): Promise<string> {
  const base = await mkdtemp(join(tmpdir(), 'tb-3b-pusher-'));
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const clone = join(base, 'clone');
  await exec('git', ['clone', repo.origin, clone]);
  const remoteHas = await git(clone, 'ls-remote', '--heads', 'origin', branch);
  await git(clone, 'checkout', '-B', branch, remoteHas === '' ? from : `origin/${branch}`);
  await writeFile(join(clone, file), content);
  const sha = await commitAll(clone, `remote ${file}`);
  await git(clone, 'push', 'origin', branch);
  return sha;
}

describe('isSafeWorkBranch', () => {
  it('accepts server-style branches and rejects unsafe ref components', () => {
    expect(isSafeWorkBranch('IS-12-fix-login')).toBe(true);
    expect(isSafeWorkBranch('TB-3-work')).toBe(true);
    for (const bad of ['', '-x', 'a/b', 'a..b', 'a b', 'a.lock', 'a.', 'a@{b', 'a~b', 'a:b', '.hidden']) {
      expect(isSafeWorkBranch(bad), bad).toBe(false);
    }
  });
});

describe('prepareWorkspace: issue workspace', () => {
  it('creates <root>/projects/<slug>/issues/<KEY>/<repo> on the work branch and never touches the operator checkout', async () => {
    const repo = await makeRepo('issue-create');
    const root = await managedRoot();
    const before = await currentHead(repo.source);

    const prepared = await prepareWorkspace(
      work(81, [repoRef(7, 'app')]),
      [{ id: 7, path: repo.source, expectedRemote: repo.origin }],
      issueOpts(root),
    );

    const issueDir = join(await realpath(root), 'projects', SLUG, 'issues', 'IS-12');
    expect(prepared.cwd).toBe(join(issueDir, 'app'));
    expect(prepared.dir).toBe(issueDir);
    expect(prepared.persistent).toBe(true);
    expect(await git(prepared.cwd, 'branch', '--show-current')).toBe(BRANCH);
    expect(await currentHead(prepared.cwd)).toBe(repo.headSha);
    expect(prepared.revisions[7]).toBe(repo.headSha);
    expect(prepared.notes).toEqual([]);
    // A worktree of the durable clone, never of the operator checkout.
    const durable = await durablePath(root);
    expect(await worktreeList(durable)).toContain(prepared.cwd);
    expect((await worktreeList(repo.source)).match(/worktree /g)).toHaveLength(1);
    expect(await currentHead(repo.source)).toBe(before);
    expect(await git(repo.source, 'branch', '--list', BRANCH)).toBe('');
    expect(await git(durable, 'remote', 'get-url', 'origin')).toBe(repo.origin);
  });

  it('reuses the same directory across attempts and keeps uncommitted and unpushed work', async () => {
    const repo = await makeRepo('issue-reuse');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];

    const first = await prepareWorkspace(work(81, [repoRef(7, 'app')]), mappings, issueOpts(root));
    await writeFile(join(first.cwd, 'committed.txt'), 'kept commit\n');
    const committedSha = await commitAll(first.cwd, 'wip');
    await writeFile(join(first.cwd, 'unsaved.txt'), 'only here\n');
    await writeFile(join(first.cwd, 'file.txt'), 'edited\n');
    const cleanup = await first.cleanup();
    expect(cleanup).toEqual({ removedPaths: [], retainedPaths: [] });

    // Later attempt (crash retry or repair cycle): new run id, same issue.
    const second = await prepareWorkspace(work(95, [repoRef(7, 'app')]), mappings, issueOpts(root));
    expect(second.cwd).toBe(first.cwd);
    expect(await git(second.cwd, 'branch', '--show-current')).toBe(BRANCH);
    expect(await currentHead(second.cwd)).toBe(committedSha);
    expect(await readFile(join(second.cwd, 'unsaved.txt'), 'utf8')).toBe('only here\n');
    expect(await readFile(join(second.cwd, 'file.txt'), 'utf8')).toBe('edited\n');
    expect(second.notes).toEqual([]);
    // One issue, one workspace: no per-run directories are created.
    expect(await readdir(join(await realpath(root), 'projects', SLUG))).toEqual(['issues', 'repos']);
  });

  it('starts from origin/<workBranch> when the branch already exists on the remote', async () => {
    const repo = await makeRepo('issue-remote-branch');
    const root = await managedRoot();
    const remoteSha = await pushRemoteCommit(repo, BRANCH, 'remote.txt', 'from remote\n');

    const prepared = await prepareWorkspace(
      work(81, [repoRef(7, 'app')]),
      [{ id: 7, path: repo.source, expectedRemote: repo.origin }],
      issueOpts(root),
    );

    expect(await git(prepared.cwd, 'branch', '--show-current')).toBe(BRANCH);
    expect(await currentHead(prepared.cwd)).toBe(remoteSha);
    expect(await readFile(join(prepared.cwd, 'remote.txt'), 'utf8')).toBe('from remote\n');
  });

  it('fast-forwards a reused branch that is strictly behind the remote', async () => {
    const repo = await makeRepo('issue-ff');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const first = await prepareWorkspace(work(81, [repoRef(7, 'app')]), mappings, issueOpts(root));
    await writeFile(join(first.cwd, 'scratch.txt'), 'uncommitted\n');

    const remoteSha = await pushRemoteCommit(repo, BRANCH, 'review-fix.txt', 'pushed elsewhere\n');
    const second = await prepareWorkspace(work(82, [repoRef(7, 'app')]), mappings, issueOpts(root));

    expect(second.cwd).toBe(first.cwd);
    expect(await currentHead(second.cwd)).toBe(remoteSha);
    expect(await readFile(join(second.cwd, 'review-fix.txt'), 'utf8')).toBe('pushed elsewhere\n');
    expect(await readFile(join(second.cwd, 'scratch.txt'), 'utf8')).toBe('uncommitted\n');
    expect(second.notes).toEqual([]);
  });

  it('never resets a diverged local branch and tells the agent about it', async () => {
    const repo = await makeRepo('issue-diverged');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const first = await prepareWorkspace(work(81, [repoRef(7, 'app')]), mappings, issueOpts(root));
    await writeFile(join(first.cwd, 'local.txt'), 'local only\n');
    const localSha = await commitAll(first.cwd, 'local work');
    await pushRemoteCommit(repo, BRANCH, 'remote.txt', 'remote only\n');

    const second = await prepareWorkspace(work(82, [repoRef(7, 'app')]), mappings, issueOpts(root));

    expect(await currentHead(second.cwd)).toBe(localSha);
    expect(await readFile(join(second.cwd, 'local.txt'), 'utf8')).toBe('local only\n');
    await expect(readFile(join(second.cwd, 'remote.txt'), 'utf8')).rejects.toThrow();
    expect(second.notes).toHaveLength(1);
    expect(second.notes[0]).toMatch(/diverged from origin\/IS-12-fix-login/);
  });

  it('keeps local work and reports a note when the remote is unreachable on reuse', async () => {
    const repo = await makeRepo('issue-offline');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const first = await prepareWorkspace(work(81, [repoRef(7, 'app')]), mappings, issueOpts(root));
    await writeFile(join(first.cwd, 'unsaved.txt'), 'only here\n');
    // Same identity, unreachable location: move the bare origin away.
    await rm(repo.origin, { recursive: true, force: true });

    const second = await prepareWorkspace(work(82, [repoRef(7, 'app')]), mappings, issueOpts(root));
    expect(await readFile(join(second.cwd, 'unsaved.txt'), 'utf8')).toBe('only here\n');
    expect(second.notes[0]).toMatch(/git fetch origin failed/);
  });

  it('blocks when a reused directory is on another branch or is not this clone\'s worktree', async () => {
    const repo = await makeRepo('issue-wrong');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const first = await prepareWorkspace(work(81, [repoRef(7, 'app')]), mappings, issueOpts(root));

    await git(first.cwd, 'checkout', '-b', 'something-else');
    const wrongBranch = await prepareWorkspace(work(82, [repoRef(7, 'app')]), mappings, issueOpts(root)).catch(
      (e: unknown) => e,
    );
    expect(wrongBranch).toBeInstanceOf(WorkspaceSetupError);
    expect((wrongBranch as WorkspaceSetupError).code).toBe('WORKSPACE_SETUP_BLOCKED');
    expect((wrongBranch as Error).message).toContain('something-else');

    // A foreign repository sitting where the worktree should be.
    await rm(first.cwd, { recursive: true, force: true });
    await mkdir(first.cwd);
    await gitInit(first.cwd);
    const foreign = await prepareWorkspace(work(83, [repoRef(7, 'app')]), mappings, issueOpts(root)).catch(
      (e: unknown) => e,
    );
    expect(foreign).toBeInstanceOf(WorkspaceSetupError);
    expect((foreign as Error).message).toMatch(/not a worktree of the durable clone/);
    expect(await readdir(first.cwd)).toContain('.git');
  });

  it('re-attaches an existing local branch when its worktree directory was deleted', async () => {
    const repo = await makeRepo('issue-reattach');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const first = await prepareWorkspace(work(81, [repoRef(7, 'app')]), mappings, issueOpts(root));
    await writeFile(join(first.cwd, 'saved.txt'), 'in a commit\n');
    const sha = await commitAll(first.cwd, 'saved');
    await rm(first.cwd, { recursive: true, force: true });

    const second = await prepareWorkspace(work(82, [repoRef(7, 'app')]), mappings, issueOpts(root));
    expect(await currentHead(second.cwd)).toBe(sha);
    expect(await git(second.cwd, 'branch', '--show-current')).toBe(BRANCH);
  });

  it('clones the durable repository from expectedRemote when no path is mapped', async () => {
    const repo = await makeRepo('issue-no-path');
    const root = await managedRoot();

    const prepared = await prepareWorkspace(
      work(81, [repoRef(7, 'app')]),
      [{ id: 7, expectedRemote: repo.origin }],
      issueOpts(root),
    );

    const durable = await durablePath(root);
    expect(await git(durable, 'remote', 'get-url', 'origin')).toBe(repo.origin);
    expect(await git(prepared.cwd, 'branch', '--show-current')).toBe(BRANCH);
    expect(await currentHead(prepared.cwd)).toBe(repo.headSha);
    expect(await worktreeList(durable)).toContain(prepared.cwd);

    // An explicit base SHA resolves in the clone as well.
    const pinned = await prepareWorkspace(
      work(82, [repoRef(7, 'app', repo.headSha)], 'IS-13'),
      [{ id: 7, expectedRemote: repo.origin }],
      issueOpts(root, { workBranch: 'IS-13-other' }),
    );
    expect(await currentHead(pinned.cwd)).toBe(repo.headSha);
  });

  it('blocks a clone-from-remote with an unknown base SHA or an unreachable remote', async () => {
    const repo = await makeRepo('issue-no-path-bad');
    const root = await managedRoot();
    const unknown = await prepareWorkspace(
      work(81, [repoRef(7, 'app', 'f'.repeat(40))]),
      [{ id: 7, expectedRemote: repo.origin }],
      issueOpts(root),
    ).catch((e: unknown) => e);
    expect(unknown).toBeInstanceOf(WorkspaceSetupError);
    expect((unknown as WorkspaceSetupError).repositoryId).toBe(7);

    const missing = await prepareWorkspace(
      work(82, [repoRef(8, 'lib')]),
      [{ id: 8, expectedRemote: join(repo.origin, 'does-not-exist.git') }],
      issueOpts(root),
    ).catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(WorkspaceSetupError);
    expect((missing as WorkspaceSetupError).repositoryId).toBe(8);
  });

  it('starts a new issue workspace from a known-good commit that exists only on the durable clone', async () => {
    const repo = await makeRepo('issue-known-good');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const first = await prepareWorkspace(work(81, [repoRef(7, 'app')]), mappings, issueOpts(root));
    await writeFile(join(first.cwd, 'handoff.txt'), 'saved\n');
    const handoffSha = await commitAll(first.cwd, 'handoff');

    const other = await prepareWorkspace(
      work(82, [repoRef(7, 'app')], 'IS-13'),
      mappings,
      issueOpts(root, { workBranch: 'IS-13-next', resume: [{ repositoryId: 7, sha: handoffSha }] }),
    );
    expect(await currentHead(other.cwd)).toBe(handoffSha);
    expect(await git(other.cwd, 'branch', '--show-current')).toBe('IS-13-next');

    const bad = await prepareWorkspace(
      work(83, [repoRef(7, 'app')], 'IS-14'),
      mappings,
      issueOpts(root, { workBranch: 'IS-14-x', resume: [{ repositoryId: 7, sha: 'e'.repeat(40) }] }),
    ).catch((e: unknown) => e);
    expect(bad).toBeInstanceOf(WorkspaceSetupError);
  });

  it('keeps multi-repo worktrees side by side under one issue directory', async () => {
    const first = await makeRepo('issue-multi-a');
    const second = await makeRepo('issue-multi-b');
    const root = await managedRoot();
    const prepared = await prepareWorkspace(
      work(81, [repoRef(7, 'app'), repoRef(8, 'lib')]),
      [
        { id: 7, path: first.source, expectedRemote: first.origin },
        { id: 8, expectedRemote: second.origin },
      ],
      issueOpts(root),
    );
    const issueDir = join(await realpath(root), 'projects', SLUG, 'issues', 'IS-12');
    expect(prepared.cwd).toBe(issueDir);
    expect(prepared.pathsByRepositoryId[7]).toBe(join(issueDir, 'app'));
    expect(prepared.pathsByRepositoryId[8]).toBe(join(issueDir, 'lib'));
    expect(await git(prepared.pathsByRepositoryId[8]!, 'branch', '--show-current')).toBe(BRANCH);
  });

  it('gives repo-less work a persistent research directory', async () => {
    const root = await managedRoot();
    const first = await prepareWorkspace(work(81, []), [], issueOpts(root));
    expect(first.cwd).toBe(join(await realpath(root), 'projects', SLUG, 'issues', 'IS-12', 'research'));
    await writeFile(join(first.cwd, 'notes.md'), 'draft\n');
    expect(await first.cleanup()).toEqual({ removedPaths: [], retainedPaths: [] });

    const second = await prepareWorkspace(work(82, []), [], issueOpts(root));
    expect(second.cwd).toBe(first.cwd);
    expect(await readFile(join(second.cwd, 'notes.md'), 'utf8')).toBe('draft\n');
  });

  it('refuses an unsafe work branch, a missing projectSlug, and an unsafe projectSlug', async () => {
    const repo = await makeRepo('issue-bad-input');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];

    for (const bad of [issueOpts(root, { workBranch: '../x' }), { root, workBranch: BRANCH }, issueOpts(root, { projectSlug: '../escape' })]) {
      const err = await prepareWorkspace(work(81, [repoRef(7, 'app')]), mappings, bad).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(WorkspaceSetupError);
      expect((err as WorkspaceSetupError).code).toBe('WORKSPACE_SETUP_BLOCKED');
    }
    expect(await readdir(root)).toHaveLength(0);
  });

  it('does not create project directories through a projects symlink outside the managed root', async () => {
    const repo = await makeRepo('projects-symlink');
    const root = await managedRoot();
    const outside = await mkdtemp(join(tmpdir(), 'tb-3b-projects-outside-'));
    cleanups.push(() => rm(outside, { recursive: true, force: true }));
    await symlink(outside, join(root, 'projects'), 'dir');

    const err = await prepareWorkspace(
      work(84, [repoRef(7, 'app')]),
      [{ id: 7, path: repo.source, expectedRemote: repo.origin }],
      issueOpts(root),
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(WorkspaceSetupError);
    expect(await readdir(outside)).toHaveLength(0);
  });

  it('refuses a symlinked issue directory escaping the managed root', async () => {
    const repo = await makeRepo('issue-symlink');
    const root = await managedRoot();
    const outside = await mkdtemp(join(tmpdir(), 'tb-3b-outside-'));
    cleanups.push(() => rm(outside, { recursive: true, force: true }));
    const issuesDir = join(root, 'projects', SLUG, 'issues');
    await mkdir(issuesDir, { recursive: true });
    await symlink(outside, join(issuesDir, 'IS-12'), 'dir');

    const err = await prepareWorkspace(
      work(55, [repoRef(7, 'app')]),
      [{ id: 7, path: repo.source, expectedRemote: repo.origin }],
      issueOpts(root),
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(WorkspaceSetupError);
    expect(await readdir(outside)).toHaveLength(0);
  });
});

describe('prepareWorkspace: mapping and identity validation', () => {
  it('refuses the wrong repository (remote identity mismatch)', async () => {
    const repo = await makeRepo('wrong');
    const other = await makeRepo('wrong-other');
    const root = await managedRoot();

    const err = await prepareWorkspace(
      work(46, [repoRef(7, 'app')]),
      [{ id: 7, path: repo.source, expectedRemote: other.origin }],
      issueOpts(root),
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(WorkspaceSetupError);
    expect((err as Error).message).toContain('remote');
    expect(await readdir(root)).toHaveLength(0);
  });

  it('refuses a durable clone whose origin no longer matches the mapping', async () => {
    const repo = await makeRepo('durable-wrong');
    const other = await makeRepo('durable-wrong-other');
    const root = await managedRoot();
    await prepareWorkspace(
      work(46, [repoRef(7, 'app')]),
      [{ id: 7, expectedRemote: repo.origin }],
      issueOpts(root),
    );
    const err = await prepareWorkspace(
      work(47, [repoRef(7, 'app')], 'IS-13'),
      [{ id: 7, expectedRemote: other.origin }],
      issueOpts(root, { workBranch: 'IS-13-x' }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceSetupError);
    expect((err as Error).message).toContain('remote origin');
  });

  it('returns a typed setup block when a repository has no local mapping', async () => {
    const root = await managedRoot();
    const err = await prepareWorkspace(work(47, [repoRef(7, 'app')]), [], issueOpts(root)).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(WorkspaceSetupError);
    expect((err as WorkspaceSetupError).code).toBe('WORKSPACE_SETUP_BLOCKED');
    expect((err as WorkspaceSetupError).repositoryId).toBe(7);
    expect(await readdir(root)).toHaveLength(0);
  });

  it('refuses overlapping or duplicate mapping destinations', async () => {
    const repo = await makeRepo('overlap');
    const root = await managedRoot();
    const err = await prepareWorkspace(
      work(54, [repoRef(7, 'app'), repoRef(8, 'app-clone')]),
      [
        { id: 7, path: repo.source, expectedRemote: repo.origin },
        { id: 8, path: repo.source, expectedRemote: repo.origin },
      ],
      issueOpts(root),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceSetupError);
    expect(await readdir(root)).toHaveLength(0);
  });

  it('refuses a managed root inside a mapped source checkout (bidirectional overlap)', async () => {
    const repo = await makeRepo('root-inside');
    const err = await prepareWorkspace(
      work(62, [repoRef(7, 'app')]),
      [{ id: 7, path: repo.source, expectedRemote: repo.origin }],
      issueOpts(join(repo.source, 'tb-runs')),
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(WorkspaceSetupError);
    expect((err as WorkspaceSetupError).repositoryId).toBe(7);
    expect((err as Error).message).toMatch(/inside/);
  });

  it('typed-blocks invalid ids, undefined baseSha, and unsafe default branch names', async () => {
    const repo = await makeRepo('minors');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];

    const badId = await prepareWorkspace(
      work(63, [{ id: 0, slug: 'app', defaultBranch: 'main', baseSha: null }]),
      mappings,
      issueOpts(root),
    ).catch((e: unknown) => e);
    expect(badId).toBeInstanceOf(WorkspaceSetupError);
    expect((badId as Error).message).toMatch(/positive integer/);

    const undefinedSha = await prepareWorkspace(
      work(64, [{ ...repoRef(7, 'app'), baseSha: undefined as unknown as null }]),
      mappings,
      issueOpts(root),
    ).catch((e: unknown) => e);
    expect(undefinedSha).toBeInstanceOf(WorkspaceSetupError);
    expect((undefinedSha as Error).message).toContain('baseSha');

    for (const defaultBranch of ['a@{b', 'a~b', 'a:b', 'a/', 'a.lock']) {
      const err = await prepareWorkspace(
        work(65, [{ ...repoRef(7, 'app'), defaultBranch }]),
        mappings,
        issueOpts(root),
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(WorkspaceSetupError);
      expect((err as Error).message).toContain('not a usable branch name');
    }
    expect(await readdir(root)).toHaveLength(0);
  });

  it('requires a local sync when the remote-tracking default branch cannot be verified', async () => {
    const base = await mkdtemp(join(tmpdir(), 'tb-3b-nosync-'));
    cleanups.push(() => rm(base, { recursive: true, force: true }));
    const source = join(base, 'local-only');
    await mkdir(source);
    await gitInit(source);
    await git(source, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    await git(source, 'config', 'user.email', 'test@example.invalid');
    await git(source, 'config', 'user.name', 'Test');
    await writeFile(join(source, 'file.txt'), 'base\n');
    await commitAll(source, 'base');
    const root = await managedRoot();

    // Review path: the local checkout must prove its remote-tracking default.
    const err = await prepareWorkspace(
      work(48, [repoRef(7, 'app')]),
      [{ id: 7, path: source, expectedRemote: 'origin-that-does-not-exist' }],
      reviewOpts(root),
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(WorkspaceSetupError);
    expect((err as Error).message).toMatch(/sync|remote-tracking|remote/i);
  });
});

describe('prepareWorkspace: per-run detached checkouts (review and refine)', () => {
  it('checks out detached at the exact revision under projects/<slug>/runs with no branch', async () => {
    const repo = await makeRepo('review');
    const root = await managedRoot();
    const prepared = await prepareWorkspace(
      work(87, [repoRef(7, 'app', repo.headSha)]),
      [{ id: 7, path: repo.source, expectedRemote: repo.origin }],
      reviewOpts(root),
    );

    expect(prepared.persistent).toBe(false);
    expect(prepared.cwd).toContain(join('projects', SLUG, 'runs', 'IS-12-r87'));
    expect(await currentHead(prepared.cwd)).toBe(repo.headSha);
    expect(await git(prepared.cwd, 'branch', '--show-current')).toBe('');
    expect(prepared.revisions[7]).toBe(repo.headSha);
    const durable = await durablePath(root);
    expect(await git(durable, 'branch', '--list')).not.toContain('IS-12');
    expect(await worktreeList(durable)).toContain(prepared.cwd);

    const result = await prepared.cleanup();
    expect(result.removedPaths).toEqual([prepared.cwd]);
    expect(result.retainedPaths).toEqual([]);
    await expect(lstat(prepared.cwd)).rejects.toThrow();
    await expect(lstat(prepared.dir)).rejects.toThrow();
  });

  it('refuses an unknown base SHA before creating a run directory', async () => {
    const repo = await makeRepo('review-sha');
    const root = await managedRoot();
    const err = await prepareWorkspace(
      work(45, [repoRef(7, 'app', 'f'.repeat(40))]),
      [{ id: 7, path: repo.source, expectedRemote: repo.origin }],
      reviewOpts(root),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceSetupError);
    expect((err as WorkspaceSetupError).repositoryId).toBe(7);
    await expect(readdir(join(root, 'projects', SLUG, 'runs'))).resolves.toEqual([]);
  });

  it('retains a dirty worktree on cleanup and reports its recovery location', async () => {
    const repo = await makeRepo('review-retain');
    const root = await managedRoot();
    const prepared = await prepareWorkspace(
      work(53, [repoRef(7, 'app')]),
      [{ id: 7, path: repo.source, expectedRemote: repo.origin }],
      reviewOpts(root),
    );
    await writeFile(join(prepared.cwd, 'wip.txt'), 'unsaved\n');

    const result = await prepared.cleanup();
    expect(result.retainedPaths).toEqual([prepared.cwd]);
    expect(result.removedPaths).toEqual([]);
    await expect(readFile(join(prepared.cwd, 'wip.txt'), 'utf8')).resolves.toBe('unsaved\n');
  });

  it('retains (never removes) a worktree destination swapped for a symlink before cleanup', async () => {
    const repo = await makeRepo('symlink-swap');
    const root = await managedRoot();
    const prepared = await prepareWorkspace(
      work(61, [repoRef(7, 'app')]),
      [{ id: 7, path: repo.source, expectedRemote: repo.origin }],
      reviewOpts(root),
    );

    const outside = await mkdtemp(join(tmpdir(), 'tb-3b-swap-target-'));
    cleanups.push(() => rm(outside, { recursive: true, force: true }));
    await writeFile(join(outside, 'sentinel.txt'), 'keep\n');
    await rm(prepared.cwd, { recursive: true, force: true });
    await symlink(outside, prepared.cwd, 'dir');

    const result = await prepared.cleanup();
    expect(result.retainedPaths).toEqual([prepared.cwd]);
    expect(result.removedPaths).toEqual([]);
    expect((await lstat(prepared.cwd)).isSymbolicLink()).toBe(true);
    expect(await readFile(join(outside, 'sentinel.txt'), 'utf8')).toBe('keep\n');
  });

  it('does not see implementer leftovers: the review checkout is a fresh detached tree', async () => {
    const repo = await makeRepo('review-fresh');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const impl = await prepareWorkspace(work(88, [repoRef(7, 'app')]), mappings, issueOpts(root));
    await writeFile(join(impl.cwd, 'unsaved.txt'), 'implementer dirt\n');

    const review = await prepareWorkspace(work(89, [repoRef(7, 'app')]), mappings, reviewOpts(root));
    await expect(readFile(join(review.cwd, 'unsaved.txt'), 'utf8')).rejects.toThrow();
    expect(review.cwd).not.toBe(impl.cwd);
    await review.cleanup();
    // The implementer's workspace is untouched.
    expect(await readFile(join(impl.cwd, 'unsaved.txt'), 'utf8')).toBe('implementer dirt\n');
  });

  it('fetches a newer mapped revision into an existing durable clone', async () => {
    const repo = await makeRepo('durable-fetch');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const first = await prepareWorkspace(work(90, [repoRef(7, 'app')]), mappings, reviewOpts(root));
    await first.cleanup();

    await writeFile(join(repo.source, 'later.txt'), 'later\n');
    const laterSha = await commitAll(repo.source, 'later');
    await git(repo.source, 'push', 'origin', 'main');
    await git(repo.source, 'fetch', 'origin');

    const second = await prepareWorkspace(work(91, [repoRef(7, 'app')]), mappings, reviewOpts(root));
    expect(second.revisions[7]).toBe(laterSha);
    expect(await git(await durablePath(root), 'cat-file', '-t', laterSha)).toBe('commit');
    await second.cleanup();
  });

  it('resolves the default branch from the remote when no path is mapped', async () => {
    const repo = await makeRepo('review-no-path');
    const root = await managedRoot();
    const prepared = await prepareWorkspace(
      work(92, [repoRef(7, 'app')]),
      [{ id: 7, expectedRemote: repo.origin }],
      reviewOpts(root),
    );
    expect(await currentHead(prepared.cwd)).toBe(repo.headSha);
    await prepared.cleanup();
  });

  it('creates an empty research directory for repo-less review work and removes it on cleanup', async () => {
    const root = await managedRoot();
    const prepared = await prepareWorkspace(work(56, []), [], reviewOpts(root));
    expect(prepared.pathsByRepositoryId).toEqual({});
    expect(prepared.revisions).toEqual({});
    expect(prepared.cwd).toContain(join('runs', 'IS-12-r56', 'research'));
    expect(await readdir(prepared.cwd)).toEqual([]);
    await prepared.cleanup();
    await expect(lstat(prepared.dir)).rejects.toThrow();
  });

  it('refuses a symlinked run directory escaping the managed root', async () => {
    const repo = await makeRepo('escape');
    const root = await managedRoot();
    const outside = await mkdtemp(join(tmpdir(), 'tb-3b-outside-'));
    cleanups.push(() => rm(outside, { recursive: true, force: true }));
    const runsDir = join(root, 'projects', SLUG, 'runs');
    await mkdir(runsDir, { recursive: true });
    await symlink(outside, join(runsDir, 'IS-12-r55'), 'dir');

    const err = await prepareWorkspace(
      work(55, [repoRef(7, 'app')]),
      [{ id: 7, path: repo.source, expectedRemote: repo.origin }],
      reviewOpts(root),
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(WorkspaceSetupError);
    expect(await readdir(outside)).toHaveLength(0);
  });
});

describe('prepareWorkspace: review checkout in the source issue workspace', () => {
  const reviewIn = (root: string, extra: Partial<PrepareWorkspaceOptions> = {}) =>
    reviewOpts(root, { sourceIssueKey: 'IS-12', ...extra });

  it('provisions a detached checkout at issues/<sourceKey>/.review/<repo> and keeps it after cleanup', async () => {
    const repo = await makeRepo('review-source');
    const root = await managedRoot();
    const prepared = await prepareWorkspace(
      work(88, [repoRef(7, 'app', repo.headSha)], 'IS-99'),
      [{ id: 7, path: repo.source, expectedRemote: repo.origin }],
      reviewIn(root),
    );

    expect(prepared.cwd).toBe(
      join(await realpath(root), 'projects', SLUG, 'issues', 'IS-12', '.review', 'app'),
    );
    expect(prepared.persistent).toBe(true);
    expect(await currentHead(prepared.cwd)).toBe(repo.headSha);
    expect(await git(prepared.cwd, 'branch', '--show-current')).toBe('');
    expect(await worktreeList(await durablePath(root))).toContain(prepared.cwd);

    const result = await prepared.cleanup();
    expect(result).toEqual({ removedPaths: [], retainedPaths: [] });
    await expect(lstat(prepared.cwd)).resolves.toBeTruthy();
    await expect(lstat(join(root, 'projects', SLUG, 'runs'))).rejects.toThrow();
  });

  it('reuses the same checkout for two reviews at different revisions', async () => {
    const repo = await makeRepo('review-reuse');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const first = await prepareWorkspace(
      work(90, [repoRef(7, 'app', repo.headSha)]),
      mappings,
      reviewIn(root),
    );
    await first.cleanup();

    await writeFile(join(repo.source, 'later.txt'), 'later\n');
    const laterSha = await commitAll(repo.source, 'later');

    const second = await prepareWorkspace(
      work(91, [repoRef(7, 'app', laterSha)]),
      mappings,
      reviewIn(root),
    );
    expect(second.cwd).toBe(first.cwd);
    expect(await currentHead(second.cwd)).toBe(laterSha);
    expect(second.revisions[7]).toBe(laterSha);
    const checkouts = (await worktreeList(await durablePath(root)))
      .split('\n')
      .filter((line) => line.includes('.review'));
    expect(checkouts).toHaveLength(1);
  });

  it('blocks a dirty review checkout without resetting it', async () => {
    const repo = await makeRepo('review-dirty');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const first = await prepareWorkspace(
      work(92, [repoRef(7, 'app', repo.headSha)]),
      mappings,
      reviewIn(root),
    );
    await writeFile(join(first.cwd, 'file.txt'), 'edited by a stray process\n');

    const err = await prepareWorkspace(
      work(93, [repoRef(7, 'app', repo.headSha)]),
      mappings,
      reviewIn(root),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceSetupError);
    expect((err as WorkspaceSetupError).repositoryId).toBe(7);
    expect(await readFile(join(first.cwd, 'file.txt'), 'utf8')).toBe('edited by a stray process\n');
  });

  it('blocks a review checkout that is not a worktree of the durable clone', async () => {
    const repo = await makeRepo('review-foreign');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const first = await prepareWorkspace(
      work(94, [repoRef(7, 'app', repo.headSha)]),
      mappings,
      reviewIn(root),
    );
    await rm(first.cwd, { recursive: true, force: true });
    await mkdir(first.cwd);
    await gitInit(first.cwd);

    const err = await prepareWorkspace(
      work(95, [repoRef(7, 'app', repo.headSha)]),
      mappings,
      reviewIn(root),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceSetupError);
  });

  it('refuses an unsafe source issue key', async () => {
    const repo = await makeRepo('review-badkey');
    const root = await managedRoot();
    const err = await prepareWorkspace(
      work(96, [repoRef(7, 'app', repo.headSha)]),
      [{ id: 7, path: repo.source, expectedRemote: repo.origin }],
      reviewIn(root, { sourceIssueKey: '../x' }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceSetupError);
  });
});

describe('prepareWorkspace: QA checkout in the source issue workspace', () => {
  const qaIn = (root: string, extra: Partial<PrepareWorkspaceOptions> = {}) =>
    reviewOpts(root, { sourceIssueKey: 'IS-12', checkoutKind: 'qa', ...extra });

  it('checks out a merge commit that only exists on the remote at issues/<sourceKey>/.qa/<repo> and reuses it', async () => {
    const repo = await makeRepo('qa-source');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const mergeSha = await pushRemoteCommit(repo, 'main', 'merged.txt', 'merged\n');

    const first = await prepareWorkspace(
      work(120, [repoRef(7, 'app', mergeSha)], 'IS-99'),
      mappings,
      qaIn(root),
    );
    expect(first.cwd).toBe(
      join(await realpath(root), 'projects', SLUG, 'issues', 'IS-12', '.qa', 'app'),
    );
    expect(first.persistent).toBe(true);
    expect(await currentHead(first.cwd)).toBe(mergeSha);
    expect(await git(first.cwd, 'branch', '--show-current')).toBe('');
    expect(await first.cleanup()).toEqual({ removedPaths: [], retainedPaths: [] });

    const laterSha = await pushRemoteCommit(repo, 'main', 'later.txt', 'later\n');
    const second = await prepareWorkspace(
      work(121, [repoRef(7, 'app', laterSha)], 'IS-99'),
      mappings,
      qaIn(root),
    );
    expect(second.cwd).toBe(first.cwd);
    expect(await currentHead(second.cwd)).toBe(laterSha);
    const checkouts = (await worktreeList(await durablePath(root)))
      .split('\n')
      .filter((line) => line.includes('.qa'));
    expect(checkouts).toHaveLength(1);
  });

  it('blocks when the merge commit is not on the remote', async () => {
    const repo = await makeRepo('qa-missing');
    const root = await managedRoot();
    const err = await prepareWorkspace(
      work(122, [repoRef(7, 'app', 'f'.repeat(40))]),
      [{ id: 7, path: repo.source, expectedRemote: repo.origin }],
      qaIn(root),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceSetupError);
  });
});

describe('cleanupIssueWorkspace', () => {
  async function provisionAll(label: string) {
    const repo = await makeRepo(label);
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const impl = await prepareWorkspace(
      work(130, [repoRef(7, 'app', repo.headSha)]),
      mappings,
      issueOpts(root),
    );
    await writeFile(join(impl.cwd, 'feature.txt'), 'feature\n');
    await commitAll(impl.cwd, 'feature');
    await git(impl.cwd, 'push', 'origin', BRANCH);
    const mergeSha = await pushRemoteCommit(repo, 'main', 'merged.txt', 'merged\n');
    const review = await prepareWorkspace(
      work(131, [repoRef(7, 'app', repo.headSha)], 'IS-98'),
      mappings,
      reviewOpts(root, { sourceIssueKey: 'IS-12' }),
    );
    const qa = await prepareWorkspace(
      work(132, [repoRef(7, 'app', mergeSha)], 'IS-99'),
      mappings,
      reviewOpts(root, { sourceIssueKey: 'IS-12', checkoutKind: 'qa' }),
    );
    await mkdir(join(qa.dir, '.skills', 'qa'), { recursive: true });
    await mkdir(join(impl.dir, '.attachments'), { recursive: true });
    await writeFile(join(impl.dir, '.attachments', '1-notes.txt'), 'notes\n');
    await mkdir(join(review.dir, '.attachments'), { recursive: true });
    await writeFile(join(review.dir, '.attachments', '2-review.txt'), 'review\n');
    await mkdir(join(qa.dir, '.attachments'), { recursive: true });
    await writeFile(join(qa.dir, '.attachments', '3-qa.txt'), 'qa\n');
    return { root, impl, review, qa };
  }

  it('removes clean pushed worktrees, the review and QA checkouts, and the issue directory', async () => {
    const { root, impl, review, qa } = await provisionAll('cleanup-clean');
    const result = await cleanupIssueWorkspace({ root, projectSlug: SLUG, issueKey: 'IS-12' });
    expect(result.retainedPaths).toEqual([]);
    expect([...result.removedPaths].sort()).toEqual([impl.cwd, review.cwd, qa.cwd].sort());
    await expect(lstat(join(await realpath(root), 'projects', SLUG, 'issues', 'IS-12'))).rejects.toThrow();
    expect(await worktreeList(await durablePath(root))).not.toContain('IS-12');
  });

  it('with only review, removes the review checkout and keeps the branch worktree and QA checkout', async () => {
    const { root, impl, review, qa } = await provisionAll('cleanup-review-only');
    const result = await cleanupIssueWorkspace({
      root,
      projectSlug: SLUG,
      issueKey: 'IS-12',
      only: 'review',
    });
    expect(result).toEqual({ removedPaths: [review.cwd], retainedPaths: [] });
    await expect(lstat(review.dir)).rejects.toThrow();
    expect((await lstat(impl.cwd)).isDirectory()).toBe(true);
    expect((await lstat(qa.cwd)).isDirectory()).toBe(true);
    expect(await readFile(join(impl.dir, '.attachments', '1-notes.txt'), 'utf8')).toBe('notes\n');
  });

  it('with only review, removes the issue directory when the review checkout was all it held', async () => {
    const repo = await makeRepo('cleanup-review-alone');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const review = await prepareWorkspace(
      work(131, [repoRef(7, 'app', repo.headSha)], 'IS-98'),
      mappings,
      reviewOpts(root, { sourceIssueKey: 'IS-12' }),
    );
    await mkdir(join(review.dir, '.skills', 'review'), { recursive: true });
    const result = await cleanupIssueWorkspace({
      root,
      projectSlug: SLUG,
      issueKey: 'IS-12',
      only: 'review',
    });
    expect(result).toEqual({ removedPaths: [review.cwd], retainedPaths: [] });
    await expect(lstat(join(await realpath(root), 'projects', SLUG, 'issues', 'IS-12'))).rejects.toThrow();
    expect(await worktreeList(await durablePath(root))).not.toContain('IS-12');
  });

  it('retains a dirty worktree and leaves the issue directory in place', async () => {
    const { root, impl, review, qa } = await provisionAll('cleanup-dirty');
    await writeFile(join(impl.cwd, 'unsaved.txt'), 'wip\n');
    const result = await cleanupIssueWorkspace({ root, projectSlug: SLUG, issueKey: 'IS-12' });
    expect(result.retainedPaths).toEqual([impl.cwd]);
    expect([...result.removedPaths].sort()).toEqual([review.cwd, qa.cwd].sort());
    expect(await readFile(join(impl.cwd, 'unsaved.txt'), 'utf8')).toBe('wip\n');
  });

  it('retains a worktree whose commits are not on any remote', async () => {
    const { root, impl } = await provisionAll('cleanup-unpushed');
    await writeFile(join(impl.cwd, 'local.txt'), 'local\n');
    await commitAll(impl.cwd, 'unpushed');
    const result = await cleanupIssueWorkspace({ root, projectSlug: SLUG, issueKey: 'IS-12' });
    expect(result.retainedPaths).toEqual([impl.cwd]);
  });

  it('does nothing for an unknown issue or an unsafe key', async () => {
    const root = await managedRoot();
    expect(await cleanupIssueWorkspace({ root, projectSlug: SLUG, issueKey: 'IS-77' })).toEqual({
      removedPaths: [],
      retainedPaths: [],
    });
    expect(await cleanupIssueWorkspace({ root, projectSlug: SLUG, issueKey: '../x' })).toEqual({
      removedPaths: [],
      retainedPaths: [],
    });
  });
});

describe('createDeployedCommitCheck', () => {
  async function push(repo: FixtureRepo, message: string): Promise<string> {
    await git(repo.source, '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', message);
    await git(repo.source, 'push', 'origin', 'HEAD:main');
    return git(repo.source, 'rev-parse', 'HEAD');
  }

  async function setup(extra: { signal?: AbortSignal; now?: () => number } = {}) {
    const repo = await makeRepo('deploy');
    const merged = await push(repo, 'squash merge');
    const root = await realpath(await mkdtemp(join(tmpdir(), 'tb-deploy-root-')));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const check = createDeployedCommitCheck({
      repositories: [{ id: 7, slug: 'app', defaultBranch: 'main', baseSha: merged }],
      targets: [{ repositoryId: 7, sha: merged }],
      mappings: [{ id: 7, path: repo.source, expectedRemote: repo.origin }],
      root,
      projectSlug: 'taskboard',
      ...extra,
    });
    const clone = join(root, 'projects', 'taskboard', 'repos', 'app');
    /** Each `git fetch` in the durable clone rewrites FETCH_HEAD. */
    const fetchHead = join(clone, '.git', 'FETCH_HEAD');
    const fetchedSinceLastCall = async (): Promise<boolean> => {
      const seen = await lstat(fetchHead).then(() => true, () => false);
      await rm(fetchHead, { force: true });
      return seen;
    };
    return { repo, merged, root, clone, check, fetchedSinceLastCall };
  }

  it('clones a missing durable clone and accepts the target and its descendants only', async () => {
    const { repo, merged, clone, check } = await setup();
    const newer = await push(repo, 'a later merge');
    await git(repo.source, 'checkout', '-b', 'other', repo.headSha);
    await git(repo.source, '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'other');
    await git(repo.source, 'push', 'origin', 'other');
    const unrelated = await git(repo.source, 'rev-parse', 'HEAD');

    await expect(check(newer)).resolves.toBe(true);
    await expect(check(newer.slice(0, 9).toUpperCase())).resolves.toBe(true);
    await expect(check(merged)).resolves.toBe(true);
    await expect(check(repo.headSha)).resolves.toBe(false); // older deploy or rollback
    await expect(check(unrelated)).resolves.toBe(false); // branch without the merge
    await expect(git(clone, 'remote', 'get-url', 'origin')).resolves.toBe(repo.origin);
  });

  it('fetches once for each new unknown commit, not on every poll', async () => {
    const { repo, check, fetchedSinceLastCall } = await setup();
    await expect(check('f'.repeat(40))).resolves.toBe(false);
    expect(await fetchedSinceLastCall()).toBe(true);
    await expect(check('f'.repeat(40))).resolves.toBe(false);
    expect(await fetchedSinceLastCall()).toBe(false);

    const newer = await push(repo, 'deployed after the clone');
    await expect(check(newer)).resolves.toBe(true);
    expect(await fetchedSinceLastCall()).toBe(true);
  });

  it('never accepts a non-hex value or a ref named like a commit', async () => {
    const { repo, check } = await setup();
    await push(repo, 'a later merge');
    await git(repo.source, 'push', 'origin', 'HEAD:refs/heads/abcdef1');
    await expect(check('--upload-pack=touch')).resolves.toBe(false);
    await expect(check('HEAD')).resolves.toBe(false);
    await expect(check('origin/main')).resolves.toBe(false);
    await expect(check('abcdef1')).resolves.toBe(false);
  });

  it('keeps answering false while git fails, and retries after a pause', async () => {
    let nowMs = 0;
    const { repo, check } = await setup({ now: () => nowMs });
    await expect(check('f'.repeat(40))).resolves.toBe(false); // creates the clone
    const newer = await push(repo, 'a later merge');
    await rm(repo.origin, { recursive: true, force: true });
    await expect(check(newer)).resolves.toBe(false);

    await exec('git', ['clone', '--bare', repo.source, repo.origin]);
    await git(repo.origin, 'update-ref', 'refs/heads/main', newer);
    await expect(check(newer)).resolves.toBe(false); // still inside the pause
    nowMs = 60_000;
    await expect(check(newer)).resolves.toBe(true);
  });

  it('runs no git once the run is aborted', async () => {
    const abort = new AbortController();
    abort.abort();
    const { merged, clone, check } = await setup({ signal: abort.signal });
    await expect(check(merged)).resolves.toBe(false);
    await expect(lstat(clone)).rejects.toThrow();
  });
});
