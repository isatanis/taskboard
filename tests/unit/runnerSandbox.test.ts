import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadRunnerEnv } from '../../runner/src/envFile.js';

const root = mkdtempSync(join(tmpdir(), 'tb-sandbox-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function file(name: string, text: string, mode = 0o600): string {
  const path = join(root, name);
  writeFileSync(path, text);
  chmodSync(path, mode);
  return path;
}

describe('runner/env-value.sh', () => {
  const read = (path: string) =>
    execFileSync('sh', [resolve('runner/env-value.sh'), 'RUNNER_X', path], { encoding: 'utf8', stdio: 'pipe' })
      .replace(/\n$/, '');

  it.each([
    'RUNNER_X=plain',
    '  RUNNER_X =  spaced  ',
    'export RUNNER_X=exported',
    'RUNNER_X=value # comment',
    'RUNNER_X=value#kept',
    'RUNNER_X="a # b" # comment',
    "RUNNER_X='single \\n'",
    'RUNNER_X="esc \\" \\\\ \\t end"',
    'RUNNER_X=a=b',
    'RUNNER_X=first\r\nRUNNER_X=last\r\n',
    '\uFEFFRUNNER_X=bom',
    '# RUNNER_X=commented',
    'RUNNER_X=',
  ])('reads %j like the runner', (text) => {
    const path = file('parse.env', text);
    const expected = loadRunnerEnv({}, { envFile: path, readFile: () => text }).RUNNER_X;
    expect(read(path)).toBe(expected ?? '');
  });

  it('rejects an unclosed quote', () => {
    const path = file('bad.env', 'RUNNER_X="open');
    expect(() => read(path)).toThrow(/not closed/);
  });
});

describe('runner/sandbox.sh', () => {
  const bin = mkdtempSync(join(root, 'bin-'));
  const log = join(root, 'docker.log');
  // Records each call; `inspect` answers from FAKE_STATE.
  writeFileSync(
    join(bin, 'docker'),
    `#!/bin/sh
if [ "$1" = inspect ]; then echo "$FAKE_STATE"; exit 0; fi
echo "$* uid=$TB_UID gid=$TB_GID file=$TB_ENV_FILE mem=$TB_MEMORY" >> "${log}"
case "$*" in *" ps -a -q "*) echo cid ;; esac
`,
    { mode: 0o755 },
  );

  function run(args: string[], env: Record<string, string> = {}) {
    writeFileSync(log, '');
    const result = spawnSync('bash', [resolve('runner/sandbox.sh'), ...args], {
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        TB_ENV_DIR: root,
        TB_START_CHECK_SECONDS: '0',
        FAKE_STATE: 'running 0',
        ...env,
      },
    });
    return { ...result, calls: readFileSync(log, 'utf8') };
  }

  it('gives each name its own file and project despite COMPOSE_PROJECT_NAME', () => {
    file('runner.one.env', 'export TB_MEMORY="2g" # limit\n');
    const result = run(['start', 'one'], { COMPOSE_PROJECT_NAME: 'shared' });
    expect(result.status).toBe(0);
    expect(result.calls).toContain('compose -p tb-runner-one ');
    expect(result.calls).toContain(`file=${join(root, 'runner.one.env')} mem=2g`);
    expect(run(['start', 'one'], { TB_MEMORY: '1g' }).calls).toContain('mem=1g');
  });

  it.each([
    ['claude', '--entrypoint claude runner auth login'],
    ['cursor', '--entrypoint grok runner login --device-auth'],
    ['grok', '--entrypoint grok runner login --device-auth'],
  ])('logs in with %s', (cli, command) => {
    file('runner.one.env', '');
    const result = run(['login', 'one', cli]);
    expect(result.status).toBe(0);
    expect(result.calls).toContain(command);
  });

  it('refuses a TB_ENV_FILE shared by every instance', () => {
    const result = run(['start', 'one'], { TB_ENV_FILE: join(root, 'runner.one.env') });
    expect(result.status).toBe(1);
    expect(result.calls).toBe('');
  });

  it.each(['restarting 3', 'exited 0', ''])('fails start when the state is %j', (state) => {
    file('runner.one.env', '');
    const result = run(['start', 'one'], { FAKE_STATE: state });
    expect(result.status).toBe(1);
    expect(result.calls).toMatch(/ stop uid=/);
  });

  it('refuses an env file the container user cannot read', () => {
    file('runner.locked.env', '', 0o000);
    const result = run(['start', 'locked']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('chown');
    expect(result.calls).toBe('');
  });

  describe('as root', () => {
    const rootBin = mkdtempSync(join(root, 'root-'));
    writeFileSync(join(rootBin, 'id'), '#!/bin/sh\necho 0\n', { mode: 0o755 });
    const asRoot = (env: Record<string, string> = {}) =>
      run(['start', 'one'], { PATH: `${rootBin}:${bin}:${process.env.PATH}`, ...env });

    it('runs as the env file owner', () => {
      file('runner.one.env', '');
      const result = asRoot();
      expect(result.status).toBe(0);
      expect(result.calls).toContain(`uid=${process.getuid!()} `);
    });

    it("does not adopt root's group from the file", () => {
      file('runner.one.env', '');
      const statBin = mkdtempSync(join(root, 'stat-'));
      writeFileSync(join(statBin, 'stat'), '#!/bin/sh\necho 1000 0 600\n', { mode: 0o755 });
      const result = asRoot({ PATH: `${statBin}:${rootBin}:${bin}:${process.env.PATH}` });
      expect(result.status).toBe(0);
      expect(result.calls).toContain('uid=1000 gid=1000 ');
    });

    it('refuses when the sudo user cannot read the file', () => {
      file('runner.one.env', '');
      const other = String(process.getuid!() + 1);
      const result = asRoot({ SUDO_UID: other, SUDO_GID: '987654' });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`chown ${other}:987654`);
    });
  });
});
