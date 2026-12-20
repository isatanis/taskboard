import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, symlink, rm, readdir, realpath, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  WorkspaceSetupError,
  prepareWorkspace,
  type ManagedWork,
  type RunnerRepositoryMapping,
} from '../../runner/src/workspace.js';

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

describe('prepareWorkspace', () => {
  it('provisions two concurrent runs in one repo without touching the primary checkout', async () => {
    const repo = await makeRepo('concurrent');
    const root = await managedRoot();
    const mappings: RunnerRepositoryMapping[] = [
      { id: 7, path: repo.source, expectedRemote: repo.origin },
    ];
    const before = await currentHead(repo.source);

    const [first, second] = await Promise.all([
      prepareWorkspace(work(41, [repoRef(7, 'app')]), mappings, { root }),
      prepareWorkspace(work(42, [repoRef(7, 'app')]), mappings, { root }),
    ]);

    expect(first.cwd).not.toBe(second.cwd);
    expect(first.cwd).not.toBe(repo.source);
    expect(second.cwd).not.toBe(repo.source);
    expect(await currentHead(first.cwd)).toBe(repo.headSha);
    expect(await currentHead(second.cwd)).toBe(repo.headSha);
    expect(first.revisions[7]).toBe(repo.headSha);
    expect(first.pathsByRepositoryId[7]).toBe(first.cwd);
    expect(await currentHead(repo.source)).toBe(before);
    // The primary working copy still sits on its original branch.
    expect(await git(repo.source, 'branch', '--show-current')).toBe('main');

    await first.cleanup();
    await second.cleanup();
    expect(await worktreeList(repo.source)).toContain(repo.source);
    expect((await worktreeList(repo.source)).match(/worktree /g)).toHaveLength(1);
  });

  it('does not include a dirty primary workspace in the fresh worktree', async () => {
    const repo = await makeRepo('dirty');
    const root = await managedRoot();
    await writeFile(join(repo.source, 'file.txt'), 'uncommitted\n');
    await writeFile(join(repo.source, 'scratch.txt'), 'uncommitted\n');

    const prepared = await prepareWorkspace(work(43, [repoRef(7, 'app')]), [
      { id: 7, path: repo.source, expectedRemote: repo.origin },
    ], { root });

    expect(await readFile(join(prepared.cwd, 'file.txt'), 'utf8')).toBe('base\n');
    await expect(readFile(join(prepared.cwd, 'scratch.txt'), 'utf8')).rejects.toThrow();
    // The operator's uncommitted work is untouched in the primary checkout.
    expect(await readFile(join(repo.source, 'file.txt'), 'utf8')).toBe('uncommitted\n');
    await prepared.cleanup();
  });

  it('resolves an explicit baseSha and refuses an unknown SHA before creating anything', async () => {
    const repo = await makeRepo('sha');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];

    const prepared = await prepareWorkspace(
      work(44, [repoRef(7, 'app', repo.headSha)]),
      mappings,
      { root },
    );
    expect(prepared.revisions[7]).toBe(repo.headSha);
    await prepared.cleanup();

    const unknown = 'f'.repeat(40);
    const err = await prepareWorkspace(work(45, [repoRef(7, 'app', unknown)]), mappings, {
      root,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceSetupError);
    expect((err as WorkspaceSetupError).code).toBe('WORKSPACE_SETUP_BLOCKED');
    expect((err as WorkspaceSetupError).repositoryId).toBe(7);
    expect(await readdir(root)).toHaveLength(0);
  });

  it('refuses the wrong repository (remote identity mismatch)', async () => {
    const repo = await makeRepo('wrong');
    const other = await makeRepo('wrong-other');
    const root = await managedRoot();

    const err = await prepareWorkspace(work(46, [repoRef(7, 'app')]), [
      { id: 7, path: repo.source, expectedRemote: other.origin },
    ], { root }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(WorkspaceSetupError);
    expect((err as Error).message).toContain('remote');
    expect(await readdir(root)).toHaveLength(0);
  });

  it('returns a typed setup block when a repository has no local mapping', async () => {
    const root = await managedRoot();
    const err = await prepareWorkspace(work(47, [repoRef(7, 'app')]), [], { root }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(WorkspaceSetupError);
    expect((err as WorkspaceSetupError).code).toBe('WORKSPACE_SETUP_BLOCKED');
    expect((err as WorkspaceSetupError).repositoryId).toBe(7);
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
    await git(source, 'add', '.');
    await git(source, '-c', 'commit.gpgsign=false', 'commit', '-m', 'base');
    const root = await managedRoot();

    const err = await prepareWorkspace(work(48, [repoRef(7, 'app')]), [
      { id: 7, path: source, expectedRemote: 'origin-that-does-not-exist' },
    ], { root }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(WorkspaceSetupError);
    expect((err as Error).message).toMatch(/sync|remote-tracking/i);
    expect(await readdir(root)).toHaveLength(0);
  });

  it('unwinds clean worktrees from earlier repositories on a multi-repo partial failure', async () => {
    const first = await makeRepo('multi-a');
    const second = await makeRepo('multi-b');
    const root = await managedRoot();
    // Pre-create the second repo's run branch so its `worktree add -b` fails.
    await git(second.source, 'branch', 'IS-12-r49-8', second.headSha);

    const err = await prepareWorkspace(
      work(49, [repoRef(7, 'app'), repoRef(8, 'lib')]),
      [
        { id: 7, path: first.source, expectedRemote: first.origin },
        { id: 8, path: second.source, expectedRemote: second.origin },
      ],
      { root },
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(WorkspaceSetupError);
    expect((err as WorkspaceSetupError).repositoryId).toBe(8);
    // First repo's worktree was unwound (clean). The failed candidate's
    // pre-existing branch is residue and must be reported, never silent —
    // and never force-deleted.
    expect((await worktreeList(first.source)).match(/worktree /g)).toHaveLength(1);
    expect((err as WorkspaceSetupError).removedPaths).toHaveLength(1);
    expect((err as WorkspaceSetupError).retainedPaths).toEqual([
      join(await realpath(root), 'run-49-IS-12', '8-lib'),
    ]);
    expect(await git(second.source, 'branch', '--list', 'IS-12-r49-8')).toContain('IS-12-r49-8');
  });

  it('resumes from a verified handoff commit on a fresh branch', async () => {
    const repo = await makeRepo('resume');
    const root = await managedRoot();
    // Simulate the previous attempt's committed handoff on its run branch.
    await git(repo.source, 'checkout', '-b', 'IS-12-r50-7');
    await writeFile(join(repo.source, 'handoff.txt'), 'saved\n');
    await git(repo.source, 'add', '.');
    await git(repo.source, '-c', 'commit.gpgsign=false', 'commit', '-m', 'handoff');
    const handoffSha = await currentHead(repo.source);
    await git(repo.source, 'checkout', 'main');

    const prepared = await prepareWorkspace(work(51, [repoRef(7, 'app')]), [
      { id: 7, path: repo.source, expectedRemote: repo.origin },
    ], { root, resume: [{ repositoryId: 7, sha: handoffSha, branch: 'IS-12-r50-7' }] });

    expect(prepared.revisions[7]).toBe(handoffSha);
    expect(await currentHead(prepared.cwd)).toBe(handoffSha);
    expect(await git(prepared.cwd, 'branch', '--show-current')).toBe('IS-12-r51-7');
    await prepared.cleanup();
  });

  it('refuses a resume SHA that does not belong to the expected repository', async () => {
    const repo = await makeRepo('resume-bad');
    const root = await managedRoot();
    const err = await prepareWorkspace(work(52, [repoRef(7, 'app')]), [
      { id: 7, path: repo.source, expectedRemote: repo.origin },
    ], { root, resume: [{ repositoryId: 7, sha: 'e'.repeat(40) }] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceSetupError);
    expect(await readdir(root)).toHaveLength(0);
  });

  it('retains a dirty worktree on cleanup and reports its recovery location', async () => {
    const repo = await makeRepo('retain');
    const root = await managedRoot();
    const prepared = await prepareWorkspace(work(53, [repoRef(7, 'app')]), [
      { id: 7, path: repo.source, expectedRemote: repo.origin },
    ], { root });
    await writeFile(join(prepared.cwd, 'wip.txt'), 'unsaved\n');

    const result = await prepared.cleanup();
    expect(result.retainedPaths).toEqual([prepared.cwd]);
    expect(result.removedPaths).toEqual([]);
    await expect(readFile(join(prepared.cwd, 'wip.txt'), 'utf8')).resolves.toBe('unsaved\n');
    // Branch is never force-deleted either.
    expect(await git(repo.source, 'branch', '--list', 'IS-12-r53-7')).toContain('IS-12-r53-7');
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
      { root },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceSetupError);
    expect(await readdir(root)).toHaveLength(0);
  });

  it('refuses a symlinked run directory escaping the managed root', async () => {
    const repo = await makeRepo('escape');
    const root = await managedRoot();
    const outside = await mkdtemp(join(tmpdir(), 'tb-3b-outside-'));
    cleanups.push(() => rm(outside, { recursive: true, force: true }));
    await symlink(outside, join(root, 'run-55-IS-12'), 'dir');

    const err = await prepareWorkspace(work(55, [repoRef(7, 'app')]), [
      { id: 7, path: repo.source, expectedRemote: repo.origin },
    ], { root }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(WorkspaceSetupError);
    expect(await readdir(outside)).toHaveLength(0);
  });

  it('carries uncommitted retained work even when resume names the previous worktree', async () => {
    const repo = await makeRepo('held');
    const root = await managedRoot();
    const first = await prepareWorkspace(work(57, [repoRef(7, 'app')]), [
      { id: 7, path: repo.source, expectedRemote: repo.origin },
    ], { root });
    await writeFile(join(first.cwd, 'unsaved.txt'), 'only here\n');

    const retry = await prepareWorkspace(work(58, [repoRef(7, 'app')]), [
      { id: 7, path: repo.source, expectedRemote: repo.origin },
    ], {
      root,
      resume: [{ repositoryId: 7, sha: repo.headSha, previousWorktreePath: first.cwd }],
    });

    expect(await readFile(join(retry.cwd, 'unsaved.txt'), 'utf8')).toBe('only here\n');
    expect(retry.continuedFromPrevious).toBe(true);
    const result = await first.cleanup();
    expect(result.retainedPaths).toEqual([first.cwd]);
    await retry.cleanup();
  });

  it('carries uncommitted work from a retained previous run into the retry worktree', async () => {
    const repo = await makeRepo('carry');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const first = await prepareWorkspace(work(71, [repoRef(7, 'app')]), mappings, { root });
    await writeFile(join(first.cwd, 'file.txt'), 'continued\n');
    await writeFile(join(first.cwd, 'unsaved.txt'), 'only here\n');
    const retained = await first.cleanup();
    expect(retained.retainedPaths).toEqual([first.cwd]);

    const retry = await prepareWorkspace(work(72, [repoRef(7, 'app')]), mappings, { root });
    expect(retry.cwd).not.toBe(first.cwd);
    expect(await readFile(join(retry.cwd, 'file.txt'), 'utf8')).toBe('continued\n');
    expect(await readFile(join(retry.cwd, 'unsaved.txt'), 'utf8')).toBe('only here\n');
    expect(retry.continuedFromPrevious).toBe(true);
    expect(await readFile(join(first.cwd, 'unsaved.txt'), 'utf8')).toBe('only here\n');
    await retry.cleanup();
  });

  it('carries an unpushed commit from the previous run into the retry worktree', async () => {
    const repo = await makeRepo('carry-commit');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const first = await prepareWorkspace(work(73, [repoRef(7, 'app')]), mappings, { root });
    await writeFile(join(first.cwd, 'file.txt'), 'committed locally\n');
    await git(first.cwd, 'add', 'file.txt');
    await git(first.cwd, '-c', 'commit.gpgsign=false', 'commit', '-m', 'wip');
    const localSha = await currentHead(first.cwd);
    const retained = await first.cleanup();
    expect(retained.retainedPaths).toEqual([first.cwd]);

    const retry = await prepareWorkspace(work(74, [repoRef(7, 'app')]), mappings, { root });
    expect(await currentHead(retry.cwd)).toBe(localSha);
    expect(await readFile(join(retry.cwd, 'file.txt'), 'utf8')).toBe('committed locally\n');
    expect(retry.revisions[7]).toBe(localSha);
    expect(retry.continuedFromPrevious).toBe(true);
    await retry.cleanup();
  });

  it('does not carry retained work from a different issue key', async () => {
    const repo = await makeRepo('other-issue');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const first = await prepareWorkspace(work(75, [repoRef(7, 'app')], 'IS-12'), mappings, { root });
    await writeFile(join(first.cwd, 'unsaved.txt'), 'other issue\n');
    await first.cleanup();

    const other = await prepareWorkspace(work(76, [repoRef(7, 'app')], 'IS-13'), mappings, { root });
    await expect(readFile(join(other.cwd, 'unsaved.txt'), 'utf8')).rejects.toThrow();
    expect(other.continuedFromPrevious).toBe(false);
    await other.cleanup();
  });

  it('carries retained project-layout work into the next run directory', async () => {
    const repo = await makeRepo('project-carry');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const first = await prepareWorkspace(work(77, [repoRef(7, 'app')]), mappings, {
      root,
      projectSlug: 'taskboard',
    });
    await writeFile(join(first.cwd, 'unsaved.txt'), 'project layout\n');
    await first.cleanup();

    const retry = await prepareWorkspace(work(78, [repoRef(7, 'app')]), mappings, {
      root,
      projectSlug: 'taskboard',
    });
    expect(retry.cwd).toContain(join('runs', 'IS-12-r78'));
    expect(await readFile(join(retry.cwd, 'unsaved.txt'), 'utf8')).toBe('project layout\n');
    expect(retry.continuedFromPrevious).toBe(true);
    await retry.cleanup();
  });

  it('carries nested leftover files from the previous run into the retry worktree', async () => {
    const repo = await makeRepo('carry-nested');
    await mkdir(join(repo.source, 'src'));
    await writeFile(join(repo.source, 'src', 'app.ts'), 'export const n = 1;\n');
    await git(repo.source, 'add', 'src/app.ts');
    await git(repo.source, '-c', 'commit.gpgsign=false', 'commit', '-m', 'nested');
    await git(repo.source, 'push', 'origin', 'main');

    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const first = await prepareWorkspace(work(90, [repoRef(7, 'app')]), mappings, { root });
    await writeFile(join(first.cwd, 'src', 'app.ts'), 'export const n = 2;\n');
    await mkdir(join(first.cwd, 'notes'));
    await writeFile(join(first.cwd, 'notes', 'file.txt'), 'nested leftover\n');
    await first.cleanup();

    const retry = await prepareWorkspace(work(91, [repoRef(7, 'app')]), mappings, { root });
    expect(await readFile(join(retry.cwd, 'src', 'app.ts'), 'utf8')).toBe('export const n = 2;\n');
    expect(await readFile(join(retry.cwd, 'notes', 'file.txt'), 'utf8')).toBe('nested leftover\n');
    expect(await readFile(join(retry.cwd, 'file.txt'), 'utf8')).toBe('base\n');
    expect(retry.continuedFromPrevious).toBe(true);
    await retry.cleanup();
  });

  it('carries a nested deletion from the previous run into the retry worktree', async () => {
    const repo = await makeRepo('carry-nested-del');
    await mkdir(join(repo.source, 'src'));
    await writeFile(join(repo.source, 'src', 'app.ts'), 'export const n = 1;\n');
    await git(repo.source, 'add', 'src/app.ts');
    await git(repo.source, '-c', 'commit.gpgsign=false', 'commit', '-m', 'nested');
    await git(repo.source, 'push', 'origin', 'main');

    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const first = await prepareWorkspace(work(92, [repoRef(7, 'app')]), mappings, { root });
    await rm(join(first.cwd, 'src', 'app.ts'));
    await first.cleanup();

    const retry = await prepareWorkspace(work(93, [repoRef(7, 'app')]), mappings, { root });
    await expect(readFile(join(retry.cwd, 'src', 'app.ts'), 'utf8')).rejects.toThrow();
    expect(retry.continuedFromPrevious).toBe(true);
    await retry.cleanup();
  });

  it('does not let a failed research carry hide the complete previous research directory', async () => {
    const root = await managedRoot();
    const first = await prepareWorkspace(work(94, []), [], { root });
    await writeFile(join(first.cwd, 'notes.md'), 'complete research\n');
    await symlink(join(first.cwd, 'notes.md'), join(first.cwd, 'link.md'));
    await first.cleanup();

    const failed = await prepareWorkspace(work(95, []), [], { root }).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(WorkspaceSetupError);
    expect((failed as WorkspaceSetupError).code).toBe('WORKSPACE_HELD');

    const later = await prepareWorkspace(work(96, []), [], { root }).catch((e: unknown) => e);
    expect(later).toBeInstanceOf(WorkspaceSetupError);
    expect((later as WorkspaceSetupError).code).toBe('WORKSPACE_HELD');
    expect(await readFile(join(first.cwd, 'notes.md'), 'utf8')).toBe('complete research\n');
  });

  it('does not follow a retry-worktree symlink when the previous attempt replaced it with a file', async () => {
    const repo = await makeRepo('carry-dest-symlink');
    const outside = await mkdtemp(join(tmpdir(), 'tb-3b-carry-outside-'));
    cleanups.push(() => rm(outside, { recursive: true, force: true }));
    const outsideFile = join(outside, 'secret.txt');
    await writeFile(outsideFile, 'keep-outside\n');
    await symlink(outsideFile, join(repo.source, 'link.txt'));
    await git(repo.source, 'add', 'link.txt');
    await git(repo.source, '-c', 'commit.gpgsign=false', 'commit', '-m', 'symlink');
    await git(repo.source, 'push', 'origin', 'main');

    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const first = await prepareWorkspace(work(81, [repoRef(7, 'app')]), mappings, { root });
    await rm(join(first.cwd, 'link.txt'));
    await writeFile(join(first.cwd, 'link.txt'), 'from-implementer\n');
    await first.cleanup();

    const retry = await prepareWorkspace(work(82, [repoRef(7, 'app')]), mappings, { root });
    expect(await readFile(outsideFile, 'utf8')).toBe('keep-outside\n');
    expect((await lstat(join(retry.cwd, 'link.txt'))).isSymbolicLink()).toBe(false);
    expect(await readFile(join(retry.cwd, 'link.txt'), 'utf8')).toBe('from-implementer\n');
    expect(retry.continuedFromPrevious).toBe(true);
    await retry.cleanup();
  });

  it('does not treat a half-copied failed retry as the next attempt source', async () => {
    const repo = await makeRepo('carry-half');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const first = await prepareWorkspace(work(83, [repoRef(7, 'app')]), mappings, { root });
    await writeFile(join(first.cwd, 'aaa-complete.txt'), 'complete-a\n');
    await writeFile(join(first.cwd, 'mmm-also.txt'), 'complete-m\n');
    await symlink(join(first.cwd, 'aaa-complete.txt'), join(first.cwd, 'zzz-link'));
    await first.cleanup();

    const failed = await prepareWorkspace(work(84, [repoRef(7, 'app')]), mappings, { root }).catch(
      (e: unknown) => e,
    );
    expect(failed).toBeInstanceOf(WorkspaceSetupError);
    expect((failed as WorkspaceSetupError).code).toBe('WORKSPACE_HELD');

    const later = await prepareWorkspace(work(85, [repoRef(7, 'app')]), mappings, { root }).catch(
      (e: unknown) => e,
    );
    expect(later).toBeInstanceOf(WorkspaceSetupError);
    expect((later as WorkspaceSetupError).code).toBe('WORKSPACE_HELD');
    expect(await readFile(join(first.cwd, 'aaa-complete.txt'), 'utf8')).toBe('complete-a\n');
    expect(await readFile(join(first.cwd, 'mmm-also.txt'), 'utf8')).toBe('complete-m\n');
  });

  it('retains a retry worktree that only carried an unpushed commit', async () => {
    const repo = await makeRepo('carry-retain');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const first = await prepareWorkspace(work(86, [repoRef(7, 'app')]), mappings, { root });
    await writeFile(join(first.cwd, 'file.txt'), 'committed locally\n');
    await git(first.cwd, 'add', 'file.txt');
    await git(first.cwd, '-c', 'commit.gpgsign=false', 'commit', '-m', 'wip');
    const localSha = await currentHead(first.cwd);
    await first.cleanup();

    const retry = await prepareWorkspace(work(87, [repoRef(7, 'app')]), mappings, { root });
    expect(await currentHead(retry.cwd)).toBe(localSha);
    const cleaned = await retry.cleanup();
    expect(cleaned.retainedPaths).toEqual([retry.cwd]);
    expect(cleaned.removedPaths).toEqual([]);
    expect(await currentHead(retry.cwd)).toBe(localSha);
  });

  it('does not carry implementer leftovers into a read-only retry', async () => {
    const repo = await makeRepo('carry-readonly');
    const root = await managedRoot();
    const mappings = [{ id: 7, path: repo.source, expectedRemote: repo.origin }];
    const first = await prepareWorkspace(work(88, [repoRef(7, 'app')]), mappings, { root });
    await writeFile(join(first.cwd, 'unsaved.txt'), 'implementer dirt\n');
    await first.cleanup();

    const review = await prepareWorkspace(work(89, [repoRef(7, 'app')]), mappings, {
      root,
      readOnly: true,
    });
    await expect(readFile(join(review.cwd, 'unsaved.txt'), 'utf8')).rejects.toThrow();
    expect(review.continuedFromPrevious).toBe(false);
    await review.cleanup();
  });

  it('retains (never removes) a worktree destination swapped for a symlink before cleanup', async () => {
    const repo = await makeRepo('symlink-swap');
    const root = await managedRoot();
    const prepared = await prepareWorkspace(work(61, [repoRef(7, 'app')]), [
      { id: 7, path: repo.source, expectedRemote: repo.origin },
    ], { root });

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

  it('refuses a managed root inside a mapped source checkout (bidirectional overlap)', async () => {
    const repo = await makeRepo('root-inside');
    const rootInside = join(repo.source, 'tb-runs');
    const err = await prepareWorkspace(work(62, [repoRef(7, 'app')]), [
      { id: 7, path: repo.source, expectedRemote: repo.origin },
    ], { root: rootInside }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(WorkspaceSetupError);
    expect((err as WorkspaceSetupError).code).toBe('WORKSPACE_SETUP_BLOCKED');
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
      { root },
    ).catch((e: unknown) => e);
    expect(badId).toBeInstanceOf(WorkspaceSetupError);
    expect((badId as Error).message).toMatch(/positive integer/);

    const undefinedSha = await prepareWorkspace(
      work(64, [{ ...repoRef(7, 'app'), baseSha: undefined as unknown as null }]),
      mappings,
      { root },
    ).catch((e: unknown) => e);
    expect(undefinedSha).toBeInstanceOf(WorkspaceSetupError);
    expect((undefinedSha as Error).message).toContain('baseSha');

    for (const defaultBranch of ['a@{b', 'a~b', 'a:b', 'a/', 'a.lock']) {
      const err = await prepareWorkspace(
        work(65, [{ ...repoRef(7, 'app'), defaultBranch }]),
        mappings,
        { root },
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(WorkspaceSetupError);
      expect((err as Error).message).toContain('not a usable branch name');
    }
  });

  it('read-only provisioning (7C reviews) checks out detached at the exact revision with no branch', async () => {
    const repo = await makeRepo('readonly');
    const root = await managedRoot();
    const prepared = await prepareWorkspace(
      work(71, [repoRef(7, 'app', repo.headSha)]),
      [{ id: 7, path: repo.source, expectedRemote: repo.origin }],
      { root, readOnly: true },
    );

    expect(await currentHead(prepared.cwd)).toBe(repo.headSha);
    // Detached HEAD: no current branch, and no run branch was created.
    expect(await git(prepared.cwd, 'branch', '--show-current')).toBe('');
    expect(await git(repo.source, 'branch', '--list')).not.toContain('IS-12-r71-7');
    expect(prepared.revisions[7]).toBe(repo.headSha);

    await prepared.cleanup();
    expect(await worktreeList(repo.source)).toContain(repo.source);
    expect((await worktreeList(repo.source)).match(/worktree /g)).toHaveLength(1);
  });

  it('creates an empty directory for repo-less work', async () => {
    const root = await managedRoot();
    const prepared = await prepareWorkspace(work(56, []), [], { root });
    expect(prepared.pathsByRepositoryId).toEqual({});
    expect(prepared.revisions).toEqual({});
    expect(prepared.cwd.startsWith(await realpath(root))).toBe(true);
    expect(await readdir(prepared.cwd)).toEqual([]);
    await prepared.cleanup();
  });

  it('creates the run under the project workspace', async () => {
    const repo = await makeRepo('project-layout');
    const root = await managedRoot();
    const mappings: RunnerRepositoryMapping[] = [
      { id: 7, path: repo.source, expectedRemote: repo.origin },
    ];
    const before = await currentHead(repo.source);

    const prepared = await prepareWorkspace(work(81, [repoRef(7, 'app')]), mappings, {
      root,
      projectSlug: 'taskboard',
    });

    expect(prepared.cwd.startsWith(join(await realpath(root), 'projects', 'taskboard', 'runs'))).toBe(
      true,
    );
    expect(prepared.cwd).toContain(join('runs', 'IS-12-r81'));
    expect(await currentHead(repo.source)).toBe(before);
    expect(await git(repo.source, 'branch', '--show-current')).toBe('main');
    expect((await worktreeList(repo.source)).match(/worktree /g)).toHaveLength(1);

    const durable = join(await realpath(root), 'projects', 'taskboard', 'repos', 'app');
    expect(await git(durable, 'rev-parse', '--is-inside-work-tree')).toBe('true');
    expect(await git(durable, 'remote', 'get-url', 'origin')).toBe(repo.origin);
    expect(await worktreeList(durable)).toContain(prepared.cwd);
    expect(await git(durable, 'branch', '--list', 'IS-12-r81-7')).toContain('IS-12-r81-7');
    await prepared.cleanup();
  });

  it('provisions a project review worktree from the durable clone', async () => {
    const repo = await makeRepo('project-readonly');
    const root = await managedRoot();
    const prepared = await prepareWorkspace(work(87, [repoRef(7, 'app', repo.headSha)]), [
      { id: 7, path: repo.source, expectedRemote: repo.origin },
    ], { root, projectSlug: 'taskboard', readOnly: true });

    const durable = join(await realpath(root), 'projects', 'taskboard', 'repos', 'app');
    expect(await currentHead(prepared.cwd)).toBe(repo.headSha);
    expect(await git(prepared.cwd, 'branch', '--show-current')).toBe('');
    expect(await git(durable, 'branch', '--list')).not.toContain('IS-12-r87-7');
    expect(await git(repo.source, 'branch', '--list')).not.toContain('IS-12-r87-7');
    expect((await worktreeList(repo.source)).match(/worktree /g)).toHaveLength(1);
    expect(await worktreeList(durable)).toContain(prepared.cwd);
    await prepared.cleanup();
  });

  it('resumes a project handoff that exists only on the durable clone', async () => {
    const repo = await makeRepo('project-resume');
    const root = await managedRoot();
    const mappings: RunnerRepositoryMapping[] = [
      { id: 7, path: repo.source, expectedRemote: repo.origin },
    ];
    const first = await prepareWorkspace(work(88, [repoRef(7, 'app')]), mappings, {
      root,
      projectSlug: 'taskboard',
    });
    await git(first.cwd, 'config', 'user.email', 'test@example.invalid');
    await git(first.cwd, 'config', 'user.name', 'Test');
    await writeFile(join(first.cwd, 'handoff.txt'), 'saved\n');
    await git(first.cwd, 'add', '.');
    await git(first.cwd, '-c', 'commit.gpgsign=false', 'commit', '-m', 'handoff');
    const handoffSha = await currentHead(first.cwd);
    const branch = await git(first.cwd, 'branch', '--show-current');
    await first.cleanup();

    expect(await git(repo.source, 'cat-file', '-t', handoffSha).catch(() => 'missing')).toBe(
      'missing',
    );

    const resumed = await prepareWorkspace(work(89, [repoRef(7, 'app')]), mappings, {
      root,
      projectSlug: 'taskboard',
      resume: [{ repositoryId: 7, sha: handoffSha, branch }],
    });
    expect(resumed.revisions[7]).toBe(handoffSha);
    expect(await currentHead(resumed.cwd)).toBe(handoffSha);
    expect(await readFile(join(resumed.cwd, 'handoff.txt'), 'utf8')).toBe('saved\n');
    expect((await worktreeList(repo.source)).match(/worktree /g)).toHaveLength(1);
    await resumed.cleanup();
  });

  it('fetches a newer mapped revision into an existing durable clone', async () => {
    const repo = await makeRepo('durable-fetch');
    const root = await managedRoot();
    const mappings: RunnerRepositoryMapping[] = [
      { id: 7, path: repo.source, expectedRemote: repo.origin },
    ];
    const first = await prepareWorkspace(work(90, [repoRef(7, 'app')]), mappings, {
      root,
      projectSlug: 'taskboard',
    });
    await first.cleanup();

    await writeFile(join(repo.source, 'later.txt'), 'later\n');
    await git(repo.source, 'add', '.');
    await git(repo.source, '-c', 'commit.gpgsign=false', 'commit', '-m', 'later');
    await git(repo.source, 'push', 'origin', 'main');
    await git(repo.source, 'fetch', 'origin');
    const laterSha = await currentHead(repo.source);

    const second = await prepareWorkspace(work(91, [repoRef(7, 'app')]), mappings, {
      root,
      projectSlug: 'taskboard',
    });
    const durable = join(await realpath(root), 'projects', 'taskboard', 'repos', 'app');
    expect(second.revisions[7]).toBe(laterSha);
    expect(await currentHead(second.cwd)).toBe(laterSha);
    expect(await git(durable, 'cat-file', '-t', laterSha)).toBe('commit');
    expect((await worktreeList(repo.source)).match(/worktree /g)).toHaveLength(1);
    await second.cleanup();
  });

  it('reuses the durable project clone as the worktree fetch source', async () => {
    const repo = await makeRepo('durable-reuse');
    const root = await managedRoot();
    const mappings: RunnerRepositoryMapping[] = [
      { id: 7, path: repo.source, expectedRemote: repo.origin },
    ];
    const first = await prepareWorkspace(work(85, [repoRef(7, 'app')]), mappings, {
      root,
      projectSlug: 'taskboard',
    });
    await first.cleanup();
    const durable = join(await realpath(root), 'projects', 'taskboard', 'repos', 'app');
    const durableHead = await currentHead(durable);

    const second = await prepareWorkspace(work(86, [repoRef(7, 'app')]), mappings, {
      root,
      projectSlug: 'taskboard',
    });
    expect(await currentHead(durable)).toBe(durableHead);
    expect(await worktreeList(durable)).toContain(second.cwd);
    expect((await worktreeList(repo.source)).match(/worktree /g)).toHaveLength(1);
    await second.cleanup();
  });

  it('keeps the legacy run directory when projectSlug is absent', async () => {
    const repo = await makeRepo('legacy-layout');
    const root = await managedRoot();
    const prepared = await prepareWorkspace(work(82, [repoRef(7, 'app')]), [
      { id: 7, path: repo.source, expectedRemote: repo.origin },
    ], { root });
    expect(prepared.cwd.startsWith(join(await realpath(root), 'run-82-IS-12'))).toBe(true);
    await prepared.cleanup();
  });

  it('refuses an unsafe projectSlug before creating a workspace', async () => {
    const repo = await makeRepo('bad-slug');
    const root = await managedRoot();
    const err = await prepareWorkspace(work(83, [repoRef(7, 'app')]), [
      { id: 7, path: repo.source, expectedRemote: repo.origin },
    ], { root, projectSlug: '../escape' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceSetupError);
    expect((err as WorkspaceSetupError).code).toBe('WORKSPACE_SETUP_BLOCKED');
    expect(await readdir(root)).toHaveLength(0);
  });

  it('does not create project directories through a projects symlink outside the managed root', async () => {
    const repo = await makeRepo('projects-symlink');
    const root = await managedRoot();
    const outside = await mkdtemp(join(tmpdir(), 'tb-3b-projects-outside-'));
    cleanups.push(() => rm(outside, { recursive: true, force: true }));
    await symlink(outside, join(root, 'projects'), 'dir');

    const err = await prepareWorkspace(work(84, [repoRef(7, 'app')]), [
      { id: 7, path: repo.source, expectedRemote: repo.origin },
    ], { root, projectSlug: 'taskboard' }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(WorkspaceSetupError);
    expect((err as WorkspaceSetupError).code).toBe('WORKSPACE_SETUP_BLOCKED');
    expect(await readdir(outside)).toHaveLength(0);
  });
});
