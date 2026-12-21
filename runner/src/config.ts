/**
 * Runner configuration, parsed once from the environment.
 *
 * The runner is a standalone program outside `src/server`: it has its own
 * `RUNNER_*` variables so a shell used for the server never accidentally
 * configures (or leaks credentials into) agent runs. The entrypoint loads
 * `runner.env` before calling this parser (`envFile.ts`); this function
 * stays a pure read of the record it is given. Error messages name the
 * variable but never echo secret values.
 */

export type RunnerMode = 'legacy' | 'managed';

/**
 * This machine's verified local execution profile (7A): the exact
 * profile id, provider, and model/version the agent command runs,
 * plus the reasoning setting where supported. Parsed from the
 * `RUNNER_MODEL_*` variables as one all-or-nothing mapping — a
 * partial profile is a config error, never a guess.
 */
export interface RunnerModelProfile {
  profileId: string;
  provider: string;
  model: string;
  reasoningEffort?: string;
}

export interface RunnerConfig {
  /**
   * Which supervisor this process runs: `managed` claims queued backlog
   * work. Unset in hand-built configs means `managed`. `legacy` is
   * refused at parse time.
   */
  mode?: RunnerMode;
  /** Taskboard origin, e.g. `http://localhost:8787` (no trailing slash). */
  baseUrl: string;
  /** Dedicated per-machine MCP API token (`tb_…`). Never logged. */
  apiToken: string;
  /** Agent command template; see `spawner.ts` for placeholders. */
  agentCommand: string;
  pollIntervalMs: number;
  maxConcurrent: number;
  runTimeoutMs: number;
  /** Base folder for the slug fallback when a repository has no folder hint. */
  workspaceRoot?: string;
  /**
   * Dedicated local root under which managed issue workspaces and per-run checkouts are created
   * (see `workspace.ts`). Never a checkout the operator works in directly.
   */
  managedWorkspaceRoot?: string;
  /**
   * Local repository allowlist for managed runs (`RUNNER_REPOSITORIES`):
   * server repository id → optional operator checkout path + expected
   * `origin`. Managed provisioning refuses a work repository with no mapping
   * (typed setup block) instead of guessing.
   */
  repositories: RunnerRepositoryMapping[];
  /** Consecutive failed attempts tolerated before the runner stops retrying. */
  maxRetries: number;
  retryBackoffMs: number;
  retryMaxBackoffMs: number;
  /** Grace between SIGTERM and SIGKILL when a run times out. */
  killGraceMs: number;
  /**
   * Managed supervisor: server agent profile id sent on
   * `claim_next_issue`. Required; config parsing refuses a missing id.
   */
  managedAgentId?: number;
  /** Managed supervisor: optional project-key scope for claims. */
  managedProjectKey?: string;
  /**
   * Managed supervisor: dedicated root for per-run outcome directories
   * (one private directory per run holding `TASKBOARD_RESULT_PATH`).
   * Defaults inside the supervisor when unset.
   */
  managedOutcomeRoot?: string;
  /** Managed lease renewal cadence; the supervisor defaults to 3 minutes. */
  managedHeartbeatIntervalMs?: number;
  /** Per-request deadline for managed calls, always before lease expiry. */
  managedRequestTimeoutMs?: number;
  /**
   * Verified local model profile for this machine's command mapping
   * (7A). Strict work is spawned only when this profile id exactly
   * matches the work's required profile; otherwise the run is held
   * without spawning — never substituted with another profile.
   */
  modelProfile?: RunnerModelProfile;
  /**
   * Git URL of the skill pack this machine clones for factory runs
   * (`RUNNER_SKILL_PACK_GIT_URL`). Optional: managed work without a
   * skill index does not need it. When work carries a skill index and
   * this is unset, the supervisor refuses to spawn.
   */
  skillPackGitUrl?: string;
  /**
   * Usage cap (`RUNNER_MAX_RUNS_PER_WINDOW`): at most this many run starts
   * per sliding `usageWindowMs`. Unset means no cap.
   */
  maxRunsPerWindow?: number;
  usageWindowMs?: number;
}

