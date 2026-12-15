/**
 * Managed retry backoff (2C). `failures` counts consecutive failures
 * including the first attempt, so at the default `maxAttempts = 3` the
 * sequence is 60s, 120s, then held for a human (null). The delay doubles
 * from one minute and is capped at fifteen minutes; a deliberate human
 * retry resets the consecutive-failure count, never the attempt ordinal.
 */
export function retryDelayMs(failures: number, maxAttempts = 3): number | null {
  if (failures >= maxAttempts) return null;
  return Math.min(900_000, 60_000 * 2 ** (failures - 1));
}
