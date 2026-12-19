# Taskboard

Self-hosted issue tracker with a remote MCP server for AI agents.

Taskboard keeps projects, issues, and repositories on infrastructure you run. Issues get sequential keys such as `IS-12`. A GitHub App can link pull requests that mention those keys. Agents connect over HTTP with a personal API token and use the same issue services as the web app.

## Why Taskboard?

AI agents already write code; what they usually lack is a shared, visible queue. Taskboard is that queue:

- You file an issue once, with its repositories and acceptance criteria attached.
- An agent connects over MCP, claims the issue, and works in your repositories. Its progress lands back on the same issue — status changes and comments attributed to the agent — instead of staying buried in a chat window.
- When the agent's pull request merges, the GitHub webhook applies your project's `onPrMerged` rule and moves the issue for you.

Humans and agents read and write the same records through the same services, and everything lives in your own PostgreSQL. There is no separate tracker the agent cannot see, and no SaaS seat to buy for a bot.

## Screenshots

The board — one column per status (`backlog` → `todo` → `in_progress` → `review` → `done`). The black `AGENT` badge marks an issue an agent has claimed. Drag a card to another column to change its status.

![Taskboard kanban board with backlog, to do, in progress, review, and done columns](docs/screenshots/board.png)

The issues list, with project, status, and "assigned to agent" filters. Each row shows the issue key, status, and priority at a glance.

![Taskboard issues list filtered by project, with status and priority pills](docs/screenshots/issues.png)

An issue an agent is working on. The status changer lists every status with the current one highlighted (`In progress · Current`); the `AGENT` badge sits next to the issue key.

![Issue detail page showing the status changer with In progress marked as current](docs/screenshots/issue-detail.png)

The timeline is where the back-and-forth happens: a human comment, the recorded status change from the claim, and the agent's first comment laying out its plan. Agent comments are attributed to the agent, human comments to you.

![Issue timeline with a user comment, a status-change entry, and an agent comment](docs/screenshots/issue-timeline.png)

## Following an agent's work

