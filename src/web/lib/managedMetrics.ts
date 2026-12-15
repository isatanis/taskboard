import type { ManagedRate } from '../../shared/contracts.js';

/**
 * Rate display for managed outcome rates (6B review I2), counts always
 * attached. A zero denominator shows no number at all (never 0%/100%),
 * and below a denominator of five the bare counts are shown without a
 * percentage — a handful of cycles is counts, not a rate.
 */
export function formatRate(rate: ManagedRate): string {
  if (rate.denominator === 0 || rate.rate === null) return 'Not enough data yet';
  const counts = `${rate.numerator} of ${rate.denominator}`;
  if (rate.denominator < 5) return counts;
  return `${counts} (${Math.round(rate.rate * 100)}%)`;
}
