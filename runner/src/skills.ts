import { execFile } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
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

async function resolveSkillDir(packRoot: string, skillId: string): Promise<string> {
  if (!SKILL_ID_PATTERN.test(skillId)) {
    throw new Error(`skill id "${skillId}" is not a safe directory component`);
  }
  const nested = join(packRoot, 'skills', skillId);
  const flat = join(packRoot, skillId);
  for (const candidate of [nested, flat]) {
    const info = await stat(candidate).catch(() => null);
    if (info?.isDirectory()) return candidate;
  }
  throw new Error(`selected skill "${skillId}" is not present in the pinned pack`);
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
    packRoot = join(cloneTmp, 'pack');
  }

  try {
    await mkdir(input.destDir, { recursive: true });
    const destCanon = await realpath(input.destDir);
    refuseGlobalSkillHome(destCanon);

    const skillPaths: Record<string, string> = {};
    for (const skillId of input.skillIds) {
      const src = await resolveSkillDir(packRoot, skillId);
      const dest = join(destCanon, 'skills', skillId);
      await mkdir(join(destCanon, 'skills'), { recursive: true });
      await rm(dest, { recursive: true, force: true });
      await cp(src, dest, { recursive: true });
      skillPaths[skillId] = dest;
    }

    const alwaysOn = input.alwaysOnRulePath?.trim();
    if (alwaysOn) {
      assertSafeRelative(alwaysOn, 'always-on rule path');
      const src = join(packRoot, alwaysOn);
      const srcStat = await lstat(src).catch(() => null);
      if (!srcStat || srcStat.isSymbolicLink() || !srcStat.isFile()) {
        throw new Error(`always-on rule path "${alwaysOn}" is missing from the pinned pack`);
      }
      const dest = join(destCanon, alwaysOn);
      if (!isInside(dest, destCanon)) {
        throw new Error(`always-on rule path "${alwaysOn}" escapes the skill destination`);
      }
      await mkdir(dirname(dest), { recursive: true });
      await cp(src, dest);
      skillPaths[alwaysOn] = dest;
    }

    return { skillPaths };
  } finally {
    if (cloneTmp) {
      await rm(cloneTmp, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
