# Agent runner

The runner is a standalone program (`runner/` in this repository) that runs on your own machine, polls Taskboard for agent-ready issues, and spawns a headless agent CLI session for each one. Taskboard itself never executes agent code.

Short version: the [README](../README.md#agent-runner) lists the environment variables and the safety limits. This page is the operational deep dive — command templates, the outcome state machine, and troubleshooting.

## Control plane vs execution plane

| Plane | What runs there | Responsibilities |
|---|---|---|
| Control (Taskboard server) | The Hono app in `src/server/` | Owns issues, claims, comments, and status. Exposes them over HTTP/MCP. Never spawns processes for agents. |
| Execution (your machine) | The runner in `runner/` plus your agent CLI (Claude Code, Cursor, …) | Owns process lifecycle only: poll, claim, spawn, wait, kill on timeout, record the outcome back on the issue. |

The boundary is enforced structurally: `runner/` imports nothing from `src/server/`. It talks to the server only through the token-authenticated MCP endpoint (`POST /mcp`), the same surface any MCP client uses. There is no server-side dispatch, webhook-out, or hidden "run agent" API. If you delete the runner, Taskboard keeps working exactly as before; agents simply return to being started by a human.

## Setup recap

1. Create a **dedicated API token for this runner/machine** under **Settings → MCP tokens** (for example `runner-my-laptop`). The plaintext `tb_…` is shown once. Put it in `runner.env` as `RUNNER_API_TOKEN` — never your interactive token, so revoking the runner never logs you out of your own clients, and vice versa. See [MCP](mcp.md#1-create-an-api-token).
2. Configure your agent CLI's own MCP client to reach the same Taskboard host (the spawned agent needs its own credentials to call `claim_issue`/`complete_issue`; the runner also claims before spawning, see below). The runner deliberately does **not** inject `RUNNER_API_TOKEN` into agent child environments.
3. Make sure each repository on the issue has a `folder_hint` pointing at a checkout on this machine, or set `RUNNER_WORKSPACE_ROOT` so the fallback folder exists (see Folder resolution).
4. From the repository root, copy the example and run it:

```bash
cp runner.env.example runner.env   # set RUNNER_API_TOKEN and RUNNER_AGENT_COMMAND
npm run runner            # poll forever
npm run runner -- --once  # a single poll cycle, then exit
```

`npm run runner` and the compiled entry both read `runner.env`, then `runner.env.local`, from the working directory. Only `RUNNER_*` keys are loaded. A non-blank process variable overrides the file, which is how you change one value for a single run without editing the file. The server never reads `runner.env`, and the runner never reads `.env`. `runner.env` is gitignored; do not commit the token.

A compiled build is also available: `npm run build:runner` emits `dist-runner/`, runnable with `node dist-runner/index.js` from the same directory (it reads `runner.env` the same way).

One runner process per machine in v1. Running two runners against the same Taskboard is safe (the atomic claim decides who gets an issue; the loser logs the conflict and moves on), but pointless on one machine.

## Agent command template

`RUNNER_AGENT_COMMAND` is tokenized into an argv array and executed directly — **no shell** is involved. Placeholders are substituted per token after parsing:

| Placeholder | Value |
|---|---|
| `{prompt}` | The server-rendered `get_issue_context` prompt (issue, acceptance criteria, repositories, structured questions, family, recent comments, instruction block), used verbatim |
| `{issue_key}` | e.g. `IS-12` |
| `{folder}` | The resolved repository folder the process runs in |

The prompt is also written to the child's **stdin** and the issue key is exported as `TASKBOARD_ISSUE_KEY`, so a template without `{prompt}` still delivers the context. Because substitution happens after tokenization and never rescans values, issue text containing spaces, quotes, or `$(…)` reaches the agent as data — a single argv element or stdin payload — never as shell syntax. Substituted output is never re-parsed for placeholders.

Templates needing shell features (pipes, redirects, `&&`) do not work by design. Point the template at a wrapper script you own instead:

```bash
#!/usr/bin/env bash
# scripts/my-agent.sh — receives the prompt as $1 and on stdin.
exec claude -p "$1"
```

```bash
RUNNER_AGENT_COMMAND='scripts/my-agent.sh {prompt}'
```

Exact headless flags differ between Claude Code, Cursor, and their versions; the template is yours to configure. The runner only guarantees: argv substitution, stdin prompt, repository-folder working directory (`cwd`), timeout enforcement, and the stripped environment described below.

### Dry run with a fake agent

To see exactly what the runner would spawn without running a real agent, point the template at a harmless script that prints what it received:

```js
// /tmp/fake-agent.mjs
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdin += c; });
process.stdin.on('end', () => {
  console.log('argv:', process.argv.slice(2));
  console.log('cwd:', process.cwd());
  console.log('prompt head:', stdin.slice(0, 200));
});
```

```bash
RUNNER_AGENT_COMMAND='node /tmp/fake-agent.mjs {prompt} {issue_key}'
npm run runner -- --once
```

With a `todo` issue assigned to an agent in the queue, one cycle lists it, claims it, and runs the fake command with the context prompt.

## A poll cycle

1. **Capability gate.** Discover tools with `tools/list`, then call `get_capabilities`: the runner requires `protocolVersion` 1, the `server_prompt` and `structured_questions` features, and the tools it uses (`get_capabilities`, `get_issue_context`, `list_issues`, `claim_issue`, `get_issue`, `update_issue`, `add_comment`, `ask_question`) in both listings. Any failure aborts the cycle **before anything is claimed** and logs the reason — an old server simply has no `get_capabilities`. **Deploy order: upgrade the Taskboard server before upgraded runners.** The version is never guessed from the tool count. The `conditional_release` feature is checked separately: it gates only the automatic crash-retry release (below), never claiming or spawning.
2. **Todo claims.** While slots remain (`RUNNER_MAX_CONCURRENT`, default 1), list `todo` issues assigned to an agent, sort this legacy queue by priority (`urgent`/`high`/`medium`/`low`/`none`) then ascending id, and claim each with `claim_issue`. Over MCP a lost race is a tool result (`isError` with "cannot be claimed"), not an HTTP status — the runner maps it to a skip: it logs the conflict and does not spawn. (A defensive HTTP 409 mapping exists too.) A claimed issue whose post-claim re-reads show a non-agent assignee, a non-`in_progress` status, or a pending structured question is not spawned and is left for owner review. Blocked issues are never polled: a structured answer returns its issue to `todo` server-side (protocol below), and free-form blocked issues need an explicit human move to `todo`. Only a stamped `claim_issue` lease can heartbeat or be reclaimed as stale; an issue a human dragged to `in_progress` carries no stamps and is picked up only after an explicit reset to `todo` and a fresh claim.
3. **Context.** Fetch `get_issue_context` and spawn with its `prompt` field **verbatim** — the one server-rendered handoff, byte-identical to the `work_on_issue` MCP prompt. The runner does no local prompt rendering; a missing or empty `prompt` (or repositories without `id`/`slug`) is rejected by the client as a too-old server.
4. **Folder.** Resolve the repository folder (below). A missing folder does not spawn anything.
5. **Spawn** the agent command in that folder and wait, enforcing `RUNNER_RUN_TIMEOUT_MS` (SIGTERM, then SIGKILL after `RUNNER_KILL_GRACE_MS`).

### Folder resolution

The agent runs in the first linked repository's folder (v1: one session per issue; other repositories are named in the prompt):

1. `folderHint` when set — `~` expands to your home directory; relative hints resolve under `RUNNER_WORKSPACE_ROOT` (or the runner's working directory when unset). A hint that does not exist on this machine is an error, never a silent fallback to some other checkout.
2. Otherwise `<workspaceRoot>/<name>`, where the name is the repository's server-provided `slug` first, then the GitHub repo segment (`owner/repo` → `repo`), then the slugified display name.

`RUNNER_WORKSPACE_ROOT` defaults to the runner's working directory. Set it to your projects parent folder (for example `~/Projects`) to use the fallback.

## Managed workspaces

Managed-mode runs (Phase 3) never spawn the agent in your primary checkout. The provisioner in `runner/src/workspace.ts` — `prepareWorkspace(work, mappings, { root, resume?, projectSlug? })` — creates one isolated directory per run under `RUNNER_MANAGED_WORKSPACE_ROOT`, with one `git worktree` per repository on a fresh branch named `<KEY>-r<runId>-<repoId>`. When acquired work carries `projectSlug`, the run directory is `<root>/projects/<projectSlug>/runs/<issueKey>-r<runId>/` (the slug is rejected if it is not a safe directory component). Absent `projectSlug` keeps the legacy `<root>/run-<runId>-<issueKey>` layout. It returns `{ cwd, pathsByRepositoryId, revisions, cleanup }`; the caller passes local paths to the agent as a separate deterministic appendix (`withWorkspaceAppendix` in `prompt.ts`) to the unchanged server prompt, so local paths never enter server-rendered text or remote history. Repo-less (research) work gets an empty directory under the same root. Production managed spawning is wired behind `RUNNER_MODE=managed` (next section) — the legacy runner above is unchanged and never uses it.

Local allowlist (`RUNNER_REPOSITORIES`, parsed in `config.ts`): a JSON array of `{id, path, expectedRemote}` — server repository id → your checkout path + the `origin` URL that checkout must have. Identity is the id plus the git remote, never the display name, and a server-supplied folder is never treated as authority. Before creating anything, the provisioner canonicalizes every mapped path, rejects duplicate/overlapping checkouts and checkouts inside the managed root, verifies each checkout is a working-tree top level with the expected remote, and resolves every revision: the scope's `baseSha` when present, otherwise the remote-tracking `origin/<defaultBranch>` (recorded as a commit id). It never uses your current `HEAD` and never switches branches; if the remote-tracking branch cannot be verified it blocks and asks for a local sync (`git fetch`) first. A missing mapping, wrong remote, unknown SHA, or unverifiable remote state raises a typed `WorkspaceSetupError` (`WORKSPACE_SETUP_BLOCKED`) before any child starts. Creation is serialized per repository (sorted guards), each created directory is recorded before the next repository, and a partial failure unwinds only the clean worktrees that attempt created. `cleanup()` removes worktrees only when they are clean and pushed — dirty, unpushed, or uncertain worktrees are retained and reported in `retainedPaths` as the operator's recovery location; nothing is ever force-deleted (no `worktree remove --force`, no `branch -D`). For resume, a handoff SHA/branch is used only after verifying it exists in the expected repository (and matches the named branch tip); if previous work exists only as uncommitted changes in a retained worktree, provisioning holds (`WORKSPACE_HELD`) and asks the operator to save it — a fresh checkout never silently contains uncommitted changes.

Worktrees isolate files, **not** OS permissions: the agent still runs with your ordinary user rights inside its worktree (see [No sandboxing in v1](#no-sandboxing-in-v1)).

## Project workspaces and skill packs

Factory slice 1 lays managed runs under the project workspace and materializes a pinned skill pack into that tree. Control-plane settings (packs, per-role skill ids, cycle cap, start mode) live in [Architecture](architecture.md#factory-workspace-slice-1); this section is the runner's execution of those snapshots.

When `work.projectSlug` is present, provisioning also ensures `<root>/projects/<slug>/repos/` and `<root>/projects/<slug>/runs/` stay inside `RUNNER_MANAGED_WORKSPACE_ROOT` (symlink components that would escape the root are refused). This slice creates `repos/` as an empty directory; worktrees are still added from the operator primary checkout in `RUNNER_REPOSITORIES`, which remains the identity source. Skill copies are written later under `<root>/projects/<slug>/skills/<pinSha>/`. A slug must match `^[A-Za-z0-9][A-Za-z0-9._-]*$`.

When the acquiring agent has a factory role, work carries `skillIndex` (`role`, `skillIds` for that role, `alwaysOnRulePath`, `pinSha` — pin is null when the snapshot has no pack). The work payload does not include the pack git URL; the operator sets `RUNNER_SKILL_PACK_GIT_URL` to the same URL registered for that pack:

1. `RUNNER_SKILL_PACK_GIT_URL` must be set. If it is unset, or `pinSha` is missing, the supervisor refuses to spawn and asks a setup question whose recommended default names the missing URL or pin. Skills are never copied into `~/.cursor/skills` or `~/.claude/skills`. An agent with a factory role on work whose snapshot has no pack therefore blocks until the project pack is pinned.
2. `materializeSkills` (`runner/src/skills.ts`) clones that URL, checks out the 40-character pin, verifies `git rev-parse HEAD` equals the pin, and copies **only** the selected skill ids (plus the always-on rule path when set) into `<projectRoot>/skills/<pinSha>/`. Production clones; unit tests may copy from a local `sourceDir` that already matches the pin.
3. `withSkillAppendix` appends a skill index to the child prompt (local paths only — they never enter the server-rendered prefix): role, pin, one path per skill, and the always-on rule path when set. The child is told to read those copies and not install them into a global skill home.

Skill-index work that cannot materialize never starts a child. Recovery depends on where the failure happens:

- Missing `RUNNER_SKILL_PACK_GIT_URL` or a missing `pinSha` is detected before `materializeSkills` and asks a setup question (`WORKSPACE_SETUP_BLOCKED`).
- The surrounding checks then require a managed workspace root, a safe `projectSlug` when one is present, and a containment root. Those throws are `WorkspaceSetupError` and ask the same class of setup question.
- `materializeSkills` throws a plain `Error` for clone failure, pin mismatch, a missing selected skill, and destination or symlink problems. The supervisor treats any error that is not a `WorkspaceSetupError` as a non-retryable `workspace_uncertain` release.

Work without a skill index does not need `RUNNER_SKILL_PACK_GIT_URL`.

One runner process still has one `RUNNER_AGENT_ID`; mixing factory roles in one process is out of this slice.

## Managed supervisor and child outcome protocol

Set `RUNNER_MODE=managed` and `RUNNER_AGENT_ID` (the agent profile registered for this runner's token under Settings → Managed agents; config parsing refuses managed mode without it) to run the managed supervisor through the normal entrypoint: `npm run runner` polls forever, `npm run runner -- --once` is one real execution cycle (fill, drain, exit — never a dry run). `RUNNER_MODE` defaults to `legacy`, so existing setups are unchanged; a legacy runner additionally skips managed-family issues using the explicit `executionMode` in issue list responses (its poll summary counts them as `skippedManaged`), with server-side guards as the backstop. `runner/src/managedRunner.ts` (`createManagedRunner`) is the single supervisor process that owns managed attempts: it never enables a project (only the owner switches a project to managed mode), and since 4A its valid-submission path is real end-to-end (the child's outcome document is submitted through the `submit_work` tool over HTTP, with an injected adapter still available to tests as an override).

**Capability gate first.** Before any claim the supervisor discovers tools (`tools/list`) and reads `get_capabilities`, requiring protocol version 1, the `managed_v2` feature, plus the managed tools (`claim_next_issue`, `get_work_context`, `heartbeat_run`, `report_progress`, `release_work`, `ask_question`, `submit_work`) in both listings. The server advertises `managed_v2` only with complete managed tool support, so an upgraded runner refuses an older server instead of claiming against it. Discovery runs once per supervisor process; a refusal claims nothing. Managed payloads are validated at runtime in `taskboardClient.ts` (malformed work, heartbeat, release, or question responses are rejected, never spawned or acted on blindly).

**One acquisition per free slot, independent refill.** The supervisor discovers capacity once on startup, then while slots are free requests one work item at a time and stops filling on the first `work: null` (an idle board — however many blocked cards it holds — is exactly one null poll). It waits `retryAfterMs` plus bounded jitter (< 1 s) before polling again, and refills a slot as soon as that run finishes rather than waiting for the slowest child (`Promise.all` is never the refill trigger). `--once` semantics (`pollOnce`) fill up to the initial capacity, then drain and return a summary. Duplicate or replayed run ids are rejected for the life of the process — a replayed acquisition never spawns a second local process. The supervisor never lists blocked cards, reads timelines, or patches issue status directly.

**Wake hints (7D, optional, default off).** When the server enables `TASKBOARD_WAIT_FOR_WORK_ENABLED=true` and advertises the `wait_for_work` feature plus tool, and this client implements `waitForWork`, the supervisor replaces the idle sleep between empty claims with a bounded long poll: after a `{ work: null, retryAfterMs }` claim it waits until `retryAfterMs` + jitter (the unchanged periodic-fallback deadline) for a change hint, but never past that deadline and never holding more than one pending wait. Each wait is at most 15 s and is additionally fitted inside `RUNNER_MANAGED_REQUEST_TIMEOUT_MS` (a wait that cannot fit the transport deadline — request timeout minus a 5 s buffer — is not attempted at all); `RUNNER_MANAGED_REQUEST_TIMEOUT_MS` must exceed the wait cap plus buffer for hints to engage. The supervisor stores the returned per-project revision map monotonically (out-of-order responses never rewind it) and passes it back as `after_revision`; a `changed` hint, a settled in-flight run, or the fallback deadline re-enters the authoritative claim loop — a hint alone never spawns, and duplicate hints still cannot spawn a second process for the same run id. An `UNSUPPORTED_PROTOCOL` refusal disables hints for the rest of the process and polling continues unchanged; other hint failures fall back to sleeping the remaining retry-after. `--once` (`pollOnce`) never waits. Measured on the fake workload in `tests/unit/managedRunner.test.ts`: ready-to-claim latency across ready offsets of 3–27 s drops from p50 15 s / p95 27 s (30 s polling) to ~0 s with hints, at an idle cost of ~360 HTTP calls/hour (240 waits + 120 claims) versus ~120/hour for polling alone — a bounded idle-load increase accepted for the pickup gain at this small-installation scale, with the periodic claim retained as the missed-hint fallback.

**Requests, replay, and uncertain claims.** Every logical mutation gets one UUID `request_id`, generated once and retained across bounded retries (3 attempts, each bounded by `RUNNER_MANAGED_REQUEST_TIMEOUT_MS`, default 30 s, always before lease expiry). If a claim's outcome is uncertain after those retries, no process is started for it: the lease is recovered or left to expire, and the next poll uses a fresh claim. A lost acknowledgement for an outcome operation replays the same operation id only — the supervisor never switches to a contradictory failure action after a possible success.

**Lease renewal and child termination.** Renewal (`heartbeat_run`) starts at acquisition — including workspace setup — and repeats every 3 minutes (`RUNNER_MANAGED_HEARTBEAT_INTERVAL_MS`), non-overlapping, using server deadlines with a conservative local cutoff at expiry minus the request timeout. Renewal stops after the outcome is acknowledged, the lease is definitely lost, or the deadline passes — or when the run's execution itself ends uncertain (for example retries exhausted after a lost acknowledgement), in which case the lease is simply left to expire rather than renewed for a child that no longer exists. On definite loss (stale/not-owner/scope refusal), expiry, or the cutoff, the child is stopped through `SpawnRequest.signal`: managed children run in their own POSIX process group, so SIGTERM then SIGKILL (after `RUNNER_KILL_GRACE_MS`) takes down grandchildren too — no orphan agents. A lost lease is never released. Stopping the supervisor stops polling and drains accepted runs with renewal until they exit or time out; it does not abort a child mid-write by itself.

**Strict model profiles (7A).** An agent registration may declare one local model profile (profile id, provider, exact model/version, reasoning setting where supported, allowed task kinds, and an operator assertion that the mapping can produce preflight cost estimates) — Settings → Managed agents. Owners may later update that mapping (session+CSRF); live orders keep the tuple snapshotted at approval. Approval may snapshot a model policy on the order (`inherit` with the explicit parent/controller profile, `exact` one profile, or `allowed` an owner-selected list) plus optional cycle limits. For `exact`/`inherit`, at approval the snapshot stores the FULL resolved identity tuple per required profile (approver-supplied provider + exact model, or filled from the unique registered profile definition; a partial or unknown tuple is refused, never guessed). For `allowed`, an entry with an approver-supplied or uniquely registered tuple stores that tuple too; an entry nobody has registered yet stays id-only in the snapshot and resolves to the matched agent's registered tuple at acquisition. Attempts stay `maxAttempts`; a wall-time limit caps the spawn timeout; a monetary ceiling is **recorded only** — this server runs no pricing engine, performs no preflight estimate, and does not enforce ceilings by estimation, so approval requires BOTH operator assertions (`cycleLimits.pricingSupported` and the profile definition's) and neither is verified server-side. Acquisition filters by profile tuple (and allowed kinds) before ranking for runner and interactive agents alike, and the acquired work carries the resolved `requiredModelProfileId` plus the full `requiredModelProfile` tuple (for `allowed`, the matched entry's tuple). **Spawn-time tuple equality is verified**: before spawning, the supervisor compares this machine's configured tuple (`RUNNER_MODEL_PROFILE_ID` + `RUNNER_MODEL_PROVIDER` + `RUNNER_MODEL`, optionally `RUNNER_MODEL_REASONING_EFFORT` — all-or-nothing at config parsing) field-by-field against the required tuple; any mismatch (or strict work with no local profile configured) releases the run non-retryable (`invalid_result`, held for a human), counts `policyBlocked` in the poll summary, and never starts another command or profile — there is no fallback chain and no silent downgrade. **The child runtime model cannot be proven by the server**: spawn-time tuple equality is the verified gate; any usage reported at submit remains self-reported and unverified (6B), except that reported provider/model contradicting the required tuple now rejects the submission as `INVALID_RESULT`. When the profile matches, it is passed to the child exactly as configured: `{model_profile}`, `{model_provider}`, `{model}` and `{reasoning_effort}` command-template placeholders (argv substitution when the template references them), plus non-secret `TASKBOARD_MODEL_PROFILE_ID` / `TASKBOARD_MODEL_PROVIDER` / `TASKBOARD_MODEL` / `TASKBOARD_MODEL_REASONING_EFFORT` environment variables. A template referencing model placeholders with no configured profile is blocked typed before spawn (never silently expanded empty); the legacy runner passes a fully configured profile through the same spawner path, and with no profile configured legacy behavior is unchanged (templates must then not reference model placeholders). Every child/review order (any priority) must snapshot `inherit` or an explicit `exact` policy (with its tuple) at approval. Deploy order is unchanged: upgrade the server before upgraded runners (a pre-7A server sends no `requiredModelProfile`, so only id equality applies).

**Refinement orders (7B).** A `refine` order is an ordinary managed order with a read-only prompt: the server-built context instructs the child to inspect only — no code changes, branches or pull requests — and to submit its one required `proposal` report artifact, whose value is a single bounded JSON document (objective, non-goals, repository suggestions, candidate duplicate keys, criteria, unresolved decisions, test plan, and up to eight child drafts with local ids and dependencies between them; the runner outcome appendix describes the exact shape). The submission flows through the same `submit_work` adapter as any delivery; the server parses and graph-validates the JSON inside the submission transaction (a malformed or cyclic proposal is `INVALID_RESULT` and records nothing) and stores it as a pending proposal for owner preview on the issue page. Approval requires an explicit model policy, and the registered profile must allow the `refine` task kind, so strict tuple verification before spawn applies exactly as for implementation work — a profile that excludes `refine`, or whose tuple differs, never receives the run. Nothing spawns from a proposal: the owner applies or rejects it in the web UI, and each resulting child draft still needs its own approval.

**Independent review orders (7C).** A `review` order is an ordinary managed order on a distinct review issue, with two runner/server differences. First, the workspace is provisioned **detached and branch-less**: when the acquired work's kind is `review`, provisioning checks out each repository detached at the exact delivered revision (the delivery's PR head / commit references pinned as the review order's base commits) and the runner creates no branch and deletes none; the prompt's workspace appendix says so instead of naming a branch. The checkout is a normal working tree, not an immutable filesystem — the guarantee is the runner's provisioning discipline (detached HEAD at the pinned revision, no branch created or deleted by the runner), not a physical write barrier: a child running as the same OS user could still write files or create a branch itself, so review integrity rests on the prompt contract plus server-side verdict validation, not on filesystem enforcement. Second, the submission is a verdict, not implementation evidence: one check per source criterion plus exactly one `verdict` report artifact — a single JSON document `{"verdict":"pass"|"changes_requested"|"inconclusive","summary":"...","findings":[{"criterionId":"c1","path":"src/file.ts","message":"..."}]}` (the outcome appendix describes it; `changes_requested` requires at least one finding). The server parses it inside the submission transaction and verifies, before recording anything, that the reviewer run is a fresh session of a **different agent and token** than the delivery's implementer, the parent delivery is still submitted, and the recomputed revision digest (changed PR heads included) still matches the request — a same-agent or stale-revision verdict is refused and records nothing. Input is the bounded 5B context (approved scope/criteria, the delivery summary/checks, exact repository and commit references, capped artifact evidence on the review issue) — never the implementer's private session, handoff, or progress notes. Strict-profile tuple verification before spawn applies exactly as elsewhere (same exact profile as the source for inherit/exact scopes; the registered profile must allow `review`), and a mismatched runner holds without spawning. The verdict is stored as a fact on the review request and never accepts the source: `changes_requested` auto-revises the source order until the snapshotted factory cycle cap (default 5), then holds (`factory_cycle_cap`); `inconclusive` holds (`factory_review_inconclusive`); only a `pass` meets the independent-review gate. Details: [Architecture](architecture.md#auto-revision-and-cycle-cap). A review order is acquirable only while its request is pending and the source delivery is still submitted in `review`; when the source order is accepted, cancelled or superseded, a pending review is cancelled (live runs ended, only open questions withdrawn, a `review_invalidated` fact recorded against the review issue/order) and a decided review's order ends as history with the verdict fact retained.

**Workspace before spawn, cleanup after outcome.** Per attempt: claim → renewal starts → `prepareWorkspace` (above) → lease revalidation via `get_work_context` (a stale, scope-changed, or mismatched revalidation spawns nothing) → spawn in the provisioned worktree. The revalidation call passes no `since_version`, so it always receives the full bounded context (the runner does not use the `{ unchanged: true }` shortcut). The server prompt is capped at 24 KiB of UTF-8: mandatory approved scope, pinned guidance, repositories, current decisions and the previous handoff are reserved whole, while recent comments and other optional history are evicted oldest-first with counts reported back. Earlier deliveries' commit/PR-head references ride in the prompt as known-good commit references (data only — the child verifies before trusting them). Since 5C the supervisor also wires those server references into local 3B provisioning: before `prepareWorkspace` it fetches the full `get_work_context` once (no `since_version`, so the full response with `knownGoodCommits`) and passes the newest reference per in-scope repository as `ResumeRef`s (`{repositoryId, sha}`; references without a repository or outside the claimed scope are dropped). 3B still verifies every resume SHA (and named branch tip) in the mapped checkout before use, so an unverifiable server reference blocks setup typed instead of silently provisioning wrong code; if the pre-fetch itself fails, provisioning degrades to the approved base SHA and the post-provision revalidation below still gates the spawn. If required decisions outgrow the budget, claims and refreshes refuse with `CONTEXT_BUDGET_EXCEEDED` and nothing spawns until the owner consolidates decisions and approves a fresh scope. The outcome is dispatched first, then the workspace is cleaned per the 3B rules: clean worktrees are removed, while dirty, unpushed, or uncertain worktrees are retained and reported (`retainedWorkspacePaths` in the poll summary and the local log) as the recovery location. A typed setup block before any child (missing mapping/folder) goes through the managed structured question instead of spawning; a held workspace (previous work only in a retained worktree) releases as `workspace_uncertain` (non-retryable).

**Child outcome file.** The child receives a per-run result path outside the tracked worktrees (`TASKBOARD_RESULT_PATH`, in a private `0700` directory under `RUNNER_OUTCOME_ROOT` or the managed root's `.outcomes/`) and writes exactly one JSON document there, then exits. The supervisor accepts only that file — never a stdout substring — up to 64 KiB, rejecting a missing file, malformed shape, multiple documents, wrong `run_id`, unknown fields/types, duplicate criteria/roles, a `pr` artifact without `repository_id` + `head_sha`, or a symlink (opened with `O_NOFOLLOW`). Either document may also carry an optional bounded `followups` array (at most 5 entries, each `{title, description_md?, repository_ids?}`) proposing unrelated defects spotted while working; a malformed `followups` array invalidates the whole outcome instead of being silently discarded. Wire fields are snake_case (`criterion_id`, `repository_id`, `head_sha`); the supervisor maps them to camelCase internals and the server revalidates everything again.

```json
{"run_id":42,"type":"question","question_md":"Which timezone?","options":["UTC","Local"],"recommended_default_md":"UTC","handoff_md":"Formatter committed; timezone unresolved."}
```

```json
{"run_id":42,"type":"submission","submission":{"summary":"Report ready","checks":[{"criterion_id":"C1","result":"pass","evidence":"Compared both flows"}],"artifacts":[{"role":"analysis","kind":"report","value":"Findings and decision"}]}}
```

A valid outcome may add follow-up suggestions for unrelated defects, e.g. `"followups":[{"title":"Fix unrelated defect","description_md":"Found while working","repository_ids":[7]}]` (`description_md` and `repository_ids` optional; omitted repositories default to the approved scope server-side). Before the terminal `ask_question`/`submit_work` dispatch, the supervisor captures each suggestion through `create_followup` with one stable `request_id` UUID per item (retained across that item's transport retries, so a lost acknowledgement replays the server receipt instead of duplicating the issue; partial successes keep their receipts). Interactive agents call the same `create_followup` tool directly. If the lease is lost mid-capture, no terminal action is taken and every unsubmitted suggestion title is logged and returned in the poll summary's `unsubmittedFollowups` (captured ones count in `followupsCreated`) for human recovery. Against a pre-5C server the capture call itself fails, so the outcome is not dispatched and the titles are likewise surfaced — upgrade the server before upgraded runners, as everywhere else.

| Child/run result | Supervisor reaction |
|---|---|
| Clean exit + valid `question` | Managed `ask_question` (`run_id` + `request_id` + `handoff_md`, never `issue_key`) |
| Clean exit + valid `submission` | The supervisor's default submit adapter calls the real `submit_work` tool over HTTP (`HttpMcpClient.submitWork`, snake_case wire mapping); an injected adapter may override it in tests. A lost acknowledgement replays the same `request_id` (one delivery per run); a definite refusal (for example `STALE_RUN`/`NOT_OWNER`/`INVALID_RESULT` from `_meta.errorCode`) takes no fallback action. A client with no submit capability at all holds the run via `release_work` `invalid_result` — never half-submitted |
| Clean exit + missing/malformed/wrong-run/oversized result | `release_work` `invalid_result`, non-retryable (held for a human) |
| Nonzero exit, spawn error, or timeout before a confirmed outcome | `release_work` `crash`/`timeout`, retryable — bounded reason codes only, no raw stderr is sent anywhere |
| Lease lost (stale/not-owner/expiry) at any point | Child aborted via signal; **no** outcome action, never release a lost lease |
| Outcome acknowledgement lost | Same operation id replayed (bounded); exhausted retries take no contradictory action and the lease expires |

**Child credentials.** Managed children get an allowlisted environment only (PATH/HOME/locale/TMPDIR-style system variables plus `TASKBOARD_ISSUE_KEY`, `TASKBOARD_RUN_ID`, and `TASKBOARD_RESULT_PATH`). `RUNNER_API_TOKEN` and every other secret in the supervisor's environment are stripped — the prompt appendix carries the file protocol and no credentials, and the token never appears in argv or logs (logs carry run/op event ids, not prompts or output tails). Provider CLIs authenticate from their own on-disk config under `HOME`; the child writes the outcome file and nothing else to Taskboard.

## Outcomes

| Agent/run result | Runner reaction |
|---|---|
| Clean exit | Done from the runner's side (including when the agent blocked the issue with a structured question). The agent is responsible for calling `complete_issue` (the runner does not guess completion from comments — progress comments would false-positive). A structured answer later returns the issue to `todo` and the runner claims it afresh. |
| Server fails the capability gate | Log the refusal and claim nothing that cycle. Upgrade the Taskboard server (server before runner), then the runner proceeds on its next cycle. |
| Crash (non-zero exit, spawn failure) or timeout | Post a failure comment (with the output tail), then conditionally release the issue back to `todo` for a later retry — unless the retry cap is reached (below). The release uses `update_issue` with `if_claimed_at` set to the claim stamp captured at claim time and only applies while that exact claim is still current (still `in_progress`, agent-assigned, no open question, no completion since the claim, no open PR); the server must advertise `conditional_release`. If the capability or stamp is missing, or the conditional write is refused, the issue is left `in_progress` for owner review — there is no unconditional fallback patch. |
| Repository folder cannot be resolved | Record a structured question (`ask_question`) naming the problem with a recommended recheck; the server blocks the issue. Fixing the folder and answering the question returns it to `todo` for a fresh claim. Does not consume crash retries. If the question write fails, the runner logs the unresolved state and leaves the issue alone for owner review. |
| Claim conflict | A second runner (or a human action) won the issue between listing and claiming. Log and skip; no spawn, no comment. |

### The structured-question resume protocol

An agent that needs a human calls `ask_question`: the server records one open question and moves the issue to `blocked`. Answering that question (issue page or REST) closes it with `answeredAt` set and returns the issue to `todo` — but only when the question is what blocked the issue. The runner polls only `todo`+agent issues, so the next atomic `claim_issue` spawns a fresh session whose server-rendered prompt contains the answer (the last-answered-question section). There is no runner-side watcher state to restart-rebuild: an answered question already returned the issue to `todo`, and an open one keeps it out of the todo queue entirely.

If a pull-request merge or the parent rollup moves the issue out of `blocked` while its question is still open, the server closes that question as `withdrawn` rather than answered; a withdrawn question is neither pending nor last-answered and never resumes work by itself.

Ordinary comments are never a resume signal — a "please wait" or any other reply, on any runner instance or after a restart, spawns nothing. Old free-form blocks (a `Question:` comment plus `blocked`, or a manual status change) likewise spawn nothing until a human explicitly moves the issue to `todo`; no answer is guessed from comment text. A question asked while the issue was already blocked does not flip it to `todo` when answered, and `claim_issue` refuses any issue with an open question even if its status was moved to `todo` manually — only answering the question (and, for post-block questions, the explicit move) reopens claiming. An open question (or its recommended default) must never be treated as answered; the server instruction block says so.

### Crash retries: cap and backoff

Consecutive crashes/timeouts for one issue are counted in memory. After failure *n* the issue is conditionally released back to `todo` (see Outcomes) but is not claimable again until `min(RUNNER_RETRY_MAX_BACKOFF_MS, RUNNER_RETRY_BACKOFF_MS × 2^(n−1))` has elapsed. When *n* reaches `RUNNER_MAX_RETRIES` (default 3) the runner stops: it posts a final failure comment and leaves the issue `in_progress` for a human instead of looping a poison issue forever. Move it back to `todo` after fixing the cause — that explicit reset also clears the runner's local capped entry. A clean exit resets the counter.

Legacy retry is local-only and best-effort: the counters live in runner memory (restarting also resets them), and the conditional release needs the claim stamp captured by the process that claimed the issue plus the server's `conditional_release` feature. When either is missing, or the claim changed, was cancelled, completed, or gained an open PR or open question, the runner leaves the issue `in_progress` and logs owner review instead of requeueing unconditionally. Manual recovery is always the same: review the failure comment, fix the cause, move the issue to `todo`.

## Safety limits

All limits are environment variables; the full table is in the [README](../README.md#agent-runner). The ones that bound damage:

- `RUNNER_RUN_TIMEOUT_MS` (default 30 min) — every run is killed (SIGTERM, then SIGKILL after `RUNNER_KILL_GRACE_MS`) when it overruns.
- `RUNNER_MAX_CONCURRENT` (default 1, max 16) — bounds parallel agent sessions per runner.
- `RUNNER_MAX_RETRIES` + backoff (above) — a crashing issue cannot respawn in a tight loop.
- `RUNNER_POLL_INTERVAL_MS` (default 30 s, min 1 s) — bounds how often the runner talks to the server.

And the structural ones:

- **The runner token is stripped from agent child environments.** A token that exists only in `runner.env` is never copied onto `process.env`. A token already in the process environment is removed before spawn. Legacy commands otherwise inherit your environment; the agent authenticates through its own MCP configuration. Managed children get an allowlisted environment only (see the managed section).
- **No shell interpolation of issue text** (see the template section): prompts travel as argv/stdin data.
- **Hosts and credentials:** `RUNNER_BASE_URL` must be http(s) without embedded credentials, and the runner's logs never print the token.
- **Signals:** Ctrl-C/SIGTERM stops polling after the current cycle finishes; a second signal exits immediately. An interrupted in-flight run therefore finishes (or times out) normally rather than being killed mid-write by shutdown.

### No sandboxing in v1

The runner, and every agent it spawns, runs **with your ordinary user permissions** — the same files, network, and credentials your shell has. There is deliberately no container, jail, or permission sandbox around agent runs in v1: your agent CLI is a general-purpose coding tool that needs your real checkouts. Treat `todo` + agent-assigned issues as "execute this prompt on my machine" and only queue work you would hand to an agent session yourself. If that trust model is wrong for your setup, do not run the runner — drive agents interactively over MCP instead.

## Troubleshooting

- **`Taskboard rejected the runner API token`** — `RUNNER_API_TOKEN` is missing, revoked, or copied from the wrong token. Create a fresh dedicated token and put it in `runner.env`. A non-blank process variable overrides the file.
- **Runner logs `Refusing to claim work: ... get_capabilities ...` (or a missing/empty-`prompt` error)** — the server is too old for this runner: its `tools/list` has no `get_capabilities`, or `get_issue_context` carries no server-rendered `prompt`. Upgrade/deploy the Taskboard server first, then let the runner continue (deploy order: server before upgraded runners).
- **Repeated "claim lost race" logs** — another runner (or a human) is claiming the same issues first. Normal when more than one runner is pointed at the same board.
- **Issue sits `blocked` with an open runner question** — the repository folder could not be resolved on this machine. Fix `folder_hint`/`RUNNER_WORKSPACE_ROOT` (or create the folder), then answer the structured question on the issue; answering returns it to `todo` and the runner claims it afresh. Replying with an ordinary comment does not resume it.
- **Issue stuck `blocked` with no open question** — a free-form block (old `Question:` comment, manual status change, or a question asked while already blocked). Comments never resume it: move it explicitly to `todo` when it should be picked up again.
- **Issue stuck `in_progress` after failures** — either the retry cap was reached, or the conditional release was refused/skipped (claim changed or cancelled, completion/open PR/open question since the claim, missing stamp/capability). The last runner comment and log lines explain; review, fix the cause, move the issue to `todo`, and the runner picks it up again (the explicit reset also clears its local capped entry).
- **Run held with `policyBlocked` / model-tuple mismatch** — the work's required tuple (profile id, provider, exact model, reasoning) does not exactly equal this runner's `RUNNER_MODEL_*` mapping in some field (or none is configured, or the command template references model placeholders with no profile configured). The supervisor holds the run without spawning and never substitutes another profile. Fix the local profile mapping (or register/run an agent carrying the required tuple), then retry the held work from Managed work controls.
- **Managed supervisor refuses to claim / outcome uncertain** — the capability gate found a missing managed tool or a non-v1 protocol (upgrade the server first), or a claim/outcome reply was lost beyond the bounded same-request-id retries. No second process is started for an uncertain claim and no contradictory action follows an uncertain outcome; check the run id in the log, recover the lease state, or let the lease expire. Since 4A the supervisor submits valid outcomes itself through the real `submit_work` tool (capability gate requires the tool in both `tools/list` and `get_capabilities`); a valid submission reaching a client with no submit capability is held as `invalid_result`, never submitted.
- **Managed provisioning reports `WORKSPACE_SETUP_BLOCKED` / `WORKSPACE_HELD`** — a repository has no `RUNNER_REPOSITORIES` mapping, the mapped checkout's `origin` differs from `expectedRemote`, a base/handoff SHA is unknown in that repository, or `origin/<defaultBranch>` cannot be verified. Fix the mapping/checkout or run a local sync (`git fetch`) and retry; for `WORKSPACE_HELD`, save the retained worktree's uncommitted work (commit/push) first. No child was started.
- **Factory run asks to set `RUNNER_SKILL_PACK_GIT_URL`** — claimed work carried a `skillIndex` and the runner has no pack URL (or the pin SHA was missing). Set `RUNNER_SKILL_PACK_GIT_URL` in `runner.env` to the same git URL as the registered skill pack, pin the project pack, answer the question; the next attempt provisions a fresh workspace. Skills are never copied into `~/.cursor/skills` or `~/.claude/skills`.
- **Factory run asks a setup question about the managed root, `projectSlug`, or containment** — skill materialization's surrounding checks threw `WorkspaceSetupError` (missing `RUNNER_MANAGED_WORKSPACE_ROOT`, an unsafe `projectSlug`, or a missing containment root). No child started. Fix the runner workspace configuration, then answer the question; the next attempt provisions a fresh workspace.
- **Factory run held as `workspace_uncertain` after skill materialization** — `materializeSkills` failed (clone, pin mismatch, missing selected skill, or destination/symlink refusal). The supervisor releases the run non-retryable and starts no child. Fix the pack URL, pin, selected skills, or destination on the runner machine, then retry the held work from Managed work controls.
- **Managed provisioning refuses `projectSlug`** — the work's project slug is not a safe directory component. No child was started; the control plane must send a slug that is a single path segment.
- **Agent exits cleanly but the issue never completes** — completion is the agent's job (`complete_issue` with its PR links). The runner deliberately does not infer it; check the agent's own MCP configuration if it did not report back.

## See also

- [README](../README.md#agent-runner) — env variable table and limits at a glance
- [MCP](mcp.md) — tokens and client configuration for the spawned agent
- [Configuration](configuration.md) — server variables (the runner reads none of them)
- [Architecture](architecture.md) — where the runner sits in the system
