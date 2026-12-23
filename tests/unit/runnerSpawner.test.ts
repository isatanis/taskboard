import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildManagedChildEnv } from '../../runner/src/managedRunner.js';
import {
  NodeAgentSpawner,
  parseCommandTemplate,
  type SpawnRequest,
} from '../../runner/src/spawner.js';

const subs = { prompt: 'PROMPT', issueKey: 'IS-1', folder: '/work/app' };

describe('parseCommandTemplate', () => {
  it('splits plain templates and substitutes placeholders', () => {
    expect(parseCommandTemplate('agent run {issue_key} in {folder}', subs)).toEqual([
      'agent',
      'run',
      'IS-1',
      'in',
      '/work/app',
    ]);
  });

  it('keeps a quoted {prompt} as a single argv token, spaces and shell syntax included', () => {
    const prompt = 'fix $(whoami) `ticks` "quotes" ; rm -rf /';
    expect(
      parseCommandTemplate('claude -p "{prompt}"', { ...subs, prompt }),
    ).toEqual(['claude', '-p', prompt]);
  });

  it('substitutes placeholders inside a token (--prompt={prompt})', () => {
    expect(parseCommandTemplate('agent --prompt={prompt}', subs)).toEqual([
      'agent',
      '--prompt=PROMPT',
    ]);
  });

  it('does not re-scan substituted values for placeholders', () => {
    expect(
      parseCommandTemplate('agent {prompt}', { ...subs, prompt: 'x {folder} y' }),
    ).toEqual(['agent', 'x {folder} y']);
  });

  it('honors single quotes and backslash escapes', () => {
    expect(parseCommandTemplate(String.raw`agent 'a b' "c\"d" e\ f`, subs)).toEqual([
      'agent',
      'a b',
      'c"d',
      'e f',
    ]);
  });

  it('leaves unknown placeholders untouched', () => {
    expect(parseCommandTemplate('agent {nope}', subs)).toEqual(['agent', '{nope}']);
  });

  it('rejects empty templates and unterminated quotes', () => {
    expect(() => parseCommandTemplate('   ', subs)).toThrow(/empty/);
    expect(() => parseCommandTemplate('agent "oops', subs)).toThrow(/unterminated/);
    expect(() => parseCommandTemplate("agent 'oops", subs)).toThrow(/unterminated/);
  });

  it('substitutes {result_path} and {run_id} when provided', () => {
    expect(
      parseCommandTemplate('agent --result={result_path} --run={run_id}', {
        ...subs,
        resultPath: '/out/run-42/result.json',
        runId: 42,
      }),
    ).toEqual(['agent', '--result=/out/run-42/result.json', '--run=42']);
  });
});

