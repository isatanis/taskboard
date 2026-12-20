import { execFile } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

/**
 * Materialize a pinned skill pack into a destination the child can read.
 *
 * Production clones `gitUrl` / `packGitUrl` and verifies
 * `git rev-parse HEAD === pinSha`. Unit tests may copy from a local
 * `sourceDir` that already matches the pin. Only the selected skill ids
 * and the always-on rule path are copied — never the operator's global
 * Cursor or Claude skill homes.
 *
 * Standalone runner code: stdlib git via argv, no import from `src/server`.
 */

export interface MaterializeSkillsInput {
  packGitUrl?: string;
  gitUrl?: string;
  sourceDir?: string;
  pinSha: string | null;
  skillIds: string[];
  destDir: string;
  alwaysOnRulePath?: string | null;
  /**
   * destDir must realpath inside this managed/project root. Required when
   * materializing from `gitUrl` / `packGitUrl` (production clone path).
   */
  containmentRoot?: string;
}

export interface MaterializeSkillsResult {
  skillPaths: Record<string, string>;
}

const execFileAsync = promisify(execFile);
const SKILL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PIN_SHA_PATTERN = /^[0-9a-f]{40}$/i;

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

function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent + sep);
}

function refuseGlobalSkillHome(destDir: string): void {
  const home = homedir();
  const forbidden = [join(home, '.cursor', 'skills'), join(home, '.claude', 'skills')];
  const resolved = resolve(destDir);
  for (const dir of forbidden) {
    if (isInside(resolved, dir) || resolved === dir) {
      throw new Error(
        `refusing to materialize skills into the operator global skill home ${dir}`,
      );
    }
  }
}

function assertSafeRelative(path: string, label: string): void {
  if (
    path.trim() === '' ||
    isAbsolute(path) ||
    path.split(/[\\/]/).some((part) => part === '..' || part === '')
  ) {
    throw new Error(`${label} "${path}" is not a safe relative path`);
  }
}

/**
 * Walk every existing component from `root` to `target` with lstat so an
 * intermediate symlink cannot hide behind a later realpath of the leaf.
 */
async function assertNoSymlinkComponents(
  root: string,
  target: string,
  label: string,
): Promise<void> {
  const rootCanon = resolve(root);
  const targetAbs = resolve(target);
  if (targetAbs !== rootCanon && !isInside(targetAbs, rootCanon)) {
    throw new Error(`${label} ${target} escapes ${root}`);
  }
  if (targetAbs === rootCanon) return;
  const rel = relative(rootCanon, targetAbs);
  let current = rootCanon;
  for (const part of rel.split(sep)) {
    if (part === '' || part === '.') continue;
    current = join(current, part);
    const lst = await lstat(current).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return null;
      throw err;
    });
    if (!lst) return;
    if (lst.isSymbolicLink()) {
      throw new Error(`${label} ${current} is a symlink; refusing to follow it`);
    }
  }
}

/**
 * Walk every entry under `root` with lstat. A nested symlink is refused
 * even when the skill directory itself is a real directory.
 */
async function assertNoSymlinksInTree(root: string, label: string): Promise<void> {
  const lst = await lstat(root);
  if (lst.isSymbolicLink()) {
    throw new Error(`${label} ${root} is a symlink; refusing to follow it`);
  }
  if (!lst.isDirectory()) return;
  const entries = await readdir(root);
  for (const name of entries) {
    const child = join(root, name);
    const childLst = await lstat(child);
    if (childLst.isSymbolicLink()) {
      throw new Error(`${label} ${child} is a symlink; refusing to follow it`);
    }
    if (childLst.isDirectory()) {
      await assertNoSymlinksInTree(child, label);
    }
  }
}

async function assertContainedRealpath(
  path: string,
  root: string,
  label: string,
): Promise<string> {
  const canon = await realpath(path);
  const rootCanon = await realpath(root);
  if (!isInside(canon, rootCanon)) {
    throw new Error(`${label} ${path} escapes ${root}`);
  }
  return canon;
}

