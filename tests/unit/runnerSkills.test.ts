import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir, symlink, lstat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { materializeSkills } from '../../runner/src/skills.js';
import { withSkillAppendix } from '../../runner/src/prompt.js';

const exec = promisify(execFile);

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `tb-skills-${label}-`));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeSkill(pack: string, id: string, body: string): Promise<void> {
  const dir = join(pack, 'skills', id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), body);
}

async function makeFixturePack(): Promise<{ pack: string; sha: string }> {
  const pack = await tempDir('pack');
  await writeSkill(pack, 'pre-pr-gate', '# pre-pr-gate\n');
  await writeSkill(pack, 'team-pr-review', '# team-pr-review\n');
  await mkdir(join(pack, 'skills', 'agent-onboard'), { recursive: true });
  await writeFile(join(pack, 'skills', 'agent-onboard', 'agent-autonomy.md'), '# always on\n');
  await exec('git', ['init', `--template=${await tempDir('tmpl')}`], { cwd: pack });
  await exec('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: pack });
  await exec('git', ['config', 'user.email', 'test@example.invalid'], { cwd: pack });
  await exec('git', ['config', 'user.name', 'Test'], { cwd: pack });
  await exec('git', ['add', '.'], { cwd: pack });
  await exec('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'pack'], { cwd: pack });
  const { stdout } = await exec('git', ['rev-parse', 'HEAD'], { cwd: pack });
  return { pack, sha: stdout.trim() };
}

describe('materializeSkills', () => {
  it('materializes only the selected skills from a pinned local pack', async () => {
    const { pack: fixturePack, sha: fixtureSha } = await makeFixturePack();
    const root = await tempDir('dest');
    const result = await materializeSkills({
      sourceDir: fixturePack,
      pinSha: fixtureSha,
      skillIds: ['pre-pr-gate'],
      destDir: join(root, 'skills'),
    });
    expect(result.skillPaths['pre-pr-gate']).toContain('pre-pr-gate');
    expect(result.skillPaths['team-pr-review']).toBeUndefined();
    expect(await readFile(join(result.skillPaths['pre-pr-gate']!, 'SKILL.md'), 'utf8')).toBe(
      '# pre-pr-gate\n',
    );
    await expect(readdir(join(root, 'skills', 'skills', 'team-pr-review'))).rejects.toThrow();
  });

  it('copies the always-on rule path when present', async () => {
    const { pack, sha } = await makeFixturePack();
    const root = await tempDir('always-on');
    const result = await materializeSkills({
      sourceDir: pack,
      pinSha: sha,
      skillIds: ['pre-pr-gate'],
      alwaysOnRulePath: 'skills/agent-onboard/agent-autonomy.md',
      destDir: join(root, 'skills'),
    });
    const rulePath = result.skillPaths['skills/agent-onboard/agent-autonomy.md'];
    expect(rulePath).toBeTruthy();
    expect(await readFile(rulePath!, 'utf8')).toBe('# always on\n');
  });

  it('refuses a missing pin or a selected skill that is not in the pack', async () => {
    const { pack, sha } = await makeFixturePack();
    const root = await tempDir('refuse');
    await expect(
      materializeSkills({
        sourceDir: pack,
        pinSha: null,
        skillIds: ['pre-pr-gate'],
        destDir: join(root, 'skills'),
      }),
    ).rejects.toThrow(/pin/i);
    await expect(
      materializeSkills({
        sourceDir: pack,
        pinSha: sha,
        skillIds: ['missing-skill'],
        destDir: join(root, 'missing'),
      }),
    ).rejects.toThrow(/missing-skill/);
  });

  it('clones a git pack and verifies HEAD equals the pin SHA', async () => {
    const origin = await tempDir('git-pack');
    await writeSkill(origin, 'pre-pr-gate', '# pinned\n');
    await exec('git', ['init', `--template=${await tempDir('tmpl')}`], { cwd: origin });
    await exec('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: origin });
    await exec('git', ['config', 'user.email', 'test@example.invalid'], { cwd: origin });
    await exec('git', ['config', 'user.name', 'Test'], { cwd: origin });
    await exec('git', ['add', '.'], { cwd: origin });
    await exec('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'pack'], { cwd: origin });
    const { stdout } = await exec('git', ['rev-parse', 'HEAD'], { cwd: origin });
    const pinSha = stdout.trim();

    const root = await tempDir('clone-dest');
    const result = await materializeSkills({
      gitUrl: origin,
      pinSha,
      skillIds: ['pre-pr-gate'],
      destDir: join(root, 'skills', pinSha),
      containmentRoot: root,
    });
    expect(result.skillPaths['pre-pr-gate']).toContain('pre-pr-gate');
    expect(await readFile(join(result.skillPaths['pre-pr-gate']!, 'SKILL.md'), 'utf8')).toBe(
      '# pinned\n',
    );

    await expect(
      materializeSkills({
        gitUrl: origin,
        pinSha: 'c'.repeat(40),
        skillIds: ['pre-pr-gate'],
        destDir: join(root, 'skills', 'wrong'),
        containmentRoot: root,
      }),
    ).rejects.toThrow(/pin/i);
  });

  it('does not copy skills into the operator global skill homes', async () => {
    const { pack, sha } = await makeFixturePack();
    const root = await tempDir('no-home');
    const destDir = join(root, 'skills');
    await materializeSkills({
      sourceDir: pack,
      pinSha: sha,
      skillIds: ['pre-pr-gate'],
      destDir,
    });
    expect(destDir.includes(`${join('.cursor', 'skills')}`)).toBe(false);
    expect(destDir.includes(`${join('.claude', 'skills')}`)).toBe(false);
  });

  it('refuses to materialize into the operator global skill homes', async () => {
    const { pack, sha } = await makeFixturePack();
    await expect(
      materializeSkills({
        sourceDir: pack,
        pinSha: sha,
        skillIds: ['pre-pr-gate'],
        destDir: join(homedir(), '.cursor', 'skills', 'tb-factory-refuse'),
      }),
    ).rejects.toThrow(/global skill home/i);
    await expect(
      materializeSkills({
        sourceDir: pack,
        pinSha: sha,
        skillIds: ['pre-pr-gate'],
        destDir: join(homedir(), '.claude', 'skills', 'tb-factory-refuse'),
      }),
    ).rejects.toThrow(/global skill home/i);
  });

  it('refuses a git sourceDir whose HEAD does not match the pin', async () => {
    const { pack } = await makeFixturePack();
    const root = await tempDir('source-pin');
    await expect(
      materializeSkills({
        sourceDir: pack,
        pinSha: 'c'.repeat(40),
        skillIds: ['pre-pr-gate'],
        destDir: join(root, 'skills'),
      }),
    ).rejects.toThrow(/pin/i);
  });

  it('refuses a skill dest built from an unsafe slug', async () => {
    const { pack, sha } = await makeFixturePack();
    const parent = await tempDir('unsafe-slug-parent');
    const root = join(parent, 'managed');
    const outside = join(parent, 'outside');
    await mkdir(root);
    await mkdir(outside);
    // path.join collapses `../../outside` the same way managedRunner does
    // for a fresh projectSlug of `../../outside`.
    const destDir = join(root, 'projects', '../../outside', 'skills', sha);
    await expect(
      materializeSkills({
        sourceDir: pack,
        pinSha: sha,
        skillIds: ['pre-pr-gate'],
        destDir,
        containmentRoot: root,
      }),
    ).rejects.toThrow(/escape|contain|unsafe|outside|managed/i);
    expect(await readdir(outside)).toHaveLength(0);
  });

  it('refuses a pack skill directory that is a symlink and does not copy it as a symlink', async () => {
    const { pack, sha } = await makeFixturePack();
    const outside = await tempDir('symlink-skill-target');
    await writeFile(join(outside, 'SKILL.md'), '# leaked\n');
    await rm(join(pack, 'skills', 'pre-pr-gate'), { recursive: true, force: true });
    await symlink(outside, join(pack, 'skills', 'pre-pr-gate'), 'dir');

    const root = await tempDir('symlink-skill-dest');
    const destDir = join(root, 'skills');
    await expect(
      materializeSkills({
        sourceDir: pack,
        pinSha: sha,
        skillIds: ['pre-pr-gate'],
        destDir,
      }),
    ).rejects.toThrow(/symlink|escape|contain|pinned pack/i);

    const copied = await lstat(join(destDir, 'skills', 'pre-pr-gate')).catch(() => null);
    expect(copied?.isSymbolicLink() ?? false).toBe(false);
  });

  it('overlapping materializations leave both copies readable', async () => {
    const { pack, sha } = await makeFixturePack();
    const root = await tempDir('overlap');
    const destA = join(root, 'run-a', 'skills');
    const destB = join(root, 'run-b', 'skills');
    const [first, second] = await Promise.all([
      materializeSkills({
        sourceDir: pack,
        pinSha: sha,
        skillIds: ['pre-pr-gate'],
        alwaysOnRulePath: 'skills/agent-onboard/agent-autonomy.md',
        destDir: destA,
      }),
      materializeSkills({
        sourceDir: pack,
        pinSha: sha,
        skillIds: ['pre-pr-gate'],
        alwaysOnRulePath: 'skills/agent-onboard/agent-autonomy.md',
        destDir: destB,
      }),
    ]);
    expect(await readFile(join(first.skillPaths['pre-pr-gate']!, 'SKILL.md'), 'utf8')).toBe(
      '# pre-pr-gate\n',
    );
    expect(await readFile(join(second.skillPaths['pre-pr-gate']!, 'SKILL.md'), 'utf8')).toBe(
      '# pre-pr-gate\n',
    );
    expect(await readFile(first.skillPaths['skills/agent-onboard/agent-autonomy.md']!, 'utf8')).toBe(
      '# always on\n',
    );
    expect(await readFile(second.skillPaths['skills/agent-onboard/agent-autonomy.md']!, 'utf8')).toBe(
      '# always on\n',
    );
  });

  it('refuses a nested symlink inside an otherwise real skill directory', async () => {
    const { pack, sha } = await makeFixturePack();
    const outside = await tempDir('nested-symlink-target');
    await writeFile(join(outside, 'secret.md'), '# leaked nested\n');
    await symlink(join(outside, 'secret.md'), join(pack, 'skills', 'pre-pr-gate', 'helper.md'));

    const root = await tempDir('nested-symlink-dest');
    const destDir = join(root, 'skills');
    await expect(
      materializeSkills({
        sourceDir: pack,
        pinSha: sha,
        skillIds: ['pre-pr-gate'],
        destDir,
      }),
    ).rejects.toThrow(/symlink/i);

    const copiedSkill = await lstat(join(destDir, 'skills', 'pre-pr-gate')).catch(() => null);
    expect(copiedSkill?.isSymbolicLink() ?? false).toBe(false);
    const nested = await lstat(join(destDir, 'skills', 'pre-pr-gate', 'helper.md')).catch(
      () => null,
    );
    expect(nested?.isSymbolicLink() ?? false).toBe(false);
    expect(nested).toBeNull();
  });
});

describe('withSkillAppendix', () => {
  it('appends role, skill ids, and filesystem paths without editing the prefix', () => {
    const prompt = 'SERVER PROMPT';
    const combined = withSkillAppendix(
      prompt,
      {
        role: 'implementer',
        alwaysOnRulePath: 'skills/agent-onboard/agent-autonomy.md',
        skillIds: ['pre-pr-gate'],
        pinSha: 'd'.repeat(40),
      },
      {
        'pre-pr-gate': '/runs/skills/pre-pr-gate',
        'skills/agent-onboard/agent-autonomy.md': '/runs/skills/agent-autonomy.md',
      },
    );
    expect(combined.startsWith(`${prompt}\n\n`)).toBe(true);
    expect(combined).toContain('implementer');
    expect(combined).toContain('pre-pr-gate');
    expect(combined).toContain('/runs/skills/pre-pr-gate');
    expect(combined).toContain('/runs/skills/agent-autonomy.md');
  });
});