describe('NodeAgentSpawner (real child processes)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'tb-runner-test-'));
    tempDirs.push(dir);
    return dir;
  }

  function request(overrides: Partial<SpawnRequest>): SpawnRequest {
    return {
      commandTemplate: 'node -e "process.exit(0)"',
      prompt: 'the prompt',
      issueKey: 'IS-1',
      folder: '/unused',
      cwd: process.cwd(),
      env: buildManagedChildEnv(process.env, {}),
      timeoutMs: 10_000,
      killGraceMs: 100,
      ...overrides,
    };
  }

  it('delivers prompt via argv and stdin, runs in the repo folder, and reports exit 0', async () => {
    const dir = makeTempDir();
    const script = join(dir, 'fake-agent.mjs');
    writeFileSync(
      script,
      [
        'let stdin = "";',
        'process.stdin.setEncoding("utf8");',
        'process.stdin.on("data", (c) => { stdin += c; });',
        'process.stdin.on("end", () => {',
        '  console.log(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), stdin }));',
        '});',
        '',
      ].join('\n'),
    );
    const prompt = 'Issue IS-7: something $(dangerous) "quoted" and {issue_key} literal';
    const spawner = new NodeAgentSpawner();
    const outcome = await spawner.spawn(
      request({
        commandTemplate: `node ${script} {prompt} {issue_key} --folder={folder}`,
        prompt,
        issueKey: 'IS-7',
        folder: dir,
        cwd: dir,
      }),
    );

    expect(outcome.error).toBeUndefined();
    expect(outcome.timedOut).toBe(false);
    expect(outcome.exitCode).toBe(0);
    const reported = JSON.parse(outcome.stdoutTail) as {
      argv: string[];
      cwd: string;
      stdin: string;
    };
    // The prompt arrives as ONE argv element (no shell splitting) with its
    // literal "{issue_key}" text intact; the standalone placeholder is
    // substituted.
    expect(reported.argv).toEqual([prompt, 'IS-7', `--folder=${dir}`]);
    expect(reported.stdin).toBe(prompt);
    // macOS resolves /var -> /private/var for a child's getcwd().
    expect(reported.cwd).toBe(realpathSync(dir));
  });

  it('reports non-zero exits with stderr tail', async () => {
    const dir = makeTempDir();
    const script = join(dir, 'crash.mjs');
    writeFileSync(script, 'console.error("kaboom"); process.exit(3);\n');
    const outcome = await new NodeAgentSpawner().spawn(
      request({ commandTemplate: `node ${script}`, cwd: dir }),
    );
    expect(outcome.exitCode).toBe(3);
    expect(outcome.stderrTail).toContain('kaboom');
    expect(outcome.timedOut).toBe(false);
  });

  it('kills a run that exceeds its timeout and marks it timed out', async () => {
    const dir = makeTempDir();
    const script = join(dir, 'sleep.mjs');
    writeFileSync(script, 'setTimeout(() => {}, 30_000);\n');
    const started = Date.now();
    const outcome = await new NodeAgentSpawner().spawn(
      request({
        commandTemplate: `node ${script}`,
        cwd: dir,
        prompt: '',
        timeoutMs: 150,
        killGraceMs: 100,
      }),
    );
    expect(outcome.timedOut).toBe(true);
    expect(outcome.exitCode).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('abort signal terminates the whole process group (no orphan grandchildren)', async () => {
    const dir = makeTempDir();
    const marker = join(dir, 'grandchild-ran.txt');
    const script = join(dir, 'parent.mjs');
    // Parent spawns a grandchild in the same process group; the grandchild
    // would write the marker ~600ms in if it survived the abort.
    writeFileSync(
      script,
      [
        `import { spawn } from 'node:child_process';`,
        `spawn(process.execPath, ['-e', "setTimeout(()=>require('fs').writeFileSync(process.argv[1],'ran'),600)" , ${JSON.stringify(marker)}], { stdio: 'ignore' });`,
        'setTimeout(() => {}, 30_000);',
        '',
      ].join('\n'),
    );
    const controller = new AbortController();
    const spawner = new NodeAgentSpawner();
    const outcomePromise = spawner.spawn(
      request({
        commandTemplate: `node ${script}`,
        cwd: dir,
        prompt: '',
        timeoutMs: 30_000,
        killGraceMs: 100,
        signal: controller.signal,
      }),
    );
    await new Promise((r) => setTimeout(r, 200));
    controller.abort();
    const outcome = await outcomePromise;
    expect(outcome.aborted).toBe(true);
    expect(outcome.exitCode).not.toBe(0);
    await new Promise((r) => setTimeout(r, 900));
    expect(() => realpathSync(marker)).toThrow();
  });


  it('settles with the child\'s own exit when a leftover process holds the output open', async () => {
    const dir = makeTempDir();
    const marker = join(dir, 'leftover.txt');
    const script = join(dir, 'parent-leftover.mjs');
    writeFileSync(
      script,
      [
        `import { spawn } from 'node:child_process';`,
        `spawn(process.execPath, ['-e', "setTimeout(()=>require('fs').writeFileSync(process.argv[1],'ran'),3000)", ${JSON.stringify(marker)}], { stdio: ['ignore', 'inherit', 'inherit'] });`,
        'setTimeout(() => process.exit(1), 100);',
        '',
      ].join('\n'),
    );
    const outcome = await new NodeAgentSpawner().spawn(
      request({
        commandTemplate: `node ${script}`,
        cwd: dir,
        prompt: '',
        timeoutMs: 2_800,
        killGraceMs: 100,
        signal: new AbortController().signal,
      }),
    );
    expect(outcome.timedOut).toBe(false);
    expect(outcome.exitCode).toBe(1);
    await new Promise((r) => setTimeout(r, 2_500));
    expect(existsSync(marker)).toBe(false);
  }, 10_000);

  it('timeout terminates the whole process group (no orphan grandchildren)', async () => {
    const dir = makeTempDir();
    const marker = join(dir, 'grandchild-timeout.txt');
    const script = join(dir, 'parent-timeout.mjs');
    writeFileSync(
      script,
      [
        `import { spawn } from 'node:child_process';`,
        `spawn(process.execPath, ['-e', "setTimeout(()=>require('fs').writeFileSync(process.argv[1],'ran'),600)", ${JSON.stringify(marker)}], { stdio: 'ignore' });`,
        'setTimeout(() => {}, 30_000);',
        '',
      ].join('\n'),
    );
    const controller = new AbortController();
    const outcome = await new NodeAgentSpawner().spawn(
      request({
        commandTemplate: `node ${script}`,
        cwd: dir,
        prompt: '',
        timeoutMs: 200,
        killGraceMs: 100,
        signal: controller.signal,
      }),
    );
    expect(outcome.timedOut).toBe(true);
    await new Promise((r) => setTimeout(r, 900));
    expect(() => realpathSync(marker)).toThrow();
  });

  it('SIGKILL escalation survives leader close for a TERM-ignoring grandchild', async () => {
    const dir = makeTempDir();
    const marker = join(dir, 'term-ignoring-grandchild.txt');
    const script = join(dir, 'parent-term-ignoring.mjs');
    writeFileSync(
      script,
      [
        `import { spawn } from 'node:child_process';`,
        `spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{}); require('fs').writeFileSync(process.argv[1]+'.ready', String(process.pid)); setTimeout(()=>require('fs').writeFileSync(process.argv[1],'ran'),800); setInterval(()=>{},1000);", ${JSON.stringify(marker)}], { stdio: 'ignore' });`,
        'setTimeout(() => {}, 30_000);',
        '',
      ].join('\n'),
    );
    const controller = new AbortController();
    const outcomePromise = new NodeAgentSpawner().spawn(
      request({
        commandTemplate: `node ${script}`,
        cwd: dir,
        prompt: '',
        timeoutMs: 30_000,
        killGraceMs: 150,
        signal: controller.signal,
      }),
    );
    // Deterministic: abort only after the grandchild has installed its
    // SIGTERM handler (ready file), so only the SIGKILL escalation can
    // stop it. The leader dies on SIGTERM and `close` fires well before
    // the grace timer — the escalation must not be cancelled by that.
    for (let i = 0; i < 200 && !existsSync(`${marker}.ready`); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(existsSync(`${marker}.ready`)).toBe(true);
    controller.abort();
    const outcome = await outcomePromise;
    expect(outcome.aborted).toBe(true);
    // Marker would be written ~800ms after grandchild start if it survived.
    await new Promise((r) => setTimeout(r, 1_100));
    expect(() => realpathSync(marker)).toThrow();
  });

  it('clean leader exit still terminates a lingering TERM-ignoring grandchild', async () => {
    const dir = makeTempDir();
    const marker = join(dir, 'clean-exit-grandchild.txt');
    const script = join(dir, 'parent-clean-exit.mjs');
    writeFileSync(
      script,
      [
        `import { spawn } from 'node:child_process';`,
        `spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{}); setTimeout(()=>require('fs').writeFileSync(process.argv[1],'ran'),800); setInterval(()=>{},1000);", ${JSON.stringify(marker)}], { stdio: 'ignore' });`,
        'setTimeout(() => process.exit(0), 300);',
        '',
      ].join('\n'),
    );
    const controller = new AbortController();
    const outcome = await new NodeAgentSpawner().spawn(
      request({
        commandTemplate: `node ${script}`,
        cwd: dir,
        prompt: '',
        timeoutMs: 30_000,
        killGraceMs: 150,
        signal: controller.signal,
      }),
    );
    expect(outcome.exitCode).toBe(0);
    expect(outcome.aborted).toBeUndefined();
    // Grandchild would write the marker ~800ms after spawn if the clean
    // leader exit left it orphaned (group cleanup must TERM then KILL it).
    await new Promise((r) => setTimeout(r, 1_100));
    expect(() => realpathSync(marker)).toThrow();
  });

  it('an already-aborted signal spawns nothing', async () => {
    const dir = makeTempDir();
    const marker = join(dir, 'spawned.txt');
    const script = join(dir, 'writer.mjs');
    writeFileSync(script, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'x');\n`);
    const controller = new AbortController();
    controller.abort();
    const outcome = await new NodeAgentSpawner().spawn(
      request({
        commandTemplate: `node ${script}`,
        cwd: dir,
        signal: controller.signal,
      }),
    );
    expect(outcome.aborted).toBe(true);
    expect(outcome.error).toBeTruthy();
    expect(() => realpathSync(marker)).toThrow();
  });

  it('reports a missing executable as a spawn error outcome instead of throwing', async () => {
    const outcome = await new NodeAgentSpawner().spawn(
      request({ commandTemplate: 'tb-runner-no-such-binary-xyz {prompt}' }),
    );
    expect(outcome.exitCode).toBeNull();
    expect(outcome.error).toBeTruthy();
    expect(outcome.timedOut).toBe(false);
  });
});
