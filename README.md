# Taskboard

Self-hosted issue tracker with a remote MCP server for AI agents.

Taskboard keeps projects, issues, and repositories on infrastructure you run. Issues get sequential keys such as `IS-12`. A GitHub App can link pull requests that mention those keys. Agents connect over HTTP with a personal API token and use the same issue services as the web app.

## Why Taskboard?

AI agents already write code; what they usually lack is a shared, visible queue. Taskboard is that queue:

- You file an issue once, with its repositories and acceptance criteria attached. Eligible backlog leaves are queued automatically.
- An agent runner takes that queued work, and its progress lands back on the same issue — status changes and comments attributed to the agent — instead of staying buried in a chat window.
- When the delivery evidence is complete, the server accepts the work. Incomplete evidence stays in `review` for you.

Humans and agents read and write the same records through the same services, and everything lives in your own PostgreSQL. There is no separate tracker the agent cannot see, and no SaaS seat to buy for a bot.

## Screenshots

The board — one column per status (`backlog` → `todo` → `in_progress` → `review` → `done`). The black `AGENT` badge marks an issue assigned to an agent. Queued backlog work stays in `backlog` until a runner acquires it.

![Taskboard kanban board with backlog, to do, in progress, review, and done columns](docs/screenshots/board.png)

The issues list, with project, status, and "assigned to agent" filters. Each row shows the issue key, status, and priority at a glance.

![Taskboard issues list filtered by project, with status and priority pills](docs/screenshots/issues.png)

An issue an agent is working on. Status stays frozen while the live order is running; the `AGENT` badge sits next to the issue key.

![Issue detail page showing the status changer with In progress marked as current](docs/screenshots/issue-detail.png)

The timeline is where the back-and-forth happens: a human comment, the recorded status change from acquisition, and the agent's first comment laying out its plan. Agent comments are attributed to the agent, human comments to you.

![Issue timeline with a user comment, a status-change entry, and an agent comment](docs/screenshots/issue-timeline.png)

## Following an agent's work

- Creating an eligible leaf issue queues it while it stays `backlog`. The issue page says an agent will take it, or why it has not started yet. There is no **Start work** click.
- After **Supersede**, or after **Cancel work** and moving the issue back to Backlog, the issue page offers **Queue for an agent** when the same rules as a new issue allow it. If it cannot be queued, the page says why.
- **`start_work`** / **`claim_next_issue`** acquire that queued work, move the issue to `in_progress`, and set the agent as assignee. The run row is the lease.
- **Comments** the agent posts over MCP appear in the issue timeline, attributed to the agent. If the agent needs your input, it asks from the live run; you answer in the same thread.
- **`submit_work`** records one evidence-backed delivery. Complete evidence auto-accepts. Incomplete evidence stays in `review` for you to accept or revise.
- Legacy **`claim_issue`**, **`heartbeat_issue`**, and **`complete_issue`** refuse every project.

Open Issues, Board, Work, and Inbox pages pick up changes made elsewhere — another tab, an agent over MCP, the GitHub webhook, or a background job — within about two seconds, without a reload. The browser holds a session-authenticated Server-Sent Events stream at `GET /api/v1/events` that only says something changed; the page then refetches through its existing endpoint. Hidden tabs close the stream and catch up when shown again.

## Features