function parseModelProfile(
  env: Record<string, string | undefined>,
): RunnerModelProfile | undefined {
  const profileId = clean(env.RUNNER_MODEL_PROFILE_ID);
  const provider = clean(env.RUNNER_MODEL_PROVIDER);
  const model = clean(env.RUNNER_MODEL);
  const reasoningEffort = clean(env.RUNNER_MODEL_REASONING_EFFORT);
  if (
    profileId === undefined &&
    provider === undefined &&
    model === undefined &&
    reasoningEffort === undefined
  ) {
    return undefined;
  }
  const missing = [
    ...(profileId === undefined ? ['RUNNER_MODEL_PROFILE_ID'] : []),
    ...(provider === undefined ? ['RUNNER_MODEL_PROVIDER'] : []),
    ...(model === undefined ? ['RUNNER_MODEL'] : []),
  ];
  if (missing.length > 0) {
    throw new RunnerConfigError(
      `Incomplete local model profile: ${missing.join(', ')} must also be set (RUNNER_MODEL_PROFILE_ID, RUNNER_MODEL_PROVIDER and RUNNER_MODEL name this machine's exact command mapping; a partial profile is never guessed)`,
    );
  }
  return {
    profileId: profileId!,
    provider: provider!,
    model: model!,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
  };
}

/**
 * One local checkout the runner may provision managed worktrees from.
 * Identity is the server repository `id` plus the checkout's git remote —
 * never the display name or a server-supplied folder.
 */
export interface RunnerRepositoryMapping {
  id: number;
  /**
   * Operator checkout the durable clone is seeded from. Absent means the
   * durable clone is created by `git clone <expectedRemote>`.
   */
  path?: string;
  expectedRemote: string;
}

export class RunnerConfigError extends Error {
  readonly code = 'RUNNER_CONFIG_ERROR';

  constructor(message: string) {
    super(message);
    this.name = 'RunnerConfigError';
  }
}

export const RUNNER_DEFAULTS = {
  baseUrl: 'http://localhost:8787',
  pollIntervalMs: 30_000,
  maxConcurrent: 1,
  runTimeoutMs: 30 * 60_000,
  maxRetries: 3,
  retryBackoffMs: 60_000,
  retryMaxBackoffMs: 15 * 60_000,
  killGraceMs: 5_000,
  usageWindowMs: 5 * 60 * 60_000,
} as const;

function clean(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function intEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  bounds: { min: number; max?: number },
): number {
  const raw = clean(env[name]);
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new RunnerConfigError(`${name} must be a non-negative integer (got "${raw}")`);
  }
  const value = Number(raw);
  if (value < bounds.min) {
    throw new RunnerConfigError(`${name} must be at least ${bounds.min} (got ${value})`);
  }
  if (bounds.max !== undefined && value > bounds.max) {
    throw new RunnerConfigError(`${name} must be at most ${bounds.max} (got ${value})`);
  }
  return value;
}

function normalizeBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RunnerConfigError(`RUNNER_BASE_URL is not a valid URL: "${raw}"`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new RunnerConfigError(`RUNNER_BASE_URL must use http(s), got "${url.protocol}"`);
  }
  if (url.username || url.password) {
    // Credentials in a URL would end up in logs and child-process argv.
    throw new RunnerConfigError('RUNNER_BASE_URL must not contain credentials');
  }
  const path = url.pathname.replace(/\/+$/, '');
  // A base URL may carry a path prefix (reverse-proxied installs), but the
  // MCP endpoint itself is appended by the client as `${baseUrl}/mcp`.
  return `${url.origin}${path === '/' ? '' : path}`;
}

/**
 * Parses `RUNNER_REPOSITORIES` (a JSON array of `{id, path?, expectedRemote}`).
 * Shape and uniqueness are enforced here; canonical-path, overlap, and git
 * identity checks happen in `workspace.ts` before any worktree is created.
 */
