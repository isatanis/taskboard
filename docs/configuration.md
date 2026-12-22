# Configuration

The server reads environment variables once at startup through the Zod schema in `src/server/env.ts`. `DATABASE_URL` and `SESSION_SECRET` are required. If either is missing, the process exits during env parsing and does not listen.

Empty strings for the optional GitHub variables count as unset (`optionalEnvString` trims and treats `""` as absent). An empty GitHub integration does not stop boot.

Compose-only variables are **not** read by the server. `docker-compose.yml` uses them to start Postgres and to build `DATABASE_URL` for the app container.

## Server variables

These are the only variables `parseEnv` reads. Other names in the environment are not copied onto the parsed config, and they do not fail startup.

| Variable | Required? | Default | Used by | Notes |
|---|---|---|---|---|
| `DATABASE_URL` | Yes | None | Server | Postgres connection string. Outside Compose, set it yourself (see `.env.example`). **Do not set it in Compose or Coolify.** Compose sets it to `postgres://<POSTGRES_USER>:<POSTGRES_PASSWORD>@db:5432/<POSTGRES_DB>`. |
| `SESSION_SECRET` | Yes | None | Server (required at startup) | Non-empty secret. The server refuses to start without it. Generate one, for example `openssl rand -hex 32`. |
| `PORT` | No | `8787` | Server | TCP port the HTTP server listens on. The image also defaults `PORT` to `8787` and exposes that port. |
| `GITHUB_APP_ID` | No | Unset | Server | GitHub App id. Empty or whitespace counts as unset. Both this and `GITHUB_APP_PRIVATE_KEY` must be set or the GitHub client stays unconfigured. |
| `GITHUB_APP_PRIVATE_KEY` | No | Unset | Server | PEM private key. A real multi-line PEM works. A one-line value with newlines escaped as the two characters `\` and `n` also works; the client turns those into newlines. Empty counts as unset. |
| `GITHUB_WEBHOOK_SECRET` | No | Unset | Server | HMAC secret for `POST /webhooks/github`. Empty counts as unset. When unset, every delivery is rejected with `401` before the body is parsed as JSON. |
| `SOURCE_COMMIT` | No | Unset (`commit: null`) | Server | The commit this build runs, reported as `commit` by `GET /healthz`. Post-deploy QA polls it to see when a deploy is live. Coolify provides `SOURCE_COMMIT` as a predefined variable and Compose passes it to the app container; set it by hand only outside Coolify. Empty counts as unset. |
| `TASKBOARD_WAIT_FOR_WORK_ENABLED` | No | Unset (off) | Server | Opt-in wake hints (7D). Only the exact value `true` enables the bounded `wait_for_work` long poll and its `wait_for_work` capability advertisement; empty/unset keeps the default polling-only behavior. See [Managed agents (MCP)](mcp.md) and [Agent runner](runner.md). |

`GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` configure the Octokit app client (installation listing and pull-request lookups). `GITHUB_WEBHOOK_SECRET` is independent: it only verifies webhook signatures. Enabling the integration means setting all three. See [GitHub integration](github-integration.md).

`docker-compose.yml` also sets `BACKUP_DIR=/backups` on `app`; the server backs up there before applying pending migrations, and skips that step when the variable is unset (local development). `BACKUP_ALLOW_UNBACKED_MIGRATION` (default unset) set to exactly `true` lets the server migrate when that backup fails. See [Backups and restore](deployment.md#backups-and-restore).

## Compose-only variables

`docker-compose.yml` reads these from the project `.env` (or from the Coolify environment). The Node process never sees `POSTGRES_USER`, `POSTGRES_PASSWORD`, or `POSTGRES_DB` unless you also put them in `DATABASE_URL` yourself.

| Variable | Required? | Default | Used by | Notes |
|---|---|---|---|---|
| `POSTGRES_USER` | No | `taskboard` | Compose `db` service and the interpolated `DATABASE_URL` | Postgres role name. |
| `POSTGRES_PASSWORD` | Yes, for a real deploy | Empty in `.env.example` (`POSTGRES_PASSWORD:-` in Compose) | Compose `db` service and the interpolated `DATABASE_URL` | See the warning below. On a fresh volume the official Postgres image refuses to initialize without a password, so the `db` service exits and never becomes healthy, and the app (which waits for db health) never starts. |
| `POSTGRES_DB` | No | `taskboard` | Compose `db` service and the interpolated `DATABASE_URL` | Database name created on first init of the `pgdata` volume. |
| `BACKUP_KEEP_DAILY` | No | `14` | Compose `backup` service | Number of daily backups kept. Not a positive number falls back to 14. See [Backups and restore](deployment.md#backups-and-restore). |

### `POSTGRES_PASSWORD` must be URL-safe

Use only `A-Za-z0-9` and `- . _ ~`.

Do not use `# ? % @ : /` (or other characters that are reserved in URLs). Compose interpolates `POSTGRES_PASSWORD` **raw** into:

