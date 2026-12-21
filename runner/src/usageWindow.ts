import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { RunnerLogger } from './runner.js';

/**
 * Sliding-window count of run starts for one agent. Persisted so a runner
 * restart cannot reset the cap and burn a subscription window that the
 * previous process already spent.
 */
export interface UsageWindow {
  readonly maxRuns: number;
  readonly windowMs: number;
  /** Starts still inside the window at `now`. */
  count(now: number): number;
  /** Records one started run and persists the window. */
  record(now: number): void;
  /** When the oldest in-window start leaves the window, or null when empty. */
  oldestExpiresAt(now: number): number | null;
}

export function usageFilePath(managedRoot: string, agentId: number): string {
  return join(managedRoot, '.usage', `${agentId}.json`);
}

export function createUsageWindow(options: {
  file: string;
  maxRuns: number;
  windowMs: number;
  now: number;
  logger: RunnerLogger;
}): UsageWindow {
  const { file, maxRuns, windowMs, logger } = options;
  let starts: number[] = load(file, options.now, windowMs, logger);

  function prune(now: number): void {
    starts = starts.filter((t) => t > now - windowMs);
  }

  return {
    maxRuns,
    windowMs,
    count(now) {
      prune(now);
      return starts.length;
    },
    record(now) {
      prune(now);
      starts.push(now);
      persist(file, starts, logger);
    },
    oldestExpiresAt(now) {
      prune(now);
      return starts.length === 0 ? null : Math.min(...starts) + windowMs;
    },
  };
}

function load(file: string, now: number, windowMs: number, logger: RunnerLogger): number[] {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn(`usage window ${file} is unreadable; starting empty`);
    }
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(text);
    const raw = (parsed as { starts?: unknown } | null)?.starts;
    if (!Array.isArray(raw) || !raw.every((t) => typeof t === 'number' && Number.isFinite(t))) {
      throw new Error('malformed');
    }
    return (raw as number[]).filter((t) => t > now - windowMs);
  } catch {
    logger.warn(`usage window ${file} is corrupt; starting empty`);
    return [];
  }
}

function persist(file: string, starts: number[], logger: RunnerLogger): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ starts }), { mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    // Counting continues in memory; only restart survival is lost.
    logger.error(
      `could not persist usage window ${file} (${(err as NodeJS.ErrnoException).code ?? 'error'})`,
    );
  }
}
