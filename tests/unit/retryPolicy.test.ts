import { describe, it, expect } from 'vitest';
import { retryDelayMs } from '../../src/server/lib/retryPolicy.js';

describe('retryDelayMs', () => {
  it('matches the brief sequence: 60s, 120s, then exhausted at the default cap', () => {
    expect([1, 2, 3].map((n) => retryDelayMs(n))).toEqual([60_000, 120_000, null]);
  });

  it('counts consecutive failures including the first attempt', () => {
    // maxAttempts=1: the first failure already exhausts the budget.
    expect(retryDelayMs(1, 1)).toBeNull();
    expect(retryDelayMs(1, 5)).toBe(60_000);
    expect(retryDelayMs(4, 5)).toBe(480_000);
    expect(retryDelayMs(5, 5)).toBeNull();
    expect(retryDelayMs(99, 3)).toBeNull();
  });

  it('caps the backoff at 15 minutes', () => {
    expect(retryDelayMs(8, 30)).toBe(900_000);
    expect(retryDelayMs(12, 30)).toBe(900_000);
    expect(retryDelayMs(3, 30)).toBe(240_000);
  });
});