```text
postgres://${POSTGRES_USER:-taskboard}:${POSTGRES_PASSWORD:-}@db:5432/${POSTGRES_DB:-taskboard}
```

Postgres itself receives the raw password from `POSTGRES_PASSWORD`. If the password contains `#`, `?`, `%`, `@`, `:`, or `/`, the URL the app uses is truncated or misparsed while Postgres expects the original password. The usual symptom is an authentication failure on first deploy that does not mention the URL.

When you set `DATABASE_URL` yourself (no Compose), percent-encode any reserved characters in the password. That path is not the Compose interpolation above.

## Agent runner variables

The standalone runner (`runner/`) reads `RUNNER_*` keys from `runner.env`, then `runner.env.local`, in its working directory, or only from the file named by `--env-file <path>` (or `RUNNER_ENV_FILE` in the process environment; the flag wins), which lets two runners share one checkout with different files. A non-blank process value overrides the file. Any other key in those files is ignored, so a server secret pasted there never reaches the runner or an agent. The server does not read `runner.env`, and the runner does not read `.env`. Copy [`runner.env.example`](../runner.env.example) to `runner.env` (gitignored) on the machine that runs the runner.

| Variable | Required? | Default | Notes |
|---|---|---|---|
| `RUNNER_BASE_URL` | No | `http://localhost:8787` | Taskboard origin (client appends `/mcp`). |
| `RUNNER_API_TOKEN` | Yes | None | Dedicated per-runner `tb_…` token, created separately from any human token. |
| `RUNNER_AGENT_COMMAND` | Yes | None | Agent command template with `{prompt}`/`{issue_key}`/`{folder}` placeholders, run without a shell. |
| `RUNNER_POLL_INTERVAL_MS` | No | `30000` | Minimum `1000`. |
| `RUNNER_MAX_CONCURRENT` | No | `1` | Parallel agent sessions (1–16). |
| `RUNNER_RUN_TIMEOUT_MS` | No | `1800000` | Per-run timeout before SIGTERM/SIGKILL. |
| `RUNNER_KILL_GRACE_MS` | No | `5000` | SIGTERM→SIGKILL grace on timeout. |
| `RUNNER_MODE` | No | `managed` | Managed supervisor for queued backlog work. `legacy` refuses to start. Invalid values fail runner config parsing. `--once` is a real execution cycle, never a dry run. See [Agent runner](runner.md#managed-supervisor-and-child-outcome-protocol). |
| `RUNNER_MANAGED_WORKSPACE_ROOT` | No (managed runs require it) | None | Dedicated local root under which per-run managed worktrees are created (never a checkout you work in). Managed provisioning refuses to start without it. See [Agent runner](runner.md#managed-workspaces). |
| `RUNNER_REPOSITORIES` | No (managed runs require a mapping per repository) | `[]` | JSON array of `{id, path?, expectedRemote}` mapping server repository ids to the expected `origin` URL and, optionally, a local checkout the durable clone is seeded from. Omit `path` to clone `expectedRemote` instead (for a server with no operator checkout). Malformed JSON, duplicate ids, a non-string or blank `path`, or repeated paths fail runner config parsing. See [Agent runner](runner.md#managed-workspaces). |
| `RUNNER_AGENT_ID` | Yes | None | Managed agent profile id (registered under Settings → Managed agents for the runner token) sent on managed `claim_next_issue`. Config parsing refuses a missing id. See [Agent runner](runner.md#managed-supervisor-and-child-outcome-protocol). |
| `RUNNER_PROJECT_KEY` | No | None | Optional project-key scope for managed claims. |
| `RUNNER_OUTCOME_ROOT` | No | Managed root's `.outcomes/` | Root for per-run private outcome directories (`TASKBOARD_RESULT_PATH`). |
| `RUNNER_MANAGED_HEARTBEAT_INTERVAL_MS` | No | `180000` | Managed lease renewal cadence (3 minutes). Minimum `1000`. |
| `RUNNER_MANAGED_REQUEST_TIMEOUT_MS` | No | `30000` | Per-request deadline for managed calls, always before lease expiry. Minimum `1000`. |
| `RUNNER_MODEL_PROFILE_ID` | With `RUNNER_MODEL_PROVIDER` + `RUNNER_MODEL` | None | This machine's verified local model profile id (strict profiles, 7A). All-or-nothing with provider + model: a partial mapping fails runner config parsing instead of being guessed. Must match the profile the agent registration declares; strict work requiring a different tuple is held at spawn-time verification, never substituted. (Spawn-time tuple equality is verified; the child runtime model cannot be proven by the server.) |
| `RUNNER_MODEL_PROVIDER` | With `RUNNER_MODEL_PROFILE_ID` + `RUNNER_MODEL` | None | Provider of the local profile (part of its exact identity). |
| `RUNNER_MODEL` | With `RUNNER_MODEL_PROFILE_ID` + `RUNNER_MODEL_PROVIDER` | None | Exact model/version the agent command runs. An alias or unknown model is not evidence of equivalence. |
| `RUNNER_MODEL_REASONING_EFFORT` | No | None | Reasoning setting of the local profile, where the provider supports one. |
| `RUNNER_SKILL_PACK_GIT_URL` | When claimed work carries a `skillIndex` | None | Git URL of the skill pack this machine clones for factory runs. Set it to the same URL registered for that pack (`https://` or `git@` on the server). Unused for managed work with no skill index; the supervisor refuses to spawn if a skill index is present and this is unset, or if the index pin SHA is missing. Skills are never copied into `~/.cursor/skills` or `~/.claude/skills`. See [Agent runner](runner.md#project-workspaces-and-skill-packs). |
| `RUNNER_MAX_RUNS_PER_WINDOW` | No | None (no cap) | Positive integer. At most this many run starts (spawned children only) per sliding `RUNNER_USAGE_WINDOW_MS`; when full the runner stops claiming until the oldest start ages out, and never switches model. Requires `RUNNER_MANAGED_WORKSPACE_ROOT`: the count is persisted in `<root>/.usage/<agentId>.json` so a restart does not reset it. |
| `RUNNER_USAGE_WINDOW_MS` | No | `18000000` (5 h) | Sliding window for `RUNNER_MAX_RUNS_PER_WINDOW`. Minimum `60000`. |

Setup, safety limits, and examples: [Agent runner](runner.md) and the README [Agent runner](../README.md#agent-runner) section. Never put `RUNNER_API_TOKEN` in the server's `.env`, in Compose, in Coolify, or in git.

### Docker sandbox keys

Read only by the [Docker sandbox](runner.md#docker-sandbox), from the same per-instance env file. The runner itself ignores them. Quoting, `export` and ` #` comments work as they do for `RUNNER_*` keys. For the `TB_*` keys, a non-blank variable in the shell that runs `runner/sandbox.sh` overrides the file.

| Key | Required? | Default | Notes |
|---|---|---|---|
| `GH_TOKEN` | For private clones, push, and pull requests | None | Fine-grained GitHub token limited to the factory repositories. Used by `git` over HTTPS and by `gh`. |
| `GIT_USER_NAME`, `GIT_USER_EMAIL` | For agent commits | None | Commit identity written to the container's git configuration at start. |
| `TB_MEMORY` | No | `4g` | Memory limit, swap included. `/tmp` counts against it. |
| `TB_CPUS` | No | `2` | CPU limit. |
| `TB_PIDS` | No | `1024` | Process and thread limit. |
| `TB_TMP_SIZE` | No | `1g` | Size of the `/tmp` tmpfs. |
| `TB_STOP_GRACE` | No | `35m` | Time `stop` allows for draining before the container is killed. Keep it above `RUNNER_RUN_TIMEOUT_MS`. |

Set `TB_ENV_DIR` in the shell to keep the per-instance files (`runner.<name>.env`) outside the repository root.

## What not to set where

- **Compose and Coolify:** set `SESSION_SECRET`, `POSTGRES_PASSWORD`, and optionally `POSTGRES_USER`, `POSTGRES_DB`, `PORT`, and the `GITHUB_*` variables. Do not set `DATABASE_URL`. Do not commit a `.env` file. Coolify steps: [Deployment](deployment.md).
- **Local server outside Compose:** set `DATABASE_URL` and `SESSION_SECRET`. `POSTGRES_*` are unused.
- **Tests:** `TEST_DATABASE_URL` is read by the test setup, not by `parseEnv`. It is not an app setting. See [Development](development.md).
- **Agent runner:** copy `runner.env.example` to `runner.env` on the machine that runs the runner. Do not put `RUNNER_*` in the server `.env` or in Coolify. A non-blank shell variable overrides the file. See [Agent runner](runner.md).

## See also

- [Getting started](getting-started.md)
- [Deployment](deployment.md)
- [GitHub integration](github-integration.md)