async function resolveSkillDir(packRoot: string, skillId: string): Promise<string> {
  if (!SKILL_ID_PATTERN.test(skillId)) {
    throw new Error(`skill id "${skillId}" is not a safe directory component`);
  }
  const nested = join(packRoot, 'skills', skillId);
  const flat = join(packRoot, skillId);
  for (const candidate of [nested, flat]) {
    const info = await lstat(candidate).catch(() => null);
    if (!info) continue;
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(
        `selected skill "${skillId}" is a symlink or not a directory in the pinned pack`,
      );
    }
    await assertNoSymlinkComponents(packRoot, candidate, `skill "${skillId}"`);
    const canon = await assertContainedRealpath(candidate, packRoot, `skill "${skillId}"`);
    if (canon === packRoot) {
      throw new Error(`selected skill "${skillId}" escapes the pinned pack`);
    }
    return candidate;
  }
  throw new Error(`selected skill "${skillId}" is not present in the pinned pack`);
}

async function resolveAlwaysOnSource(packRoot: string, alwaysOn: string): Promise<string> {
  assertSafeRelative(alwaysOn, 'always-on rule path');
  const src = join(packRoot, alwaysOn);
  await assertNoSymlinkComponents(packRoot, src, `always-on rule path "${alwaysOn}"`);
  const srcStat = await lstat(src).catch(() => null);
  if (!srcStat || srcStat.isSymbolicLink() || !srcStat.isFile()) {
    throw new Error(`always-on rule path "${alwaysOn}" is missing from the pinned pack`);
  }
  await assertContainedRealpath(src, packRoot, `always-on rule path "${alwaysOn}"`);
  return src;
}

async function ensureDestComponent(destRoot: string, target: string, label: string): Promise<void> {
  await assertNoSymlinkComponents(destRoot, target, label);
  const lst = await lstat(target).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT') return null;
    throw err;
  });
  if (lst?.isSymbolicLink()) {
    throw new Error(`${label} ${target} is a symlink; refusing to write through it`);
  }
}

/** Canonicalize `path`, including when the leaf does not exist yet. */
async function canonicalPathAllowMissing(path: string): Promise<string> {
  const abs = resolve(path);
  const missing: string[] = [];
  let current = abs;
  for (;;) {
    try {
      const canon = await realpath(current);
      return missing.length === 0 ? canon : join(canon, ...missing.reverse());
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      const parent = dirname(current);
      if (parent === current) return abs;
      missing.push(basename(current));
      current = parent;
    }
  }
}

async function proveDestInsideRoot(destDir: string, containmentRoot: string): Promise<void> {
  const rootCanon = await realpath(containmentRoot);
  // destDir may still be the unresolved temp path (`/var` vs `/private/var`
  // on macOS). Compare canonical forms so a contained dest is not refused.
  const destCanon = await canonicalPathAllowMissing(destDir);
  if (destCanon !== rootCanon && !isInside(destCanon, rootCanon)) {
    throw new Error(
      `skill destination ${destDir} escapes the managed root ${containmentRoot}`,
    );
  }
  await assertNoSymlinkComponents(rootCanon, destCanon, 'skill destination');
}

async function gitHead(cwd: string): Promise<string | null> {
  try {
    return await git(cwd, ['rev-parse', 'HEAD']);
  } catch {
    return null;
  }
}

