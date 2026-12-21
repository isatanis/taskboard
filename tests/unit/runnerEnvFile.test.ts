import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseRunnerConfig } from '../../runner/src/config.js';
import { loadRunnerEnv } from '../../runner/src/envFile.js';
import { parseRunnerArgs } from '../../runner/src/index.js';

const FILES = {
  'runner.env': [
    '# server secrets in this file are ignored',
    'SESSION_SECRET=server-secret',
    'DATABASE_URL=postgres://taskboard:secret@localhost/taskboard',
    'export RUNNER_API_TOKEN=tb_from_file',
    "RUNNER_AGENT_COMMAND='claude -p \"{prompt}\"'",
    'RUNNER_BASE_URL=http://localhost:8787',
    'RUNNER_REPOSITORIES=[{"id":7,"path":"/work/repo","expectedRemote":"https://github.com/owner/repo.git"}]',
    'RUNNER_MODE=managed',
    'RUNNER_AGENT_ID=4',
  ].join('\n'),
  'runner.env.local': [
    'RUNNER_API_TOKEN=tb_from_local',
    'RUNNER_MODE=managed',
    'RUNNER_AGENT_ID=4',
  ].join('\n'),
};

function readFile(files: Record<string, string | undefined>) {
  return (filename: string): string | undefined => files[filename];
}

