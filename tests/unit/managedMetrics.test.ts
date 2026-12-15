import { describe, it, expect } from 'vitest';
import { formatRate } from '../../src/web/lib/managedMetrics.js';

// I2: percentages are suppressed below a denominator of five — the
// counts remain visible, but a handful of cycles is not presented as
// a rate. Zero denominator shows no number at all.
describe('formatRate', () => {
  it('zero denominator: no number (never 0% or 100%)', () => {
    expect(formatRate({ numerator: 0, denominator: 0, rate: null })).toBe(
      'Not enough data yet',
    );
  });

  it('denominators 1-4 show counts without a percentage', () => {
    expect(formatRate({ numerator: 1, denominator: 1, rate: 1 })).toBe('1 of 1');
    expect(formatRate({ numerator: 0, denominator: 1, rate: 0 })).toBe('0 of 1');
    expect(formatRate({ numerator: 3, denominator: 4, rate: 0.75 })).toBe('3 of 4');
  });

  it('denominator 5 and above shows counts with the percentage', () => {
    expect(formatRate({ numerator: 4, denominator: 5, rate: 0.8 })).toBe(
      '4 of 5 (80%)',
    );
    expect(formatRate({ numerator: 0, denominator: 12, rate: 0 })).toBe(
      '0 of 12 (0%)',
    );
  });
});
