import { describe, it, expect } from 'vitest';
import {
  averageDurationMs,
  medianDurationMs,
} from '../../src/server/services/insights.js';

describe('averageDurationMs', () => {
  it('returns null for no samples and the mean otherwise', () => {
    expect(averageDurationMs([])).toBeNull();
    expect(averageDurationMs([5])).toBe(5);
    expect(averageDurationMs([2, 4])).toBe(3);
    expect(averageDurationMs([1, 4, 10])).toBe(5);
  });
});

describe('medianDurationMs', () => {
  it('returns null for no samples', () => {
    expect(medianDurationMs([])).toBeNull();
  });

  it('odd counts take the middle value after sorting', () => {
    expect(medianDurationMs([7])).toBe(7);
    expect(medianDurationMs([10, 1, 4])).toBe(4);
    // Distinct from the mean (5) — guards against median-by-mean drift.
    expect(medianDurationMs([1, 4, 10])).not.toBe(averageDurationMs([1, 4, 10]));
  });

  it('even counts take the mean of the two middle values', () => {
    expect(medianDurationMs([3, 1])).toBe(2);
    expect(medianDurationMs([10, 4, 1, 7])).toBe(5.5);
    expect(medianDurationMs([8, 2, 6, 4])).toBe(5);
  });

  it('does not reorder the caller array', () => {
    const values = [10, 1, 4];
    medianDurationMs(values);
    expect(values).toEqual([10, 1, 4]);
  });
});