describe('loadRunnerEnv', () => {
  it('fills missing RUNNER_* keys from runner.env and drops every other key', () => {
    const merged = loadRunnerEnv(
      { PATH: '/usr/bin', RUNNER_POLL_INTERVAL_MS: '5000' },
      { readFile: readFile({ 'runner.env': FILES['runner.env'] }) },
    );

    expect(merged.RUNNER_API_TOKEN).toBe('tb_from_file');
    expect(merged.RUNNER_AGENT_COMMAND).toBe('claude -p "{prompt}"');
    expect(merged.RUNNER_REPOSITORIES).toBe(
      '[{"id":7,"path":"/work/repo","expectedRemote":"https://github.com/owner/repo.git"}]',
    );
    expect(merged.RUNNER_POLL_INTERVAL_MS).toBe('5000');
    expect(merged.PATH).toBe('/usr/bin');
    expect(merged.SESSION_SECRET).toBeUndefined();
    expect(merged.DATABASE_URL).toBeUndefined();
    expect(JSON.stringify(merged)).not.toContain('server-secret');
  });

  it('lets runner.env.local override runner.env and a non-blank process value override both', () => {
    const merged = loadRunnerEnv(
      { RUNNER_AGENT_ID: '9' },
      { readFile: readFile(FILES) },
    );

    expect(merged.RUNNER_API_TOKEN).toBe('tb_from_local');
    expect(merged.RUNNER_MODE).toBe('managed');
    expect(merged.RUNNER_AGENT_ID).toBe('9');
  });

  it('treats a blank process value as unset so the file can supply it', () => {
    const merged = loadRunnerEnv(
      { RUNNER_API_TOKEN: '   ' },
      { readFile: readFile({ 'runner.env': 'RUNNER_API_TOKEN=tb_from_file' }) },
    );
    expect(merged.RUNNER_API_TOKEN).toBe('tb_from_file');
  });

  it('parses double-quoted escapes without echoing the value in errors', () => {
    const merged = loadRunnerEnv(
      {},
      {
        readFile: readFile({
          'runner.env': 'RUNNER_AGENT_COMMAND="echo \\"hello\\"\\n"',
        }),
      },
    );
    expect(merged.RUNNER_AGENT_COMMAND).toBe('echo "hello"\n');
  });

  it('reports a malformed RUNNER_* line without including the value', () => {
    const secret = 'tb_super-secret-value';
    expect(() =>
      loadRunnerEnv(
        {},
        { readFile: readFile({ 'runner.env': `RUNNER_API_TOKEN="${secret}` }) },
      ),
    ).toThrow(/runner\.env:1:.*not closed/);
    try {
      loadRunnerEnv(
        {},
        { readFile: readFile({ 'runner.env': `RUNNER_API_TOKEN="${secret}` }) },
      );
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).not.toContain(secret);
    }
  });

  it('rejects a RUNNER_* name that is not uppercase', () => {
    expect(() =>
      loadRunnerEnv(
        {},
        { readFile: readFile({ 'runner.env': 'RUNNER_api_token=tb_x' }) },
      ),
    ).toThrow(/runner\.env:1:.*RUNNER_api_token/);
  });

  it('reads runner.env from the working directory and skips a missing local file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tb-runner-env-'));
    writeFileSync(join(dir, 'runner.env'), 'RUNNER_API_TOKEN=tb_from_disk\n', 'utf8');
    try {
      expect(loadRunnerEnv({}, { cwd: dir }).RUNNER_API_TOKEN).toBe('tb_from_disk');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves the environment unchanged when both files are absent', () => {
    const env = { RUNNER_API_TOKEN: 'tb_shell', OTHER: 'kept' };
    expect(loadRunnerEnv(env, { readFile: readFile({}) })).toEqual(env);
  });

  it('accepts runner.env.example once the token line is filled', () => {
    const example = readFileSync(new URL('../../runner.env.example', import.meta.url), 'utf8');
    const filled = example
      .replace('RUNNER_API_TOKEN=', 'RUNNER_API_TOKEN=tb_example')
      .replace('RUNNER_AGENT_ID=', 'RUNNER_AGENT_ID=1');
    const config = parseRunnerConfig(
      loadRunnerEnv({}, { readFile: (name) => (name === 'runner.env' ? filled : undefined) }),
    );
    expect(config.apiToken).toBe('tb_example');
    expect(config.agentCommand).toBe('claude -p "{prompt}"');
    expect(config.mode).toBe('managed');
  });

  it('is enough for parseRunnerConfig when the shell has no runner variables', () => {
    const merged = loadRunnerEnv({}, { readFile: readFile({ 'runner.env': FILES['runner.env'] }) });
    const config = parseRunnerConfig(merged);
    expect(config.apiToken).toBe('tb_from_file');
    expect(config.agentCommand).toBe('claude -p "{prompt}"');
    expect(config.repositories).toEqual([
      {
        id: 7,
        path: '/work/repo',
        expectedRemote: 'https://github.com/owner/repo.git',
      },
    ]);
  });

  it('reads only the --env-file file, ignoring runner.env and runner.env.local', () => {
    const merged = loadRunnerEnv(
      {},
      {
        envFile: 'runner.grok.env',
        readFile: readFile({
          'runner.env': 'RUNNER_AGENT_ID=1',
          'runner.env.local': 'RUNNER_AGENT_ID=2',
          'runner.grok.env': 'RUNNER_AGENT_ID=7\nRUNNER_BASE_URL=http://grok\nSESSION_SECRET=x',
        }),
      },
    );
    expect(merged.RUNNER_AGENT_ID).toBe('7');
    expect(merged.RUNNER_BASE_URL).toBe('http://grok');
    expect(merged.SESSION_SECRET).toBeUndefined();
  });

  it('honours RUNNER_ENV_FILE from the process env, with the explicit option winning', () => {
    const files = { 'a.env': 'RUNNER_AGENT_ID=3', 'b.env': 'RUNNER_AGENT_ID=4' };
    expect(
      loadRunnerEnv({ RUNNER_ENV_FILE: 'a.env' }, { readFile: readFile(files) }).RUNNER_AGENT_ID,
    ).toBe('3');
    expect(
      loadRunnerEnv(
        { RUNNER_ENV_FILE: 'a.env' },
        { envFile: 'b.env', readFile: readFile(files) },
      ).RUNNER_AGENT_ID,
    ).toBe('4');
  });

  it('refuses a missing explicit env file but still skips missing defaults', () => {
    expect(() =>
      loadRunnerEnv({}, { envFile: 'nope.env', readFile: readFile({}) }),
    ).toThrow(/nope\.env not found/);
  });

  it('reads an absolute --env-file path from disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tb-runner-env-'));
    const file = join(dir, 'claude.env');
    writeFileSync(file, 'RUNNER_API_TOKEN=tb_claude\n', 'utf8');
    try {
      expect(loadRunnerEnv({}, { cwd: '/elsewhere', envFile: file }).RUNNER_API_TOKEN).toBe(
        'tb_claude',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('parseRunnerArgs', () => {
  it('parses --once and both --env-file forms', () => {
    expect(parseRunnerArgs([])).toEqual({ once: false });
    expect(parseRunnerArgs(['--once', '--env-file', 'a.env'])).toEqual({
      once: true,
      envFile: 'a.env',
    });
    expect(parseRunnerArgs(['--env-file=b.env'])).toEqual({ once: false, envFile: 'b.env' });
  });

  it('rejects a missing path and unknown arguments', () => {
    expect(() => parseRunnerArgs(['--env-file'])).toThrow(/needs a path/);
    expect(() => parseRunnerArgs(['--env-file='])).toThrow(/needs a path/);
    expect(() => parseRunnerArgs(['--bogus'])).toThrow(/Unknown argument/);
  });
});
