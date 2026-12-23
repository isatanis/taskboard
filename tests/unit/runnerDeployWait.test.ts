import { describe, expect, it } from 'vitest';
import { commitMatches, waitForDeploy } from '../../runner/src/deployWait.js';

const SHA = 'abcdef0123456789abcdef0123456789abcdef01';

function clock() {
  let nowMs = 0;
  return {
    now: () => nowMs,
    sleep: async (ms: number) => {
      nowMs += ms;
    },
  };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('commitMatches', () => {
  it('compares case-insensitively and accepts a 7+ character prefix either way', () => {
    expect(commitMatches(SHA.toUpperCase(), SHA)).toBe(true);
    expect(commitMatches(SHA.slice(0, 7), SHA)).toBe(true);
    expect(commitMatches(SHA, SHA.slice(0, 9))).toBe(true);
    expect(commitMatches(SHA.slice(0, 6), SHA)).toBe(false);
    expect(commitMatches('1234567', SHA)).toBe(false);
    expect(commitMatches('', SHA)).toBe(false);
    expect(commitMatches(`${SHA} && id`, SHA)).toBe(false);
  });
});

describe('waitForDeploy', () => {
  it('returns observed once the health commit matches', async () => {
    const c = clock();
    let calls = 0;
    const result = await waitForDeploy({
      healthUrl: 'https://app.test/healthz',
      targetShas: [SHA],
      timeoutMs: 900_000,
      fetchFn: async () => json({ commit: ++calls < 3 ? 'f'.repeat(40) : SHA }),
      ...c,
    });
    expect(result).toEqual({ status: 'observed', commit: SHA });
    expect(calls).toBe(3);
  });

  it('matches any one of several repository merge commits', async () => {
    const result = await waitForDeploy({
      healthUrl: 'https://app.test/healthz',
      targetShas: ['1'.repeat(40), SHA],
      timeoutMs: 60_000,
      fetchFn: async () => json({ commit: SHA.slice(0, 10) }),
      ...clock(),
    });
    expect(result.status).toBe('observed');
  });

  it('times out with the last observed commit and polls every 15 seconds', async () => {
    const c = clock();
    const stamps: number[] = [];
    const result = await waitForDeploy({
      healthUrl: 'https://app.test/healthz',
      targetShas: [SHA],
      timeoutMs: 60_000,
      fetchFn: async () => {
        stamps.push(c.now());
        return json({ commit: 'e'.repeat(40) });
      },
      ...c,
    });
    expect(result).toEqual({ status: 'timeout', lastObserved: 'e'.repeat(40) });
    expect(stamps).toEqual([0, 15_000, 30_000, 45_000, 60_000]);
  });

  it('treats errors, non-2xx and missing commits as not yet deployed', async () => {
    const c = clock();
    const responses = [
      () => Promise.reject(new Error('down')),
      () => Promise.resolve(json({}, 503)),
      () => Promise.resolve(json({ status: 'ok', commit: null })),
      () => Promise.resolve(new Response('not json', { status: 200 })),
    ];
    let i = 0;
    const result = await waitForDeploy({
      healthUrl: 'https://app.test/healthz',
      targetShas: [SHA],
      timeoutMs: 45_000,
      fetchFn: () => responses[Math.min(i++, responses.length - 1)]!(),
      ...c,
    });
    expect(result).toEqual({ status: 'timeout', lastObserved: null });
  });

  it('asks about another commit only when it is hex, and keeps waiting on failure', async () => {
    const asked: string[] = [];
    const reported = ['--upload-pack=x', 'main', `${SHA}; id`, 'f'.repeat(40), 'e'.repeat(40)];
    let i = 0;
    const result = await waitForDeploy({
      healthUrl: 'https://app.test/healthz',
      targetShas: [SHA],
      timeoutMs: 90_000,
      fetchFn: async () => json({ commit: reported[Math.min(i++, reported.length - 1)] }),
      containsTarget: async (observed) => {
        asked.push(observed);
        if (observed.startsWith('f')) throw new Error('git failed');
        return true;
      },
      ...clock(),
    });
    expect(result).toEqual({ status: 'observed', commit: 'e'.repeat(40) });
    expect(asked).toEqual(['f'.repeat(40), 'e'.repeat(40)]);
  });

  it('aborts when the run is lost while the commit is being checked', async () => {
    let lost = false;
    const result = await waitForDeploy({
      healthUrl: 'https://app.test/healthz',
      targetShas: [SHA],
      timeoutMs: 60_000,
      fetchFn: async () => json({ commit: 'f'.repeat(40) }),
      containsTarget: async () => {
        lost = true;
        return true;
      },
      shouldStop: () => lost,
      ...clock(),
    });
    expect(result).toEqual({ status: 'aborted' });
  });

  it('stops without polling when told to', async () => {
    const result = await waitForDeploy({
      healthUrl: 'https://app.test/healthz',
      targetShas: [SHA],
      timeoutMs: 60_000,
      fetchFn: async () => json({ commit: SHA }),
      shouldStop: () => true,
      ...clock(),
    });
    expect(result).toEqual({ status: 'aborted' });
  });
});
