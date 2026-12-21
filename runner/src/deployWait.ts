/**
 * Post-deploy wait for QA runs. The deployed app must answer GET on its
 * health URL with JSON carrying the commit it runs (`{ "commit": "<sha>" }`;
 * in Coolify that is the build-time `SOURCE_COMMIT`). QA starts only once
 * that commit matches the merged commit, so a stale deploy is never tested.
 *
 * Standalone runner code: the fetch, clock and sleep are injected so tests
 * never touch the network or real time.
 */

export const DEPLOY_POLL_INTERVAL_MS = 15_000;
export const DEPLOY_REQUEST_TIMEOUT_MS = 10_000;
const MIN_PREFIX_LENGTH = 7;

export type DeployWaitResult =
  | { status: 'observed'; commit: string }
  | { status: 'timeout'; lastObserved: string | null }
  | { status: 'aborted' };

export interface DeployWaitOptions {
  healthUrl: string;
  /** Merge commit SHAs; any one matching counts (multi-repository changes). */
  targetShas: readonly string[];
  timeoutMs: number;
  fetchFn: (url: string, init: { signal: AbortSignal }) => Promise<Response>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** True when the run lost its lease or the runner is shutting down. */
  shouldStop?: () => boolean;
  pollIntervalMs?: number;
  requestTimeoutMs?: number;
  onPoll?: (detail: string) => void;
}

/** Case-insensitive; a prefix of at least 7 characters on either side matches. */
export function commitMatches(observed: string, target: string): boolean {
  const a = observed.trim().toLowerCase();
  const b = target.trim().toLowerCase();
  if (a.length < MIN_PREFIX_LENGTH || b.length < MIN_PREFIX_LENGTH) return false;
  return a.startsWith(b) || b.startsWith(a);
}

async function readCommit(
  options: DeployWaitOptions,
  requestTimeoutMs: number,
): Promise<{ commit: string | null; detail: string }> {
  try {
    const response = await options.fetchFn(options.healthUrl, {
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    if (!response.ok) return { commit: null, detail: `HTTP ${response.status}` };
    const body: unknown = await response.json();
    const commit =
      typeof body === 'object' && body !== null && !Array.isArray(body)
        ? (body as { commit?: unknown }).commit
        : undefined;
    if (typeof commit !== 'string' || commit.trim() === '') {
      return { commit: null, detail: 'no commit in health response' };
    }
    return { commit: commit.trim(), detail: `commit ${commit.trim().slice(0, 12)}` };
  } catch (err) {
    return { commit: null, detail: err instanceof Error ? err.name : 'request failed' };
  }
}

export async function waitForDeploy(options: DeployWaitOptions): Promise<DeployWaitResult> {
  const interval = options.pollIntervalMs ?? DEPLOY_POLL_INTERVAL_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEPLOY_REQUEST_TIMEOUT_MS;
  const deadline = options.now() + options.timeoutMs;
  let lastObserved: string | null = null;
  for (;;) {
    if (options.shouldStop?.() === true) return { status: 'aborted' };
    const { commit, detail } = await readCommit(options, requestTimeoutMs);
    options.onPoll?.(detail);
    if (commit !== null) {
      lastObserved = commit;
      if (options.targetShas.some((sha) => commitMatches(commit, sha))) {
        return { status: 'observed', commit };
      }
    }
    if (options.now() + interval > deadline) return { status: 'timeout', lastObserved };
    await options.sleep(interval);
  }
}
