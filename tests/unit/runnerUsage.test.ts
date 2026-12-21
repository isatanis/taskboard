import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseRunnerConfig, RunnerConfigError } from '../../runner/src/config.js';
import type { RunnerLogger } from '../../runner/src/runner.js';
import { createUsageWindow, usageFilePath } from '../../runner/src/usageWindow.js';

const HOUR = 3_600_000;
const T0 = Date.parse('2026-01-01T00:00:00.000Z');

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'tb-usage-'));
  dirs.push(root);
  const logs: string[] = [];
  const logger: RunnerLogger = {
    info: (m) => logs.push(m),
    warn: (m) => logs.push(m),
    error: (m) => logs.push(m),
  };
  const file = usageFilePath(root, 9);
  const open = (now: number, maxRuns = 3) =>
    createUsageWindow({ file, maxRuns, windowMs: 5 * HOUR, now, logger });
  return { root, file, logs, open };
}

describe('usage window', () => {
  it('counts starts inside a sliding window and reports when the oldest ages out', () => {
    const { open } = setup();
    const w = open(T0);
    expect(w.count(T0)).toBe(0);
    expect(w.oldestExpiresAt(T0)).toBeNull();
    w.record(T0);
    w.record(T0 + HOUR);
    expect(w.count(T0 + HOUR)).toBe(2);
    expect(w.oldestExpiresAt(T0 + HOUR)).toBe(T0 + 5 * HOUR);
    expect(w.count(T0 + 5 * HOUR)).toBe(1);
    expect(w.oldestExpiresAt(T0 + 5 * HOUR)).toBe(T0 + 6 * HOUR);
    expect(w.count(T0 + 6 * HOUR)).toBe(0);
  });

  it('survives a restart and drops starts that aged out meanwhile', () => {
    const { open, file } = setup();
    const first = open(T0);
    first.record(T0);
    first.record(T0 + 2 * HOUR);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ starts: [T0, T0 + 2 * HOUR] });
    expect(readdirSync(dirname(file))).toEqual(['9.json']);

    const second = open(T0 + 3 * HOUR);
    expect(second.count(T0 + 3 * HOUR)).toBe(2);

    const third = open(T0 + 5 * HOUR + 1);
    expect(third.count(T0 + 5 * HOUR + 1)).toBe(1);
  });

  it('starts empty and logs when the file is corrupt or malformed', () => {
    const { open, file, logs } = setup();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '{not json');
    expect(open(T0).count(T0)).toBe(0);
    writeFileSync(file, JSON.stringify({ starts: ['x'] }));
    expect(open(T0).count(T0)).toBe(0);
    expect(logs.filter((l) => l.includes('corrupt'))).toHaveLength(2);
    const w = open(T0);
    w.record(T0);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ starts: [T0] });
  });

  it('keeps counting in memory when the file cannot be written', () => {
    const { open, root, logs } = setup();
    writeFileSync(join(root, '.usage'), 'a file where the directory should be');
    const w = open(T0);
    w.record(T0);
    expect(w.count(T0)).toBe(1);
    expect(logs.join('\n')).toContain('could not persist usage window');
  });
});

describe('usage cap config', () => {
  const env = {
    RUNNER_API_TOKEN: 'tb_x',
    RUNNER_AGENT_COMMAND: 'agent',
    RUNNER_AGENT_ID: '1',
    RUNNER_MANAGED_WORKSPACE_ROOT: '/srv/runner',
  };

  it('defaults to no cap and a 5 hour window', () => {
    const config = parseRunnerConfig(env);
    expect(config.maxRunsPerWindow).toBeUndefined();
    expect(config.usageWindowMs).toBe(18_000_000);
  });

  it('parses the cap and window', () => {
    const config = parseRunnerConfig({
      ...env,
      RUNNER_MAX_RUNS_PER_WINDOW: '8',
      RUNNER_USAGE_WINDOW_MS: '3600000',
    });
    expect(config.maxRunsPerWindow).toBe(8);
    expect(config.usageWindowMs).toBe(3_600_000);
  });

  it('rejects a zero or non-numeric cap, a too-short window, and a cap without a workspace root', () => {
    expect(() => parseRunnerConfig({ ...env, RUNNER_MAX_RUNS_PER_WINDOW: '0' })).toThrow(
      /RUNNER_MAX_RUNS_PER_WINDOW must be at least 1/,
    );
    expect(() => parseRunnerConfig({ ...env, RUNNER_MAX_RUNS_PER_WINDOW: 'many' })).toThrow(
      RunnerConfigError,
    );
    expect(() => parseRunnerConfig({ ...env, RUNNER_USAGE_WINDOW_MS: '59999' })).toThrow(
      /RUNNER_USAGE_WINDOW_MS must be at least 60000/,
    );
    expect(() =>
      parseRunnerConfig({
        ...env,
        RUNNER_MANAGED_WORKSPACE_ROOT: '',
        RUNNER_MAX_RUNS_PER_WINDOW: '2',
      }),
    ).toThrow(/requires RUNNER_MANAGED_WORKSPACE_ROOT/);
  });
});