export function parseRepositoryMappings(
  raw: string | undefined,
): RunnerRepositoryMapping[] {
  const text = clean(raw);
  if (text === undefined) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RunnerConfigError(
      'RUNNER_REPOSITORIES must be a JSON array of {id, path?, expectedRemote} objects',
    );
  }
  if (!Array.isArray(parsed)) {
    throw new RunnerConfigError(
      'RUNNER_REPOSITORIES must be a JSON array of {id, path?, expectedRemote} objects',
    );
  }
  const mappings: RunnerRepositoryMapping[] = [];
  const seenIds = new Set<number>();
  const seenPaths = new Set<string>();
  for (const entry of parsed) {
    const candidate = entry as Partial<RunnerRepositoryMapping> | null;
    const id = candidate?.id;
    const rawPath = candidate?.path;
    // A present-but-blank path is a typo, not "clone from the remote".
    if (rawPath !== undefined && (typeof rawPath !== 'string' || rawPath.trim() === '')) {
      throw new RunnerConfigError(
        'RUNNER_REPOSITORIES entry path must be a non-empty string when present',
      );
    }
    const path = rawPath?.trim();
    const expectedRemote =
      typeof candidate?.expectedRemote === 'string' ? candidate.expectedRemote.trim() : '';
    if (
      typeof id !== 'number' ||
      !Number.isInteger(id) ||
      id < 1 ||
      expectedRemote === ''
    ) {
      throw new RunnerConfigError(
        'RUNNER_REPOSITORIES entries must carry a positive integer id and a non-empty expectedRemote (path is optional)',
      );
    }
    if (seenIds.has(id)) {
      throw new RunnerConfigError(`RUNNER_REPOSITORIES has a duplicate repository id ${id}`);
    }
    if (path !== undefined) {
      if (seenPaths.has(path)) {
        throw new RunnerConfigError(`RUNNER_REPOSITORIES repeats the checkout path "${path}"`);
      }
      seenPaths.add(path);
    }
    seenIds.add(id);
    mappings.push({ id, ...(path !== undefined ? { path } : {}), expectedRemote });
  }
  return mappings;
}

