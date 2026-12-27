/**
 * Post-deploy wait for QA runs. The deployed app must answer GET on its
 * health URL with JSON carrying the commit it runs (`{ "commit": "<sha>" }`;
 * in Coolify that is the build-time `SOURCE_COMMIT`). QA starts only once
 * that commit is the merged commit or a descendant of it, so a stale deploy
 * is never tested.
 *
 * Standalone runner code: the fetch, clock and sleep are injected so tests
 * never touch the network or real time.
 */

export const DEPLOY_POLL_INTERVAL_MS = 15_000;
export const DEPLOY_REQUEST_TIMEOUT_MS = 10_000;
// At least 7 characters; anything that is not hex is never a commit.
const COMMIT_PATTERN = /^[0-9a-f]{7,64}$/;

export type DeployWaitResult =
  | { status: 'observed'; commit: string }
  | { status: 'timeout'; lastObserved: string | null }
  | { status: 'aborted' };

export interface DeployWaitOptions {
  healthUrl: string;
  /** Merge commit SHAs; any one matching counts (multi-repository changes). */
  targetShas: readonly string[];
  /** Whether a commit other than a target contains one (a newer deploy). */
  containsTarget?: (observed: string) => Promise<boolean>;
  timeoutMs: number;
  fetchFn: (url: string, init: { signal: AbortSignal }) => Promise<Response>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** True when the run lost its lease or the runner is shutting down. */
  shouldStop?: () => boolean;
  pollIntervalMs?: number;
  requestTimeoutMs?: number;
}

/** Case-insensitive; a prefix of at least 7 characters on either side matches. */
export function commitMatches(observed: string, target: string): boolean {
  const a = observed.trim().toLowerCase();
  const b = target.trim().toLowerCase();
  if (!COMMIT_PATTERN.test(a) || !COMMIT_PATTERN.test(b)) return false;
  return a.startsWith(b) || b.startsWith(a);
}

async function readCommit(
  options: DeployWaitOptions,
  requestTimeoutMs: number,
): Promise<string | null> {
  try {
    const response = await options.fetchFn(options.healthUrl, {
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    const commit =
      typeof body === 'object' && body !== null && !Array.isArray(body)
        ? (body as { commit?: unknown }).commit
        : undefined;
    return typeof commit === 'string' && commit.trim() !== '' ? commit.trim() : null;
  } catch {
    return null;
  }
}

export async function healthUrlReturnsOk(
  healthUrl: string,
  fetchFn: DeployWaitOptions['fetchFn'],
  requestTimeoutMs: number = DEPLOY_REQUEST_TIMEOUT_MS,
): Promise<boolean> {
  try {
    const response = await fetchFn(healthUrl, {
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function waitForDeploy(options: DeployWaitOptions): Promise<DeployWaitResult> {
  const interval = options.pollIntervalMs ?? DEPLOY_POLL_INTERVAL_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEPLOY_REQUEST_TIMEOUT_MS;
  const deadline = options.now() + options.timeoutMs;
  let lastObserved: string | null = null;
  for (;;) {
    if (options.shouldStop?.() === true) return { status: 'aborted' };
    const commit = await readCommit(options, requestTimeoutMs);
    if (commit !== null) {
      lastObserved = commit;
      const matched =
        options.targetShas.some((sha) => commitMatches(commit, sha)) ||
        (COMMIT_PATTERN.test(commit.toLowerCase()) &&
          (await options.containsTarget?.(commit).catch(() => false)) === true);
      // The check can take a while (git fetch): the lease may be gone by now.
      if (options.shouldStop?.() === true) return { status: 'aborted' };
      if (matched) return { status: 'observed', commit };
    }
    if (options.now() + interval > deadline) return { status: 'timeout', lastObserved };
    await options.sleep(interval);
  }
}