- **`claim_issue`** moves an issue to `in_progress` and sets the agent as assignee — that is what puts the `AGENT` badge on the board and the list. The claim stamps a lease (`claimedAt`/`heartbeatAt`) that only `claim_issue` creates: leaving `in_progress` or losing the agent assignment clears it, dragging a card to **In progress** yourself stamps nothing (and such a card can't be heartbeat-reclaimed until reset to `todo` and claimed), and the detail page's "Stale claim" badge appears only for a stamped, agent-assigned claim gone quiet for 15 minutes.
- **Comments** the agent posts over MCP appear in the issue timeline, attributed to the agent. If the agent needs your input, it asks there; you answer in the same thread.
- **`complete_issue`** posts the agent's summary as a comment and links its pull requests. It deliberately does not move the status: the merge webhook owns that step and applies the project's `onPrMerged` target (`review` or `done`).
- You can move any issue yourself at any time — drag the card on the board, or use the status changer on the detail page.

One honest limitation: there is no realtime push (websocket/SSE) yet. Agent updates are written to the shared database immediately, but an open browser picks them up on the next navigation or refresh rather than the moment they happen.

## Features

- **Projects and sequential keys.** Each project has an immutable `keyPrefix` (2–5 uppercase letters). Issue keys come from that project's counter.
- **Issues.** A list and a detail page, plus a board on wide screens (at least 1024px) that links to the list on narrower ones. Descriptions and comments are Markdown. The detail page includes a comment and activity timeline. Statuses are `backlog`, `todo`, `in_progress`, `blocked`, `review`, `done`, and `cancelled`. Issues can have single-level sub-issues (create or attach from the detail page, or with MCP `parent_key`): sub-issues are normal issues with their own keys, the parent shows progress with done and cancelled counts kept distinct (`x done · y cancelled / n`), and in legacy projects the parent moves to `done` automatically once every sub-issue is terminal; in managed projects the parent is a planning container that you complete (or cancel, when every child was cancelled) by explicit acknowledgment instead. Deleting a parent deletes its sub-issues too.
- **Repositories.** Register repositories and link them to projects and to issues. A project can set default repositories: a new top-level issue created without explicit repositories inherits them (sending an empty list links none), while a sub-issue created without repositories inherits its parent's. Quick create and ⌘K preview how many defaults will be linked.
- **Inbox.** A personal `/inbox` page (with a navigation unread badge) collecting what you did not cause yourself: agent comments, claims, and completion reports, agent-created issues, and GitHub pull-request activity. Items group into "Needs review" and "Other updates", opening an issue marks its items read (as does mark-all-read), and any item can be snoozed until tomorrow or next week. Its **Actions needed** tab lists unresolved operator actions separately from that unread history — marking items read never resolves an action; answering, accepting, revising or stopping the work on its issue does.
- **Managed outcome metrics.** The Insights page separates managed outcomes from the legacy proxies: first-pass, rework, intervention and seven-day reopen rates with their counts, active time summed from attempt durations (expired runs as lease-bounded estimates), queue/answer/review waits paired by immutable work-event facts, and cost per accepted cycle per currency with pricing coverage. Per-agent credit follows the delivering attempt, not whoever currently holds the assignment; cycles from before work-event coverage are labelled partial history instead of silently counted. Definitions: [Managed outcome metrics](docs/architecture.md#managed-outcome-metrics).
- **Work home.** `/work` shows where managed work currently sits in bounded sections — needs attention (open questions, held or expired work, deliveries awaiting your acceptance or revision, dependency waits, context-budget holds), running, ready for an eligible agent, delivered and waiting on a verified merge, and recently accepted — one primary location per issue, naming the pending person, criterion, role or blocker. The Work navigation badge counts unresolved actions separately from the Inbox unread badge. Items open the authoritative issue page, where the existing question and delivery controls act; the landing page stays `/issues` unless you choose Work.
- **GitHub pull requests.** A webhook links pull requests whose branch, title, or body mentions an issue key. Each project's `onPrMerged` rule is `none`, `review`, or `done` (default `review`).
- **MCP.** A remote MCP endpoint at `POST /mcp` so agents can list, create, claim, comment on, and complete issues. Thirty tools (including the read-only `get_capabilities` discovery tool) and a `work_on_issue` prompt are registered. Eight are the versioned managed-work operations (`start_work`, `claim_next_issue`, `get_work_context`, `heartbeat_run`, `report_progress`, `release_work`, `submit_work`, `create_followup`); `get_capabilities` advertises `managed_v2` when the full managed tool set is present, and upgraded managed runners refuse older servers. `submit_work` records exactly one evidence-backed delivery per run and moves the order to `submitted` (issue `review`); it is not acceptance. `create_followup` lets a live run capture an unrelated defect it spotted as a new unassigned backlog issue in the same project, linked `related_to` the source — repositories default to the approved scope and can never extend it, and capturing a suggestion changes neither the source approval nor the queue. `get_issue_context` returns issue context plus a required `prompt` field — the one server-rendered handoff text, byte-identical to the `work_on_issue` prompt — so clients never re-render their own divergent copy.
- **Opt-in managed execution.** A project stays `legacy` until its owner explicitly switches it to `managed` (Projects page; refused while legacy work is in flight, and managed projects never return to legacy automatically — pause instead). In managed mode an agent may work only on a scope you approved (criteria, repositories, required deliverables), each attempt runs fenced under a lease, and a run ends by submitting one evidence-backed delivery — never by claiming completion. You accept or revise that delivery on the issue page; acceptance with missing evidence (unverified required pull requests, failing checks) is refused and needs revision. Register each runner/interactive machine once under Settings → Managed agents, paired with its own token. An agent registration may declare one strict model profile (id, provider, exact model/version, reasoning where supported, allowed task kinds; owners can update that mapping later, and live orders keep the tuple snapshotted at approval), and approval may snapshot a model policy (`inherit` the controller's profile, `exact` one profile, or an owner-selected `allowed` list, plus optional wall-time/cost cycle limits; for `exact`/`inherit` approval stores the full identity tuple — provider, exact model, reasoning — in the snapshot; `allowed` entries store it when supplied or uniquely registered, and otherwise stay id-only until acquisition resolves the matched agent's tuple): work naming a profile is given only to an agent carrying exactly that tuple, verified field-by-field at spawn time — never downgraded or substituted — and every child/review order (any priority) must inherit or name an exact profile. A monetary ceiling is recorded only (no pricing engine; both operator pricing assertions required at approval, neither verified). Details: [MCP](docs/mcp.md) and [Agent runner](docs/runner.md).
- **Refinement proposals.** On a managed project, the owner can approve a read-only `refine` order on a rough backlog draft: a profile-matched agent inspects the issue and submits one bounded proposal — sharpened objective, criteria, non-goals, unresolved decisions, a test plan, candidate duplicates, and up to eight child drafts with dependencies — which is stored pending and never acted on by itself. On the issue page you preview it against the original (with blockers named), edit it, then apply or reject it: applying creates the child drafts as non-runnable backlog issues under the updated draft in one step (each child still needs its own approval, and the source becomes a planning container you complete by acknowledging its children), rejecting restores the draft unchanged, and neither counts as accepted implementation. Details: [Architecture](docs/architecture.md#data-model).
- **Independent reviews.** A managed scope can require (`requiresIndependentReview`, preapproved at approval) — or the owner can request at submission review — an independent review of the exact delivered revision: a distinct review issue (linked `related_to`, never a sub-issue) gets a read-only `review` order for a *different* registered agent on a fresh run, under the same exact profile, inspecting bounded evidence (scope, criteria, exact repository/commit references, checks and artifacts — never the implementer's private session). Its verdict (`pass`, `changes_requested` with criterion/path findings, or `inconclusive`) is bound to a digest of the delivery, so a changed PR head or a replacement delivery invalidates it; review of a review is forbidden. The verdict records a fact and meets only the independent-review gate: a merged PR or self-approval cannot complete a gated delivery, and a pass never bypasses verified-PR evidence, human review where required, or any other acceptance gate. `changes_requested` auto-revises the source order until the snapshotted factory cycle cap (default 5), then holds; `inconclusive` holds for a human. With no eligible independent reviewer registered, the issue shows a manual review requirement instead of lowering policy. Details: [Architecture](docs/architecture.md#factory-workspace-slice-1) and [Agent runner](docs/runner.md).
- **Factory workspace (slice 1).** On the Projects page the owner registers skill packs (git URL + 40-character lowercase hex pin SHA). Each managed or paused project can store a factory profile (pack, per-role skill ids, cycle cap default 5, default start mode). Issues carry `startMode` (`autonomous` or `human_gated`) written at create; an omitted value uses the project's factory-profile default start mode. Autonomous issues still need owner approval. This slice has no autonomous approval starter, no `qa` orders, and no auto-merge. Settings → Managed agents edits factory role and the registered model profile; live orders keep the snapshot they were approved with. The managed runner keeps durable clones under `projects/<slug>/repos/…`, lays runs under `projects/<slug>/runs/…`, and materializes the pinned skills from `RUNNER_SKILL_PACK_GIT_URL`. Details: [Architecture](docs/architecture.md#factory-workspace-slice-1) and [Agent runner](docs/runner.md#project-workspaces-and-skill-packs).
- **Dependencies.** Issues can link as `blocks` (the predecessor must be `done` before the dependent can be acquired — a cancelled predecessor does not unblock it), `related_to` (informational only), or `duplicate_of` (the duplicate is never automatically selected until the link is resolved), from the Dependencies section of the issue page. Dependencies are scheduling only: they are separate from sub-issues (hierarchy — a parent is a planning container and can never be a dependency endpoint) and from agent questions (an unmet predecessor leaves the issue `todo` and names the blocker; it is not a question waiting for your answer). Reopening a done predecessor holds its live/submitted dependents for a fresh approval. Legacy claims ignore links.
- **Versioned bounded context.** Managed runs start from a server-built prompt capped at 24 KiB: the approved scope, project guidance pinned at approval (owner-appended revisions on the Projects page), current decisions (answered questions plus reviewed decisions recorded on the issue page, corrections superseding by id), the previous attempt's handoff, known-good commits from earlier deliveries, dependencies/PRs/family, and only the newest discussion — older history is omitted with counts, never silently truncated instructions. `get_work_context` answers `{ unchanged: true }` for an unchanged `contextVersion`, so a fresh session resumes from the last decision and handoff without re-reading the timeline.
- **Agent runner.** An optional standalone program (`runner/`) on your own machine that polls for `todo` issues assigned to an agent, claims them, and spawns a headless agent CLI session per issue. With `RUNNER_MODE=managed` it instead supervises owner-approved managed work in isolated per-run worktrees (under `projects/<slug>/runs/…` when the work carries a project slug) and materializes a pinned skill pack when the work carries a skill index. Taskboard stays the control plane; the runner is the execution plane.
- **Self-hosted.** One Node process serves the API, the MCP endpoint, and the built SPA. PostgreSQL is the database. Docker Compose runs the app and Postgres together.

## Quick start

Docker Compose is the shortest path. It starts the app and Postgres, waits until Postgres is healthy, and applies migrations on boot.

```bash
cp .env.example .env
# Set SESSION_SECRET and a URL-safe POSTGRES_PASSWORD (see docs/configuration.md).
docker compose up --build
curl localhost:8787/healthz
```

`GET /healthz` returns `200` and `{"status":"ok"}`. Open `http://localhost:8787/`. With no account yet, the app sends you to `/setup` to create the first account.

`POSTGRES_PASSWORD` must be URL-safe (`A-Za-z0-9` and `- . _ ~`). Characters such as `# ? % @ : /` break the `DATABASE_URL` Compose builds. Do not set `DATABASE_URL` yourself when using Compose.

Local development without Compose, the production image, and Coolify are in [Getting started](docs/getting-started.md) and [Deployment](docs/deployment.md).

## MCP

Create a token under **Settings → MCP tokens** (the plaintext `tb_…` value is shown once) and point your client at `https://<host>/mcp` with `Authorization: Bearer tb_…`. Never commit a client config that contains the token.

Client examples, the tool list, and the `work_on_issue` prompt: [MCP](docs/mcp.md).

## Agent runner

Taskboard's MCP transport is stateless — the server cannot push-wake an agent when an issue becomes ready (managed runners may optionally long-poll the bounded `wait_for_work` hint when the server enables it; see [Agent runner](docs/runner.md)). The runner (`runner/`, a standalone program outside `src/server`) fills that gap on your own machine: it polls for issues that are `todo` and assigned to an agent, claims one, and spawns your agent CLI (Claude Code, Cursor, …) in the repository folder with the issue context as the prompt.

**Control plane / execution plane:** Taskboard is the control plane and the only source of truth — it owns claims, status, and comments, and it never executes agent code. The runner is the execution plane and owns only process lifecycle: poll → claim → spawn → wait → record the outcome. It talks to Taskboard solely through the token-authenticated MCP endpoint, and imports nothing from `src/server/`.

### Setup

1. Create a **dedicated API token for this runner/machine** under Settings → MCP tokens (plaintext shown once; never reuse your interactive token — revocation stays scoped to the runner).
2. Point each repository's `folder_hint` at a checkout on this machine (or set `RUNNER_WORKSPACE_ROOT` for the fallback described below), and configure your agent CLI's own MCP client as in [MCP](docs/mcp.md) — the spawned agent authenticates with its own config; the runner keeps its token out of child environments.
3. Copy `runner.env.example` to `runner.env`, set `RUNNER_API_TOKEN` and `RUNNER_AGENT_COMMAND` (table below), and run. The runner reads that file from the working directory; it does not read `.env`. A non-blank shell variable overrides the file.

```bash
npm run runner            # poll forever
npm run runner -- --once  # one real poll cycle, then exit (not a dry run)
```

`RUNNER_AGENT_COMMAND` is an argv template executed without a shell. `{prompt}` (the server-rendered `get_issue_context` prompt, spawned verbatim — the runner does no local rendering), `{issue_key}`, and `{folder}` are substituted per token; the prompt also arrives on stdin. For shell features, point the template at a wrapper script. Examples, the outcome state machine, and troubleshooting: [Agent runner](docs/runner.md).

On each cycle the runner first verifies the server's capabilities (`tools/list` discovery, then `get_capabilities`: protocol version 1 with the `server_prompt` and `structured_questions` features) and refuses to claim anything from a server that fails the check — **deploy/upgrade the Taskboard server before upgraded runners**. It then polls only `todo`+agent issues (sorted by priority, then ascending id) and claims them atomically while slots remain — a lost claim race is logged as a skip and never spawns. Resuming a blocked issue works only through a structured question: the agent's `ask_question` blocks the issue, answering it returns the issue to `todo`, and the next claim spawns a fresh session with the answer in the server-rendered `prompt`. Ordinary comments never resume a blocked issue, and a free-form blocked issue needs an explicit move to `todo`. A clean exit ends the run (the agent reports completion itself via `complete_issue`); a crash or timeout posts a failure comment and conditionally releases the issue back to `todo` with exponential backoff (only while the claim is unchanged; otherwise it is left `in_progress` for owner review), stopping at the retry cap instead of looping a poison issue forever ([details](docs/runner.md#outcomes)).

### Environment variables

| Variable | Required | Default | Notes |
|---|---|---|---|
| `RUNNER_BASE_URL` | No | `http://localhost:8787` | Taskboard origin; the client appends `/mcp`. http(s) only, no embedded credentials. |
| `RUNNER_API_TOKEN` | Yes | — | Dedicated per-runner `tb_…` token. Never logged; stripped from spawned agents' environments. |
| `RUNNER_AGENT_COMMAND` | Yes | — | Agent command template, e.g. `claude -p "{prompt}"` or a wrapper script with `{prompt}`. |
| `RUNNER_POLL_INTERVAL_MS` | No | `30000` | Minimum `1000`. |
| `RUNNER_MAX_CONCURRENT` | No | `1` | Parallel agent sessions per runner (1–16). |
| `RUNNER_RUN_TIMEOUT_MS` | No | `1800000` (30 min) | Per-run timeout; SIGTERM, then SIGKILL after `RUNNER_KILL_GRACE_MS`. |
| `RUNNER_KILL_GRACE_MS` | No | `5000` | Grace between SIGTERM and SIGKILL on timeout. |
| `RUNNER_WORKSPACE_ROOT` | No | runner's working directory | Base for relative `folder_hint`s and the `<workspace>/<repo>` fallback when a repository has no hint. |
| `RUNNER_MAX_RETRIES` | No | `3` | Consecutive crash/timeout attempts before the runner stops retrying an issue. |
| `RUNNER_RETRY_BACKOFF_MS` | No | `60000` | First retry delay; doubles per failure. |
| `RUNNER_RETRY_MAX_BACKOFF_MS` | No | `900000` (15 min) | Backoff cap. |
| `RUNNER_MODE` | No | `legacy` | `legacy` polls legacy projects only (managed-family issues are skipped via the explicit project mode in list responses); `managed` runs the managed supervisor for owner-approved work. `--once` is a real execution cycle in both modes, never a dry run. |
| `RUNNER_AGENT_ID` | Yes when `RUNNER_MODE=managed` | — | Managed agent profile id (Settings → Managed agents) sent on managed claims. |
| `RUNNER_MODEL_PROFILE_ID` | With `RUNNER_MODEL_PROVIDER` + `RUNNER_MODEL` | — | This machine's verified local model profile id (all-or-nothing with provider + exact model; see [Agent runner](docs/runner.md#strict-model-profiles-7a)). |
| `RUNNER_MODEL_PROVIDER` | With `RUNNER_MODEL_PROFILE_ID` + `RUNNER_MODEL` | — | Provider name of the local profile. |
| `RUNNER_MODEL` | With `RUNNER_MODEL_PROFILE_ID` + `RUNNER_MODEL_PROVIDER` | — | Exact model/version the agent command runs (never an alias). |
| `RUNNER_MODEL_REASONING_EFFORT` | No | — | Reasoning setting of the local profile, where the provider supports one. |
| `RUNNER_SKILL_PACK_GIT_URL` | When claimed work carries a `skillIndex` | — | Git URL of the skill pack this machine clones for factory runs. Set it to the same URL registered for that pack. Unused for managed work with no skill index; spawn is refused if a skill index is present and this is unset, or if the index pin SHA is missing. See [Agent runner](docs/runner.md#project-workspaces-and-skill-packs). |

### Safety limits

- **No sandboxing (v1):** the runner and every agent it spawns run with your ordinary user permissions — same files, network, and credentials as your shell. Only queue `todo`+agent work you would hand to an agent session yourself.
- Per-run timeout, bounded concurrency, and a retry cap with backoff bound each run and stop poison issues from looping ([outcomes](docs/runner.md#outcomes)).
- The runner token is removed from agent child environments, prompts are passed as argv/stdin data (never through a shell), and logs never print the token.
- Retry state is local and in memory only: restarting the runner resets failure counters, and a crash-retry release needs the claim stamp captured by the runner process that claimed the issue — after a restart, move a stranded `in_progress` issue to `todo` manually to retry it.

## GitHub integration

Optional. A GitHub App sends `pull_request` events to `https://<domain>/webhooks/github`. Taskboard links pull requests that mention an issue key and applies that project's `onPrMerged` rule. Leave `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, and `GITHUB_WEBHOOK_SECRET` empty to run without GitHub; empty values count as unset and the server still boots.

Setup and linking rules: [GitHub integration](docs/github-integration.md).

## Configuration

The server requires `DATABASE_URL` and `SESSION_SECRET`. `PORT` defaults to `8787`. The three `GITHUB_*` variables are optional. Compose reads `POSTGRES_USER`, `POSTGRES_PASSWORD`, and `POSTGRES_DB` and builds `DATABASE_URL` for the app container — do not set `DATABASE_URL` in Compose or Coolify.

Full table: [Configuration](docs/configuration.md).

## Documentation

| Page | What it covers |
|---|---|
| [Getting started](docs/getting-started.md) | Prerequisites, Compose, local dev, first run, health check |
| [Configuration](docs/configuration.md) | Environment variables |
| [Deployment](docs/deployment.md) | Docker Compose and Coolify |
| [MCP](docs/mcp.md) | Tokens, client config, tools, `work_on_issue` |
| [Agent runner](docs/runner.md) | Polling runner: command templates, outcomes, structured-question resume, safety limits |
| [GitHub integration](docs/github-integration.md) | GitHub App, pull-request linking, `onPrMerged` |
| [Architecture](docs/architecture.md) | Stack, layout, data model, security model |
| [Development](docs/development.md) | Contributor commands, tests, migrations |
| [Contributing](CONTRIBUTING.md) | Branches, pull requests, docs gate |
| [Security](SECURITY.md) | How to report a vulnerability |
| [AGENTS.md](AGENTS.md) | Instructions for coding agents working in this repo |

## Architecture

Node.js 22 or newer, strict TypeScript (ESM), Hono, React 19 and Vite, PostgreSQL via Drizzle ORM and `pg`, Zod contracts in `src/shared/contracts.ts`, and Octokit for the optional GitHub App. The optional agent runner in `runner/` is a separate Node program with its own tsconfig; it executes agents on your machine and is never started by the server.

How the process is layered, what the tables are, and which security checks fail closed: [Architecture](docs/architecture.md).

## Development

Requires Node.js 22 or newer.

| Task | Command |
|---|---|
| API (port 8787) | `npm run dev:server` |
| Web (Vite) | `npm run dev:web` |
| Typecheck | `npm run typecheck` |
| Tests | `npm test` |
| Full stack | `docker compose up --build` |

Integration tests skip silently unless `TEST_DATABASE_URL` is set. Commands, the test database, and migrations: [Development](docs/development.md). Agent and contributor rules: [AGENTS.md](AGENTS.md) and [Contributing](CONTRIBUTING.md).

## Security

Passwords are hashed with argon2id. Session tokens and API tokens are stored as hashes; an API token's plaintext is returned once at creation. The GitHub webhook checks an HMAC over the raw body and rejects missing or bad signatures with `401` before parsing JSON.

Report vulnerabilities privately. Do not open a public issue for them. See [Security](SECURITY.md).

## License

[MIT](LICENSE). Copyright (c) 2026 isatanis.