export function parseRunnerConfig(
  env: Record<string, string | undefined>,
): RunnerConfig {
  const apiToken = clean(env.RUNNER_API_TOKEN);
  if (apiToken === undefined) {
    throw new RunnerConfigError(
      'RUNNER_API_TOKEN is required: create a dedicated API token for this runner (Settings -> MCP tokens) and set it in runner.env or the process environment',
    );
  }
  if (!apiToken.startsWith('tb_')) {
    // Deliberately do not echo the value: it may be a real secret.
    throw new RunnerConfigError(
      'RUNNER_API_TOKEN must be a Taskboard API token (starts with "tb_")',
    );
  }

  const agentCommand = clean(env.RUNNER_AGENT_COMMAND);
  if (agentCommand === undefined) {
    throw new RunnerConfigError(
      'RUNNER_AGENT_COMMAND is required: set the agent command template in runner.env or the process environment, e.g. \'claude -p "{prompt}"\' or a wrapper script path',
    );
  }

  const rawMode = clean(env.RUNNER_MODE);
  let mode: RunnerMode = 'managed';
  if (rawMode !== undefined) {
    if (rawMode === 'legacy') {
      throw new RunnerConfigError(
        'RUNNER_MODE=legacy is no longer supported; set RUNNER_MODE=managed and RUNNER_AGENT_ID',
      );
    }
    if (rawMode !== 'managed') {
      throw new RunnerConfigError(
        `RUNNER_MODE must be "managed" (got "${rawMode}")`,
      );
    }
    mode = rawMode;
  }
  const managedAgentId = ((): number | undefined => {
    const raw = clean(env.RUNNER_AGENT_ID);
    if (raw === undefined) return undefined;
    if (!/^\d+$/.test(raw) || Number(raw) < 1) {
      throw new RunnerConfigError(
        `RUNNER_AGENT_ID must be a positive integer (got "${raw}")`,
      );
    }
    return Number(raw);
  })();
  if (mode === 'managed' && managedAgentId === undefined) {
    throw new RunnerConfigError(
      'RUNNER_AGENT_ID is required when RUNNER_MODE=managed: register an agent profile for the runner token (Settings → Agents) and set its id in runner.env or the process environment',
    );
  }

  const maxRunsPerWindow =
    clean(env.RUNNER_MAX_RUNS_PER_WINDOW) === undefined
      ? undefined
      : intEnv(env, 'RUNNER_MAX_RUNS_PER_WINDOW', 0, { min: 1 });
  const managedWorkspaceRoot = clean(env.RUNNER_MANAGED_WORKSPACE_ROOT);
  if (maxRunsPerWindow !== undefined && managedWorkspaceRoot === undefined) {
    throw new RunnerConfigError(
      'RUNNER_MAX_RUNS_PER_WINDOW requires RUNNER_MANAGED_WORKSPACE_ROOT: the usage window is persisted under it so a restart does not reset the cap',
    );
  }

  return {
    mode,
    baseUrl: normalizeBaseUrl(clean(env.RUNNER_BASE_URL) ?? RUNNER_DEFAULTS.baseUrl),
    apiToken,
    agentCommand,
    pollIntervalMs: intEnv(env, 'RUNNER_POLL_INTERVAL_MS', RUNNER_DEFAULTS.pollIntervalMs, {
      min: 1_000,
    }),
    maxConcurrent: intEnv(env, 'RUNNER_MAX_CONCURRENT', RUNNER_DEFAULTS.maxConcurrent, {
      min: 1,
      max: 16,
    }),
    runTimeoutMs: intEnv(env, 'RUNNER_RUN_TIMEOUT_MS', RUNNER_DEFAULTS.runTimeoutMs, {
      min: 1_000,
    }),
    workspaceRoot: clean(env.RUNNER_WORKSPACE_ROOT),
    managedWorkspaceRoot,
    repositories: parseRepositoryMappings(env.RUNNER_REPOSITORIES),
    maxRetries: intEnv(env, 'RUNNER_MAX_RETRIES', RUNNER_DEFAULTS.maxRetries, { min: 1 }),
    retryBackoffMs: intEnv(
      env,
      'RUNNER_RETRY_BACKOFF_MS',
      RUNNER_DEFAULTS.retryBackoffMs,
      { min: 0 },
    ),
    retryMaxBackoffMs: intEnv(
      env,
      'RUNNER_RETRY_MAX_BACKOFF_MS',
      RUNNER_DEFAULTS.retryMaxBackoffMs,
      { min: 0 },
    ),
    killGraceMs: intEnv(env, 'RUNNER_KILL_GRACE_MS', RUNNER_DEFAULTS.killGraceMs, { min: 0 }),
    managedAgentId,
    managedProjectKey: clean(env.RUNNER_PROJECT_KEY),
    managedOutcomeRoot: clean(env.RUNNER_OUTCOME_ROOT),
    managedHeartbeatIntervalMs: intEnv(
      env,
      'RUNNER_MANAGED_HEARTBEAT_INTERVAL_MS',
      180_000,
      { min: 1_000 },
    ),
    managedRequestTimeoutMs: intEnv(
      env,
      'RUNNER_MANAGED_REQUEST_TIMEOUT_MS',
      30_000,
      { min: 1_000 },
    ),
    modelProfile: parseModelProfile(env),
    skillPackGitUrl: clean(env.RUNNER_SKILL_PACK_GIT_URL),
    ...(maxRunsPerWindow !== undefined ? { maxRunsPerWindow } : {}),
    usageWindowMs: intEnv(env, 'RUNNER_USAGE_WINDOW_MS', RUNNER_DEFAULTS.usageWindowMs, {
      min: 60_000,
    }),
  };
}