- **Projects and sequential keys.** Each project has an immutable `keyPrefix` (2–5 uppercase letters). Task keys come from that project's counter. A review or QA step uses a derived key such as `TB-20-R1` or `TB-20-Q1` and does not advance the counter.
- **Issue attachments.** The owner can add files from the issue description (new issue, quick create, and edit) and from the comment box: paste, drop, or the attach button. Images are inserted as Markdown images and other files as links with name and size. The issue page lists every file, including ones no longer mentioned in the text, and can remove a file after confirmation. The owner API stores PNG, JPEG, GIF, WebP, PDF, Markdown, plain text, CSV, JSON, and log files on an issue (at most 20 files, 10 MiB each). Bytes live in PostgreSQL apart from metadata. Agents can list attachment metadata, read text through MCP, and download files. Details: [Architecture](docs/architecture.md#issue-attachments) and [MCP](docs/mcp.md#issue-attachments).
- **Issues.** A list and a detail page, plus a board on wide screens (at least 1024px) that links to the list on narrower ones. The list and the board refresh in place when an issue is created, edited, moved, or deleted elsewhere. Descriptions, comments, acceptance criteria, proposals, and deliveries are Markdown. Headings, lists, task lists, quotes, tables, and code blocks are shown with distinct spacing; issue keys such as `TB-20` and step keys such as `TB-20-R1` link to that issue (a step key opens the source); fenced code is highlighted and can be copied. Write those fields in the Markdown editor, which has Write and Preview tabs, a formatting toolbar, and keyboard shortcuts. The detail page includes a comment and activity timeline. A timeline with more than 15 entries shows the newest 10 until you reveal the earlier ones; each comment is addressable as `#comment-<id>`. After a delivery is accepted, its text, checks, and independent review collapse to one line each. Statuses are `backlog`, `todo`, `in_progress`, `blocked`, `review`, `done`, and `cancelled`. Issues can have single-level sub-issues (create or attach from the detail page, or with MCP `parent_key`): sub-issues are normal issues with their own keys, the parent shows progress with done and cancelled counts kept distinct (`x done · y cancelled / n`), and the parent is a planning container that moves to done when every sub-issue is done, or that you complete (or cancel, when every child was cancelled) by explicit acknowledgment when any child was cancelled. Deleting a parent deletes its sub-issues too.
- **Repositories.** Register repositories and link them to projects and to issues. A project can set default repositories: a new top-level issue created without explicit repositories inherits them (sending an empty list links none), while a sub-issue created without repositories inherits its parent's. The Projects and Repositories pages are lists; each record opens its own page (`/projects/<slug>`, `/repositories/<slug>`), and creating or editing happens in a dialog. Settings shows one section at a time. Quick create and ⌘K preview how many defaults will be linked.
- **Inbox.** A personal `/inbox` page (with a navigation unread badge) collecting what you did not cause yourself: agent comments, work starts, and completion reports, agent-created issues, and GitHub pull-request activity. The page opens on unread history, grouped into "Delivery updates" (merges, completion reports and anything on an issue in review) and "Other updates". Opening an issue marks its items read (as does mark-all-read), and any item can be snoozed until tomorrow or next week. Its **Actions needed** tab still lists unresolved operator actions separately from that unread history — marking items read never resolves an action; answering, accepting, revising or stopping the work on its issue does. The same unresolved actions also appear on **Work**.
- **Managed outcome metrics.** The Insights page separates managed outcomes from the legacy proxies: first-pass, rework, intervention and seven-day reopen rates with their counts, active time summed from attempt durations (expired runs as lease-bounded estimates), queue/answer/review waits paired by immutable work-event facts, and cost per accepted cycle per currency with pricing coverage. Per-agent credit follows the delivering attempt, not whoever currently holds the assignment; cycles from before work-event coverage are labelled partial history instead of silently counted. Definitions: [Managed outcome metrics](docs/architecture.md#managed-outcome-metrics).
- **Work home.** `/work` shows where agent work currently sits in bounded sections — needs attention (open questions, paused or unresponsive work, deliveries awaiting your acceptance or revision, dependency waits, oversized context), running, ready for an eligible agent, delivered and waiting on a verified merge, and recently accepted — one primary location per issue, naming the pending person, criterion, role or blocker. The Work navigation badge counts unresolved actions separately from the Inbox unread badge. Items open the issue page, where the question and delivery controls act. Primary navigation keeps Work, Inbox, Issues, and Board in view; Insights, Projects, Repositories, and Settings stay under **More**. The landing page stays `/issues` unless you choose Work.
- **GitHub pull requests.** A webhook links pull requests whose branch, title, or body mentions an issue key. A merge records `pr_merged` and a verified merge observation; it does not move issue status. Delivery acceptance is the managed evidence path; for merged work that cannot pass it, you can [mark the issue as shipped](docs/architecture.md#mark-as-shipped) without recording an acceptance. Each project's `onPrMerged` setting remains `none`, `review`, or `done` (default `review`). Taskboard auto-merges an approved pull request only once a check has passed on its head; see [Merge and CI repair](docs/github-integration.md#merge-and-ci-repair).
- **MCP.** A remote MCP endpoint at `POST /mcp` so agents can list, create, acquire, comment on, and submit issues. Thirty-two tools (including the read-only `get_capabilities` discovery tool and `read_attachment`) and a `work_on_issue` prompt are registered. Eight are the versioned managed-work operations (`start_work`, `claim_next_issue`, `get_work_context`, `heartbeat_run`, `report_progress`, `release_work`, `submit_work`, `create_followup`); `get_capabilities` advertises `managed_v2` when the full managed tool set is present, and upgraded managed runners refuse older servers. `submit_work` records exactly one evidence-backed delivery per run and moves the order to `submitted` (issue `review`); complete evidence then auto-accepts. `create_followup` lets a live run capture an observed, reproducible defect: a likely duplicate of an open or recently closed issue gets a comment there, otherwise a new backlog issue is linked `related_to` the source — repositories default to the approved scope and can never extend it, a new follow-up is auto-queued, and capturing a suggestion changes neither the source approval nor the source run. `get_issue_context` returns issue context plus a required `prompt` field — the one server-rendered handoff text, byte-identical to the `work_on_issue` prompt — so clients never re-render their own divergent copy. `claim_issue`, `heartbeat_issue`, and `complete_issue` refuse.
- **Managed execution.** Every project is `managed`. Eligible backlog leaves are queued automatically, regardless of assignee. Apart from urgent work, reviews, QA and repairs are [handed out before new work](docs/architecture.md#queue-order). Pause stops new queueing and admission; resume queues eligible backlog leaves that have never had a work order. An issue that already had an order is queued again from **Queue for an agent** on the issue page. The server fills the approved scope from the issue title, description, and acceptance criteria, and from the project's repositories. Each attempt runs fenced under a lease, and a run ends by submitting one evidence-backed delivery — never by claiming completion. Complete evidence auto-accepts. Incomplete evidence stays with you; acceptance with missing evidence (unverified required pull requests, failing checks) is refused and needs revision. The one owner-only exception is **Mark as shipped** for an issue with a merged pull request; it completes the issue without accepting a delivery. Choosing Cancelled in the status menu while agent work is open asks for confirmation and cancels that work too. Register each runner/interactive machine once under Settings → Managed agents, paired with its own token. An agent registration may declare one strict model profile (id, provider, exact model/version, reasoning where supported, allowed task kinds; owners can update that mapping later, and live orders keep the tuple snapshotted at approval), and approval may snapshot a model policy (`inherit` the controller's profile, `exact` one profile, or an owner-selected `allowed` list, plus optional wall-time/cost cycle limits; for `exact`/`inherit` approval stores the full identity tuple — provider, exact model, reasoning — in the snapshot; `allowed` entries store it when supplied or uniquely registered, and otherwise stay id-only until acquisition resolves the matched agent's tuple): work naming a profile is given only to an agent carrying exactly that tuple, verified field-by-field at spawn time — never downgraded or substituted — and every child/review order (any priority) must inherit or name an exact profile. A monetary ceiling is recorded only (no pricing engine; both operator pricing assertions required at approval, neither verified). Details: [MCP](docs/mcp.md) and [Agent runner](docs/runner.md).
- **Suggested rewrite (refinement).** The owner can approve a read-only `refine` order on a rough backlog draft: a profile-matched agent inspects the issue and submits one bounded proposal — sharpened objective, criteria, non-goals, unresolved decisions, a test plan, candidate duplicates, and up to eight child drafts with dependencies — which is stored pending and never acted on by itself. On the issue page you review it (with blockers named), edit it, then apply or reject it (a decided proposal collapses to one line): applying creates the child drafts under the updated draft in one step and auto-queues each eligible child, and the source becomes a planning container that moves to done when every child is done, or that you acknowledge when a child was cancelled. Rejecting restores the draft unchanged, and neither counts as accepted implementation. In a project with a factory profile this runs on its own: every new issue is refined first (model from the profile's `refineModelPolicy`), a clean proposal on an autonomous issue is applied automatically — it appends a scope block to the description and `(agent)` criteria after yours — and the issue then goes straight to implementation; you only see it when a product decision is needed or the issue is `human_gated`. Details: [Architecture](docs/architecture.md#data-model).
- **Independent reviews.** A managed scope can require (`requiresIndependentReview`, preapproved at approval) — or the owner can request at submission review — an independent review of the exact delivered revision: a review step of the source (keyed `TB-20-R1`, linked `related_to`, never a sub-issue, and hidden from the issue list) gets a read-only `review` order for a *different* registered agent on a fresh run, under the project's `reviewModelPolicy` (one exact profile you choose, so e.g. Claude can review Grok's work) or, when that is unset, the same exact profile as the implementer, inspecting bounded evidence (scope, criteria, exact repository/commit references, checks and artifacts — never the implementer's private session). Its verdict (`pass`, `changes_requested` with criterion/path findings, or `inconclusive`) is bound to a digest of the delivery, so a changed PR head or a replacement delivery invalidates it; review of a review is forbidden, and a review or QA step delivery is not independently reviewed. The verdict records a fact and meets only the independent-review gate: a merged PR or self-approval cannot complete a gated delivery, and a pass never bypasses verified-PR evidence, human review where required, or any other acceptance gate. `changes_requested` auto-revises the source order until the snapshotted factory cycle cap (default 5), then holds; `inconclusive` holds for a human. With no eligible independent reviewer registered, the issue shows a manual review requirement instead of lowering policy. Details: [Architecture](docs/architecture.md#factory-workspace-slice-1) and [Agent runner](docs/runner.md).
- **Factory workspace (slice 1).** Skill packs and registered execution profiles live under **Advanced factory settings** on the Projects page, and each project's factory workspace settings live under the same heading on that project's page (`/projects/<slug>`). Issues still store `startMode`; create omits the field unless a client sends it, and the owner UI does not ask for it. Eligible backlog leaves queue automatically. When a factory profile exists, those snapshots copy its independent-review flag and default model policy; its optional `reviewModelPolicy` picks the exact profile independent reviews run under. With a QA health URL and app URL set, an accepted implement order also queues a read-only post-deploy `qa` order on a QA step of the source (`TB-20-Q1`): the runner waits until the deployed app reports the merged commit (or a newer one that contains it) on its health URL. A low-risk change is a deploy check the runner finishes itself; a risky change, or a path list the server cannot read, is a full QA that a `qa`-role agent tests (the deployed app signed out, the rest on a local copy, never with production sign-in details) and reports observed, reproducible defects as follow-ups that open a new linked issue or merge into an existing match. The owner can request a full QA of the latest merged delivery from the issue page (see [Deployment](docs/deployment.md#post-deploy-qa-and-the-health-url)). With `autoMerge` on (default), Taskboard squash-merges a pull request once an independent review passed and checks are green, and turns failing CI or a merge conflict into a repair revision ([GitHub integration](docs/github-integration.md#merge-and-ci-repair)). Settings → Managed agents edits factory role and the registered model profile; live orders keep the snapshot they were approved with. A reviewer needs its own token, agent, and runner process. The managed runner keeps durable clones under `projects/<slug>/repos/…`, lays runs under `projects/<slug>/runs/…`, and materializes the pinned skills from `RUNNER_SKILL_PACK_GIT_URL`. Details: [Architecture](docs/architecture.md#factory-workspace-slice-1) and [Agent runner](docs/runner.md#project-workspaces-and-skill-packs).
- **Dependencies.** Issues can link as `blocks` (the predecessor must be `done` before the dependent can be acquired — a cancelled predecessor does not unblock it), `related_to` (informational only), or `duplicate_of` (the duplicate is never automatically selected until the link is resolved), from the Dependencies section of the issue page. Dependencies are scheduling only: they are separate from sub-issues (hierarchy — a parent is a planning container and can never be a dependency endpoint) and from agent questions (an unmet predecessor leaves the issue `backlog` and names the blocker; it is not a question waiting for your answer). Reopening a done predecessor holds its live/submitted dependents for a fresh approval.
- **Versioned bounded context.** Managed runs start from a server-built prompt capped at 24 KiB: the approved scope, project guidance pinned at approval (owner-appended revisions on the project's page), current decisions (answered questions plus reviewed decisions recorded on the issue page, corrections superseding by id), the previous attempt's handoff, known-good commits from earlier deliveries, dependencies/PRs/family, and only the newest discussion — older history is omitted with counts, never silently truncated instructions. `get_work_context` answers `{ unchanged: true }` for an unchanged `contextVersion`, so a fresh session resumes from the last decision and handoff without re-reading the timeline.
- **Agent runner.** An optional standalone program (`runner/`) on your own machine that polls for queued backlog work, acquires it, and supervises each attempt in a durable per-issue workspace (`projects/<slug>/issues/<KEY>/`, worktrees on the issue's stable branch), so a repair or crash retry resumes in place and pushes to the same branch and PR; review and QA checkouts live inside it, and the tree is removed once QA has reported. It materializes a pinned skill pack when the work carries a skill index. Two runners (a Claude one for refine and review, a Grok one for implement, research and QA) can run side by side on one server; see [Running on a server (Ubuntu)](docs/runner.md#running-on-a-server-ubuntu). `RUNNER_MODE` defaults to `managed`; `legacy` refuses to start. Taskboard stays the control plane; the runner is the execution plane.
- **Self-hosted.** One Node process serves the API, the MCP endpoint, and the built SPA. PostgreSQL is the database. Docker Compose runs the app and Postgres together.
- **Installable web app.** The built UI is a progressive web app: a web app manifest, home-screen icons, and a service worker that caches the app shell. Browsers can install it from the HTTPS origin (or from `localhost`). Issue data still comes from the live API; the worker does not cache `/api`, `/mcp`, `/webhooks`, or `/healthz`. Details: [Getting started](docs/getting-started.md#install-as-an-app).
- **Push notifications.** A phone or desktop browser can be notified when an issue needs you, or when a runner stops checking in while work is waiting. Turn it on per device under Settings → Notifications; no configuration is needed. Details: [Getting started](docs/getting-started.md#notifications).

## Quick start

Docker Compose is the shortest path. It starts the app and Postgres, waits until Postgres is healthy, and applies migrations on boot.

```bash
cp .env.example .env
# Set SESSION_SECRET and a URL-safe POSTGRES_PASSWORD (see docs/configuration.md).
docker compose up --build
curl localhost:8787/healthz
```

`GET /healthz` returns `200` and `{"status":"ok","commit":null}` (`commit` is `SOURCE_COMMIT` when set). Open `http://localhost:8787/`. With no account yet, the app sends you to `/setup` to create the first account.

`POSTGRES_PASSWORD` must be URL-safe (`A-Za-z0-9` and `- . _ ~`). Characters such as `# ? % @ : /` break the `DATABASE_URL` Compose builds. Do not set `DATABASE_URL` yourself when using Compose.

Local development without Compose, the production image, and Coolify are in [Getting started](docs/getting-started.md) and [Deployment](docs/deployment.md).

## MCP

Create a token under **Settings → MCP tokens** (the plaintext `tb_…` value is shown once) and point your client at `https://<host>/mcp` with `Authorization: Bearer tb_…`. Never commit a client config that contains the token.

Client examples, the tool list, and the `work_on_issue` prompt: [MCP](docs/mcp.md).

## Agent runner

Taskboard's MCP transport is stateless — the server cannot push-wake an agent when an issue becomes ready (managed runners may optionally long-poll the bounded `wait_for_work` hint when the server enables it; see [Agent runner](docs/runner.md)). The runner (`runner/`, a standalone program outside `src/server`) fills that gap on your own machine: it polls queued backlog work with `claim_next_issue`, acquires one item, and spawns your agent CLI (Claude Code, Cursor, …) in an isolated worktree with the managed work prompt.

**Control plane / execution plane:** Taskboard is the control plane and the only source of truth — it owns orders, leases, status, and comments, and it never executes agent code. The runner is the execution plane and owns only process lifecycle: poll → acquire → spawn → wait → submit or release. It talks to Taskboard solely through the token-authenticated MCP endpoint, and imports nothing from `src/server/`.

### Setup

1. Create a **dedicated API token for this runner/machine** under Settings → MCP tokens (plaintext shown once; never reuse your interactive token — revocation stays scoped to the runner). Register that token under Settings → Managed agents and put the profile id in `RUNNER_AGENT_ID`.
2. Set `RUNNER_MANAGED_WORKSPACE_ROOT` and `RUNNER_REPOSITORIES` so each linked repository maps to its expected remote and, optionally, a checkout on this machine (without one the runner clones the remote). The spawned child writes an outcome file; the runner keeps its token out of child environments.
3. Copy `runner.env.example` to `runner.env`, set `RUNNER_API_TOKEN`, `RUNNER_AGENT_ID`, and `RUNNER_AGENT_COMMAND` (table below), and run. `RUNNER_MODE` defaults to `managed`. The runner reads that file from the working directory (or the file named by `--env-file <path>`, so two runners can share one checkout); it does not read `.env`. A non-blank shell variable overrides the file.

```bash
npm run runner            # poll forever
npm run runner -- --once  # one real poll cycle, then exit (not a dry run)
```

`RUNNER_AGENT_COMMAND` is an argv template executed without a shell. `{prompt}` (the managed work prompt, spawned verbatim — the runner does no local rendering), `{issue_key}`, and `{folder}` are substituted per token; the prompt also arrives on stdin. For shell features, point the template at a wrapper script. Examples, the outcome state machine, and troubleshooting: [Agent runner](docs/runner.md).

On each cycle the runner first verifies the server's capabilities (`tools/list` discovery, then `get_capabilities`: protocol version 1 with the `managed_v2` feature and the managed tools) and refuses to claim anything from a server that fails the check — **deploy/upgrade the Taskboard server before upgraded runners**. It then acquires queued backlog work (including leftover `todo` + `agent` orders) while slots remain. Resuming a blocked issue works only through a structured question bound to the live run: answering it returns the order to the queue, and the next acquisition spawns a fresh session with the answer in the managed prompt. Ordinary comments never resume a blocked issue. A valid child outcome is submitted with `submit_work`; a crash or timeout releases the run with backoff, and the next attempt resumes in the same issue workspace, stopping at the retry cap instead of looping a poison issue forever ([details](docs/runner.md#crash-retries-cap-and-backoff)).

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
| `RUNNER_MAX_RUNS_PER_WINDOW` | No | — (no cap) | At most this many run starts per `RUNNER_USAGE_WINDOW_MS`; the runner stops claiming while the window is full and never switches model. Requires `RUNNER_MANAGED_WORKSPACE_ROOT`. See [Agent runner](docs/runner.md#usage-cap). |
| `RUNNER_USAGE_WINDOW_MS` | No | `18000000` (5 h) | Sliding window for the usage cap. Minimum `60000`. |
| `RUNNER_MODE` | No | `managed` | Runs the managed supervisor for queued backlog work. `legacy` refuses to start. `--once` is a real execution cycle, never a dry run. |
| `RUNNER_AGENT_ID` | Yes | — | Managed agent profile id (Settings → Managed agents) sent on managed claims. |
| `RUNNER_MODEL_PROFILE_ID` | With `RUNNER_MODEL_PROVIDER` + `RUNNER_MODEL` | — | This machine's verified local model profile id (all-or-nothing with provider + exact model; see [Agent runner](docs/runner.md#strict-model-profiles-7a)). |
| `RUNNER_MODEL_PROVIDER` | With `RUNNER_MODEL_PROFILE_ID` + `RUNNER_MODEL` | — | Provider name of the local profile. |
| `RUNNER_MODEL` | With `RUNNER_MODEL_PROFILE_ID` + `RUNNER_MODEL_PROVIDER` | — | Exact model/version the agent command runs (never an alias). |
| `RUNNER_MODEL_REASONING_EFFORT` | No | — | Reasoning setting of the local profile, where the provider supports one. |
| `RUNNER_SKILL_PACK_GIT_URL` | When claimed work carries a `skillIndex` | — | Git URL of the skill pack this machine clones for factory runs. Set it to the same URL registered for that pack. Unused for managed work with no skill index; spawn is refused if a skill index is present and this is unset, or if the index pin SHA is missing. See [Agent runner](docs/runner.md#project-workspaces-and-skill-packs). |

### Safety limits

- **Isolation:** run directly, the runner and every agent it spawns have your ordinary user permissions: the same files, network, and credentials as your shell. The optional [Docker sandbox](docs/runner.md#docker-sandbox) limits files and privileges, not network access or the credentials you give it. Either way, only queue work you would hand to an agent session yourself.
- Per-run timeout, bounded concurrency, and a retry cap with backoff bound each run and stop poison issues from looping ([managed supervisor](docs/runner.md#managed-supervisor-and-child-outcome-protocol)).
- The runner token is removed from agent child environments, prompts are passed as argv/stdin data (never through a shell), and logs never print the token.
- Retry backoff lives on the work order. After a runner restart, an expired lease is recovered by the server; the owner can also retry held work from the issue page.

## GitHub integration

Optional. A GitHub App sends `pull_request`, `check_suite`, and `status` events to `https://<domain>/webhooks/github`. Taskboard links pull requests that mention an issue key and records a verified merge observation. A merge does not move issue status; complete delivery evidence is what accepts the work. Leave `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, and `GITHUB_WEBHOOK_SECRET` empty to run without GitHub; empty values count as unset and the server still boots.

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
| [Agent runner](docs/runner.md) | Managed supervisor: command templates, outcomes, structured-question resume, safety limits |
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