async function clonePinnedPack(gitUrl: string, pinSha: string): Promise<string> {
  const tmp = await mkdtemp(join(tmpdir(), 'tb-skill-pack-'));
  try {
    await git(tmp, ['clone', '--no-checkout', gitUrl, 'pack']);
    const pack = join(tmp, 'pack');
    try {
      await git(pack, ['checkout', '--detach', pinSha]);
    } catch (err) {
      throw new Error(
        `skill pack pin ${pinSha} cannot be checked out: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const head = await git(pack, ['rev-parse', 'HEAD']);
    if (head !== pinSha) {
      throw new Error(
        `skill pack pin mismatch: git rev-parse HEAD is ${head}, expected ${pinSha}`,
      );
    }
    return tmp;
  } catch (err) {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

export async function materializeSkills(
  input: MaterializeSkillsInput,
): Promise<MaterializeSkillsResult> {
  const pinSha = input.pinSha?.trim() ?? '';
  if (pinSha === '' || !PIN_SHA_PATTERN.test(pinSha)) {
    throw new Error('skill pack pin SHA is missing or not a 40-character hex commit');
  }
  refuseGlobalSkillHome(input.destDir);

  const gitUrl = (input.gitUrl ?? input.packGitUrl)?.trim();
  const sourceDir = input.sourceDir?.trim();
  if (!sourceDir && !gitUrl) {
    throw new Error('skill pack source is missing: set sourceDir or gitUrl');
  }
  const containmentRoot = input.containmentRoot?.trim();
  if (!sourceDir && gitUrl && !containmentRoot) {
    throw new Error(
      'skill destination containment root is required when materializing from a git pack',
    );
  }

  let packRoot: string;
  let cloneTmp: string | undefined;
  if (sourceDir) {
    const info = await stat(sourceDir).catch(() => null);
    if (!info?.isDirectory()) {
      throw new Error(`skill pack sourceDir ${sourceDir} is not a directory`);
    }
    packRoot = await realpath(sourceDir);
    const head = await gitHead(packRoot);
    if (head !== null && head !== pinSha) {
      throw new Error(
        `skill pack pin mismatch: git rev-parse HEAD is ${head}, expected ${pinSha}`,
      );
    }
  } else {
    cloneTmp = await clonePinnedPack(gitUrl!, pinSha);
    packRoot = await realpath(join(cloneTmp, 'pack'));
  }

  try {
    if (containmentRoot) {
      await proveDestInsideRoot(input.destDir, containmentRoot);
    }

    const resolvedSkills: Array<{ skillId: string; src: string }> = [];
    for (const skillId of input.skillIds) {
      const src = await resolveSkillDir(packRoot, skillId);
      await assertNoSymlinksInTree(src, `skill "${skillId}"`);
      resolvedSkills.push({ skillId, src });
    }
    const alwaysOn = input.alwaysOnRulePath?.trim();
    const alwaysOnSrc = alwaysOn ? await resolveAlwaysOnSource(packRoot, alwaysOn) : null;

    const destExisting = await lstat(input.destDir).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return null;
      throw err;
    });
    if (destExisting?.isSymbolicLink()) {
      throw new Error(`skill destination ${input.destDir} is a symlink; refusing to write through it`);
    }
    await mkdir(input.destDir, { recursive: true });
    const destCanon = await realpath(input.destDir);
    refuseGlobalSkillHome(destCanon);
    if (containmentRoot) {
      const rootCanon = await realpath(containmentRoot);
      if (!isInside(destCanon, rootCanon)) {
        throw new Error(
          `skill destination ${input.destDir} escapes the managed root ${containmentRoot}`,
        );
      }
    }
    const destLst = await lstat(input.destDir);
    if (destLst.isSymbolicLink() || !destLst.isDirectory()) {
      throw new Error(`skill destination ${input.destDir} is a symlink or not a directory`);
    }

    const skillPaths: Record<string, string> = {};
    for (const { skillId, src } of resolvedSkills) {
      const skillsDir = join(destCanon, 'skills');
      const dest = join(skillsDir, skillId);
      await ensureDestComponent(destCanon, skillsDir, 'skill destination skills directory');
      await mkdir(skillsDir, { recursive: true });
      await ensureDestComponent(destCanon, dest, `skill destination "${skillId}"`);
      await rm(dest, { recursive: true, force: true });
      await ensureDestComponent(destCanon, dest, `skill destination "${skillId}"`);
      await cp(src, dest, { recursive: true, dereference: false });
      const copied = await lstat(dest);
      if (copied.isSymbolicLink() || !copied.isDirectory()) {
        throw new Error(`skill destination "${skillId}" was not materialized as a real directory`);
      }
      await assertNoSymlinksInTree(dest, `skill destination "${skillId}"`);
      await assertContainedRealpath(dest, destCanon, `skill destination "${skillId}"`);
      skillPaths[skillId] = dest;
    }

    if (alwaysOn && alwaysOnSrc) {
      const dest = join(destCanon, alwaysOn);
      if (!isInside(dest, destCanon)) {
        throw new Error(`always-on rule path "${alwaysOn}" escapes the skill destination`);
      }
      await ensureDestComponent(destCanon, dirname(dest), `always-on destination "${alwaysOn}"`);
      await mkdir(dirname(dest), { recursive: true });
      await ensureDestComponent(destCanon, dest, `always-on destination "${alwaysOn}"`);
      await cp(alwaysOnSrc, dest, { dereference: false });
      const copied = await lstat(dest);
      if (copied.isSymbolicLink() || !copied.isFile()) {
        throw new Error(`always-on rule path "${alwaysOn}" was not materialized as a real file`);
      }
      await assertContainedRealpath(dest, destCanon, `always-on destination "${alwaysOn}"`);
      skillPaths[alwaysOn] = dest;
    }

    return { skillPaths };
  } finally {
    if (cloneTmp) {
      await rm(cloneTmp, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
