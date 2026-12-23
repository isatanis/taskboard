import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createLimitCooldown,
  detectAgentLimit,
  failureHint,
  LIMIT_MAX_BACKOFF_MS,
  LIMIT_MAX_PAUSE_MS,
  limitFilePath,
  parseResetAt,
  sanitizeHint,
} from '../../runner/src/agentLimit.js';

const NOW = Date.parse('2026-12-23T12:00:00Z'); // noon in London
const MIN = 60_000;
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const detect = (stderrTail: string, stdoutTail = '') =>
  detectAgentLimit({ stderrTail, stdoutTail }, NOW);

describe('detectAgentLimit', () => {
  it.each([
    'Error: You’ve reached your free Grok Build usage limit for now. Get SuperGrok for much higher limits, or try again later: https://grok.com/x',
    'Claude AI usage limit reached|1798034400',
    "You've hit your limit · resets 3pm (Europe/London)",
    "You've hit your session limit.",
    "You've reached your Opus limit for this week.",
    "\u001b[31mError: You've hit your usage limit\u001b[0m",
    'API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}',
    'Error: Rate limit exceeded',
    "You're out of extra usage · resets 3pm (Europe/London)",
    'API Error: Request rejected (429)',
    "You've reached your weekly limit",
    "You've hit your monthly spend limit.",
    'ConnectError: [resource_exhausted] Error',
    '{"type":"result","is_error":true,"result":"Claude AI usage limit reached|1798034400"}',
  ])('recognises %s', (line) => {
    expect(detect(`starting\n${line}\n`)).not.toBeNull();
    expect(detect('', `${line}\n`)).not.toBeNull();
  });

  it.each([
    'I added handling for "usage limit reached" and rate limit exceeded errors.',
    "The test prints: You've hit your limit",
    'Rate limit exceeded is now returned by the login route.',
    'Usage limit reached handling was added.',
    '{"type":"result","is_error":false,"result":"Claude AI usage limit reached|1798034400"}',
    "You've reached your context window limit",
    'You have hit your max turns limit',
    "You've hit your token limit",
    "You've reached your output limit.",
    'Error: You have reached your file size limit',
    'Error: limit reached',
    'TypeError: cannot read properties of undefined',
  ])('ignores %s', (line) => {
    expect(detect(line)).toBeNull();
  });

  it('only looks at the end of the output', () => {
    expect(detect(`Error: Rate limit exceeded\n${'later line\n'.repeat(25)}`)).toBeNull();
  });
});

describe('parseResetAt', () => {
  it('reads a unix timestamp, a wall clock with zone and a relative wait', () => {
    expect(parseResetAt(`limit reached|${NOW / 1000 + 600}`, NOW)).toBe(NOW + 10 * MIN);
    expect(parseResetAt('resets 3pm (Europe/London)', NOW)).toBe(NOW + 180 * MIN);
    expect(parseResetAt('resets 3:30pm (Europe/Istanbul)', NOW)).toBe(NOW + 30 * MIN);
    expect(parseResetAt('resets 9am (Europe/London)', NOW)).toBe(NOW + 21 * 60 * MIN);
    expect(parseResetAt('try again in 2h 30m', NOW)).toBe(NOW + 150 * MIN);
  });

  it.each([
    `limit reached|${NOW / 1000 - 60}`,
    'resets 11:55am (Europe/London)',
    'resets Oct 6, 9am (Europe/London)',
    'resets 3pm (Not/AZone)',
    'try again later',
  ])('does not trust %s', (line) => {
    expect(parseResetAt(line, NOW)).toBeNull();
  });
});

describe('limit cool-down', () => {
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'tb-limit-unit-'));
    dirs.push(dir);
    const file = limitFilePath(dir, 7);
    return { file, open: (now: number) => createLimitCooldown({ file, now, logger }) };
  }

  it('grows the default backoff to a cap and resets after a clean run', () => {
    const c = setup().open(NOW);
    let at = NOW;
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      const until = c.hit(at, null);
      waits.push((until - at) / MIN);
      at = until;
    }
    expect(waits).toEqual([30, 60, 120, 240, 240, 240]);
    expect(LIMIT_MAX_BACKOFF_MS).toBe(240 * MIN);
    c.clear(at);
    expect(c.hit(at, null) - at).toBe(30 * MIN);
  });

  it('does not grow for runs that hit the limit together, and bounds a reported reset', () => {
    const c = setup().open(NOW);
    expect(c.hit(NOW, null)).toBe(NOW + 30 * MIN);
    expect(c.hit(NOW + MIN, null)).toBe(NOW + 30 * MIN);
    expect(c.hit(NOW + MIN, NOW + 72 * 60 * MIN)).toBe(NOW + MIN + LIMIT_MAX_PAUSE_MS);
  });

  it('survives a restart and tolerates a corrupt file', () => {
    const { file, open } = setup();
    open(NOW).hit(NOW, NOW + 90 * MIN);
    expect(open(NOW + MIN).until(NOW + MIN)).toBe(NOW + 90 * MIN);
    writeFileSync(file, 'nope');
    expect(open(NOW).until(NOW)).toBeNull();
  });
});

describe('failure hint', () => {
  it('redacts tokens, escapes control characters and stays bounded', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig_nature';
    const secrets = [
      'tb_abcdef123456',
      'github_pat_11ABC_def456',
      'ghp_abcdefghij0123456789',
      'sk-ant-abc123-def456',
      jwt,
      'opaque-bearer-value',
      'hunter2pass',
      'known-exact-value',
      'crsr_abc123def456',
      'key_abc123def456',
      'glpat-abc123def456',
      'AKIAABCDEFGHIJKLMNOP',
    ];
    const text = `a ${secrets.slice(0, 5).join(' ')} Authorization: Bearer ${secrets[5]} password=${secrets[6]} ${secrets.slice(7).join(' ')}`;
    const hint = sanitizeHint(`${text}\u0007\u009b\u202e`, ['known-exact-value']);
    for (const secret of secrets) expect(hint).not.toContain(secret);
    expect(hint).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(sanitizeHint('x '.repeat(5000))).toHaveLength(300);
  });

  it('redacts before cutting, so no token tail survives', () => {
    expect(sanitizeHint(`tb_${'a1'.repeat(400)} end`)).toBe('[redacted] end');
  });

  it('prefers stderr and falls back to stdout', () => {
    expect(failureHint({ stderrTail: 'one\ntwo\n', stdoutTail: 'out' })).toBe('one | two');
    expect(failureHint({ stderrTail: '', stdoutTail: 'out\n' })).toBe('out');
    expect(failureHint({ stderrTail: '', stdoutTail: '' })).toBe('');
  });
});
