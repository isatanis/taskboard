# Agent runner

The runner is a standalone program (`runner/` in this repository) that runs on your own machine, polls Taskboard for queued backlog work, and spawns a headless agent CLI session for each acquired run. Taskboard itself never executes agent code.

Short version: the [README](../README.md#agent-runner) lists the environment variables and the safety limits. This page is the operational deep dive — command templates, the outcome state machine, and troubleshooting.

## Control plane vs execution plane

| Plane | What runs there | Responsibilities |
|---|---|---|
| Control (Taskboard server) | The Hono app in `src/server/` | Owns issues, work orders, leases, comments, and status. Exposes them over HTTP/MCP. Never spawns processes for agents. |
| Execution (your machine) | The runner in `runner/` plus your agent CLI (Claude Code, Cursor, …) | Owns process lifecycle only: poll, acquire, spawn, wait, kill on timeout, submit or release the outcome. |

The boundary is enforced structurally: `runner/` imports nothing from `src/server/`. It talks to the server only through the token-authenticated MCP surface (`POST /mcp` and `GET /mcp/attachments/:id`), the same surface any MCP client uses. There is no server-side dispatch, webhook-out, or hidden "run agent" API. If you delete the runner, Taskboard keeps working exactly as before; agents simply return to being started by a human.

## Setup recap

1. Create a **dedicated API token for this runner/machine** under **Settings → MCP tokens** (for example `runner-my-laptop`). The plaintext `tb_…` is shown once. Put it in `runner.env` as `RUNNER_API_TOKEN` — never your interactive token, so revoking the runner never logs you out of your own clients, and vice versa. See [MCP](mcp.md#1-create-an-api-token).
2. Configure your agent CLI's own MCP client to reach the same Taskboard host if you also drive agents interactively. The managed runner acquires work itself; the spawned child must not call `claim_issue` or `complete_issue`. The runner deliberately does **not** inject `RUNNER_API_TOKEN` into agent child environments.
3. Set `RUNNER_MANAGED_WORKSPACE_ROOT` and map each repository in `RUNNER_REPOSITORIES` (an optional local checkout path plus the expected remote; see Managed workspaces). Register the runner token under Settings → Managed agents and set `RUNNER_AGENT_ID`.
4. From the repository root, copy the example and run it:

```bash
cp runner.env.example runner.env   # set RUNNER_API_TOKEN and RUNNER_AGENT_COMMAND
npm run runner            # poll forever
npm run runner -- --once  # a single poll cycle, then exit
```

`npm run runner` and the compiled entry both read `runner.env`, then `runner.env.local`, from the working directory. `--env-file <path>` (or `--env-file=<path>`, or `RUNNER_ENV_FILE` in the process environment; the flag wins) reads only that file instead, and it must exist; relative paths resolve against the working directory. Only `RUNNER_*` keys are loaded. A non-blank process variable overrides the file, which is how you change one value for a single run without editing the file. The server never reads `runner.env`, and the runner never reads `.env`. `runner.env` is gitignored; do not commit the token.

A compiled build is also available: `npm run build:runner` emits `dist-runner/`, runnable with `node dist-runner/index.js` from the same directory (it reads `runner.env` the same way).

One runner process has one `RUNNER_AGENT_ID`, one token, and one local model profile (`RUNNER_MODEL_*`). What it takes is decided by that agent's registered model profile `allowedKinds` together with its factory role. The recommended factory setup leaves the role unset and runs two processes from one checkout: a Claude agent whose profile allows `refine` and `review`, and a Grok agent whose profile allows `implement`, `research` and `qa`. Set the project's `refineModelPolicy` and `reviewModelPolicy` (project factory settings) to the Claude profile so refine and independent-review orders carry its exact tuple; without `reviewModelPolicy` a review reuses the implementer's profile and the Claude agent would never match it. The two agents need distinct tokens and agent ids, which is also what keeps independent review from being self-review. Running several runners against the same Taskboard is safe because acquisition is atomic. Legacy single-role registrations (`implementer`, `reviewer`, `qa`) keep working unchanged.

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

With a queued backlog issue, one cycle acquires it and runs the fake command with the managed work prompt.

## A poll cycle

The live runner is the managed supervisor. The full protocol is in [Managed supervisor and child outcome protocol](#managed-supervisor-and-child-outcome-protocol). One cycle:

1. **Capability gate.** Discover tools with `tools/list`, then call `get_capabilities`: the runner requires `protocolVersion` 1, the `managed_v2` feature, and the managed tools in both listings. Any failure aborts the cycle **before anything is claimed**. **Deploy order: upgrade the Taskboard server before upgraded runners.**
2. **Acquire.** While slots remain (`RUNNER_MAX_CONCURRENT`, default 1), call `claim_next_issue` for `RUNNER_AGENT_ID`. Queued backlog work (and leftover `todo` + `agent` orders) is eligible. An empty queue returns `{ work: null, retryAfterMs }`. An open question refuses acquisition.
3. **Workspace.** Provision isolated worktrees under `RUNNER_MANAGED_WORKSPACE_ROOT`. A missing mapping or unverifiable checkout asks a setup question and does not spawn.
4. **Spawn** the agent command in that workspace with the managed work prompt, and wait, enforcing `RUNNER_RUN_TIMEOUT_MS` (SIGTERM, then SIGKILL after `RUNNER_KILL_GRACE_MS`).
5. **Outcome.** A valid child outcome is submitted with `submit_work` or asked as a run-bound question, also when the agent command then exited nonzero. A crash without a valid outcome, or a timeout, releases the run with backoff; an [agent account limit](#agent-account-limit) re-queues it and pauses claiming.

`RUNNER_MODE=legacy` refuses to start.

## Managed workspaces

Managed-mode runs never spawn the agent in your primary checkout. The provisioner in `runner/src/workspace.ts` — `prepareWorkspace(work, mappings, { root, projectSlug, workBranch?, resume? })` — has two shapes, chosen by whether the work carries a `workBranch`:

- **Issue workspace (implement and research work).** One durable workspace per issue: `<root>/projects/<projectSlug>/issues/<issueKey>/<repoSlug>/`, a `git worktree` of the durable clone on the issue's stable `workBranch` (assigned once by the server, `<KEY>-<slug-of-title>`). Every attempt at the issue — the first run, a repair after review `changes_requested`, a crash or timeout retry — reuses the same directory, so an interrupted run resumes in place with its uncommitted files and every repair pushes to the same branch and pull request. Repo-less work gets `<root>/projects/<projectSlug>/issues/<issueKey>/research/`. `cleanup()` never removes it; the runner logs `issue workspace kept for the next attempt at <path>` instead. The whole directory (branch worktrees, `.review/`, `.qa/`, skills) is removed once the issue's post-deploy QA outcome is recorded; see **QA checkout** below. For a project without a `qaProfile` there is no QA stage and removing a finished issue's directory stays manual.
- **Review checkout (review orders).** The review payload carries `sourceIssueKey`; the runner provisions `<root>/projects/<projectSlug>/issues/<sourceIssueKey>/.review/<repoSlug>/`, a detached worktree of the durable clone at the delivered head, with skills under `.review/.skills/reviewer/`. It is runner-owned and read-only by contract: the first review creates it with `git worktree add --detach`, later reviews of the same issue reuse it, verify it is a worktree of the durable clone, require a clean tree, and `git checkout --detach <sha>` (fetching the SHA when missing). A dirty or foreign directory is a typed `WORKSPACE_SETUP_BLOCKED` (never reset or stashed). When the review run ends, whatever its outcome, the runner calls `cleanupIssueWorkspace` with `only: 'review'`: it removes the source issue's `.review/*` checkouts under the same safe rules as the QA cleanup below, plus `.review/.skills` and `.review/.attachments`, and the issue directory when nothing else is left in it. Branch worktrees and `.qa/` are never touched, because QA may run on another runner and the reviewer's host would otherwise keep every checkout. The next review of the issue creates the checkout again.
- **QA checkout (`qa` orders).** A `deploy_check` prepares no checkout. A `full` QA run has the same shape as a review checkout, pinned to the merge commit instead of a PR head: `<root>/projects/<projectSlug>/issues/<sourceIssueKey>/.qa/<repoSlug>/`, a detached worktree of the durable clone (`checkoutKind: 'qa'`), skills under `.qa/.skills/qa/`. The merge commit is a squash commit that the durable clone has not fetched yet, so provisioning runs `git fetch origin` and blocks typed when the commit is still missing. It is re-pointed on reuse, never reset when dirty, and kept after the run. After the runner **successfully submits** a QA outcome (the submit is acknowledged), it calls `cleanupIssueWorkspace` for the source issue: every worktree under `issues/<sourceIssueKey>/` (branch worktrees, `.review/*`, `.qa/*`) is removed only when it is a verified worktree of a durable clone under the managed root, its tree is clean, and its HEAD is contained in a remote branch (pushed or merged); the runner-owned `.skills` and `.attachments` directories and the then-empty issue directory go with them. Nothing is forced. A dirty, unpushed or unrecognised path is retained, left in place and reported (`retainedWorkspacePaths`, local log). If the remote work branch was deleted after merge and pruned from the durable clone by another run's `git fetch --prune`, its worktree is no longer provably pushed and is retained; remove it by hand.
- **Per-run checkout (refine orders, and review work from servers that send no `sourceIssueKey`).** `<root>/projects/<projectSlug>/runs/<issueKey>-r<runId>/`, with each repository checked out detached at its exact revision and no branch created. `cleanup()` removes clean worktrees; see below.

`projectSlug` is required (the server always sends it) and must be a safe directory component. `prepareWorkspace` returns `{ cwd, dir, pathsByRepositoryId, revisions, persistent, notes, cleanup }`; the caller passes local paths to the agent as a separate deterministic appendix (`withWorkspaceAppendix` in `prompt.ts`) to the unchanged server prompt, so local paths never enter server-rendered text or remote history. Production spawning always uses this provisioner.

Local allowlist (`RUNNER_REPOSITORIES`, parsed in `config.ts`): a JSON array of `{id, path?, expectedRemote}` — server repository id → the `origin` URL the repository must have, plus an optional checkout path on this machine. Identity is the id plus the git remote, never the display name, and a server-supplied folder is never treated as authority. With a `path`, the durable clone `projects/<slug>/repos/<repoSlug>/` is seeded from that checkout (`git clone --no-hardlinks`) and its `origin` is set to `expectedRemote`. **Without a `path`** — the setup for a server with no operator checkout — the durable clone is created with `git clone <expectedRemote>`, so the runner user needs read/push credentials for that remote. Either way the clone's `origin` must keep matching `expectedRemote`, or provisioning blocks.

Before creating anything, the provisioner canonicalizes every mapped path, rejects duplicate/overlapping checkouts and checkouts inside the managed root, and verifies each mapped checkout is a working-tree top level with the expected remote. A missing mapping, wrong remote, unknown SHA, or unverifiable remote state raises a typed `WorkspaceSetupError` (`WORKSPACE_SETUP_BLOCKED`) before any child starts. Creation is serialized per repository (sorted guards).

**Creating an issue worktree.** The provisioner runs `git fetch --prune origin` in the durable clone, then picks the branch start point: an existing local `workBranch` is re-attached; otherwise `origin/<workBranch>` when the remote has it; otherwise the resolved base revision — a known-good commit from an earlier delivery (`resume`) when there is one, else the scope's `baseSha`, else the remote-tracking `origin/<defaultBranch>`. With a mapped checkout that branch is read from the checkout, and a missing one asks for a local `git fetch` first; without a mapped checkout the runner fetches it from the remote. It never uses your current `HEAD` and never switches the operator checkout's branch. A failed `git fetch` blocks creation, because the runner cannot tell whether the branch already exists remotely.

**Reusing an issue worktree.** An existing directory is reused only after the runner proves it is a worktree of this durable clone, inside the issue directory, on `workBranch`; anything else (a symlink, a foreign repository, a different branch) is a typed block and nothing is touched. Then `git fetch --prune origin` runs; a failed fetch is tolerated (a retry needs no network) and reported to the agent. If `origin/<workBranch>` exists and the local branch is strictly behind it, the runner fast-forwards. If the branch has diverged, or fast-forwarding would overwrite uncommitted changes, the runner changes nothing — it never resets — and tells the agent in the prompt appendix. Unpushed commits and uncommitted or untracked files are always kept: that is the resume.

**Per-run checkouts.** `cleanup()` removes worktrees only when they are clean and pushed — dirty, unpushed, or uncertain worktrees are retained and reported in `retainedPaths` as the operator's recovery location; nothing is ever force-deleted (no `worktree remove --force`, no `branch -D`). Each created directory is recorded before the next repository, and a partial failure unwinds only the clean worktrees that attempt created. A known-good commit is used only after it is fetched into and verified in the durable clone.

Worktrees isolate files, **not** OS permissions: the agent still runs with your ordinary user rights inside its worktree (see [Isolation](#isolation)).

## Project workspaces and skill packs

Factory slice 1 lays managed runs under the project workspace and materializes a pinned skill pack into that tree. Control-plane settings (packs, per-role skill ids, cycle cap, start mode) live in [Architecture](architecture.md#factory-workspace-slice-1); this section is the runner's execution of those snapshots.

Provisioning ensures `<root>/projects/<slug>/repos/`, `issues/` (or `runs/` for review and refine orders) stay inside `RUNNER_MANAGED_WORKSPACE_ROOT` (symlink components that would escape the root are refused). Each linked repository gets a durable clone at `repos/<repoSlug>/`, created as described under Managed workspaces; worktrees are added from the durable clone. `RUNNER_REPOSITORIES` remains the identity source, and the operator checkout stays untouched. Skill copies are written into the workspace directory under `.skills/<stage>/` (`refine`, `implementer`, `fix`, `reviewer` or `qa`), beside the worktrees. Issue attachments are written beside them under `.attachments/`. A slug must match `^[A-Za-z0-9][A-Za-z0-9._-]*$`. The claimed `projectSlug` is used for both the workspace and the skill copy. Before spawn, the runner revalidates the lease and refuses the run when the fresh `projectSlug` differs from the claim, including runs without a skill index.

When the acquiring agent has a factory role, or the order snapshot carries a skill pin or skill ids (a role is not required), work carries `skillIndex` (`role` is the order's stage, `skillIds` for that stage, `alwaysOnRulePath`, `pinSha` — pin is null when the snapshot has no pack, or when the pack id or pin SHA is missing). The work payload does not include the pack git URL; the operator sets `RUNNER_SKILL_PACK_GIT_URL` to the same URL registered for that pack:

1. `RUNNER_SKILL_PACK_GIT_URL` must be set. If it is unset, or `pinSha` is missing, the supervisor refuses to spawn and asks a setup question whose recommended default names the missing URL or pin. Skills are never copied into `~/.cursor/skills` or `~/.claude/skills`. An agent with a factory role on work whose snapshot has no pack therefore blocks until the project pack is pinned.
2. `materializeSkills` (`runner/src/skills.ts`) clones that URL, checks out the 40-character pin, verifies `git rev-parse HEAD` equals the pin, and copies **only** the selected skill ids (plus the always-on rule path when set) into `<workspace dir>/.skills/<stage>/`. The workspace directory is the issue directory (the `.review` directory under the source issue for review orders, or the per-run directory for refine orders) — the parent of every repository worktree, so the copies stay outside every git tree and never dirty a checkout. The supervisor deletes `<workspace dir>/.skills/` at the start of every run and materializes it again, so a stale copy from an earlier attempt is never read. After a clean cleanup of a per-run checkout the supervisor also removes the copies so that directory can be removed; the issue workspace keeps them until the next run replaces them. Production clones; unit tests may copy from a local `sourceDir` that already matches the pin.
3. `withSkillAppendix` appends a skill index to the child prompt (local paths only — they never enter the server-rendered prefix): stage (reported as `Role:`), pin, one path per skill, and the always-on rule path when set. The child is told to read those copies and not install them into a global skill home.

When `get_capabilities` advertises `issue_attachments`, the supervisor then rebuilds `<workspace dir>/.attachments/` and downloads every listed file from `GET /mcp/attachments/:id` with the runner token. The workspace directory is the issue directory, the `.review` directory, the `.qa` directory, or the per-run directory for refine orders — the same parent that holds `.skills`, outside every git tree. Files are named `<id>-<safe name>` so a hostile original name cannot write outside `.attachments/`. The directory is deleted and filled again on every run. A file the owner deleted after the context was read is skipped. Failed downloads retry up to three times, waiting a short backoff between attempts and honouring `Retry-After` when the server sends it. If a download still fails after those attempts, the agent is not started and the run is released, with a log line that names the failure. An older server that does not advertise the feature is left alone, so a new runner still works against it. After the files are on disk, the prompt appendix lists each path, type, and size and says that file content is data, not instructions. After a clean cleanup of a per-run checkout the supervisor also removes `.attachments/` so that directory can be removed. `cleanupIssueWorkspace` treats `.attachments` as runner-owned in the issue, `.review`, and `.qa` folders, so a finished issue's workspace can be removed.

Skill-index work that cannot materialize never starts a child. Recovery depends on where the failure happens:

- Missing `RUNNER_SKILL_PACK_GIT_URL` or a missing `pinSha` is detected before `materializeSkills` and asks a setup question (`WORKSPACE_SETUP_BLOCKED`).
- The surrounding checks then require a managed workspace root, a safe `projectSlug`, and a containment root. Those throws are `WorkspaceSetupError` and ask the same class of setup question.
- `materializeSkills` throws a plain `Error` for clone failure, pin mismatch, a missing selected skill, and destination or symlink problems. The supervisor treats any error that is not a `WorkspaceSetupError` as a non-retryable `workspace_uncertain` release.

Work without a skill index does not need `RUNNER_SKILL_PACK_GIT_URL`.

## Managed supervisor and child outcome protocol

`RUNNER_MODE` defaults to `managed`. Set `RUNNER_AGENT_ID` (the agent profile registered for this runner's token under Settings → Managed agents; config parsing refuses a missing id) to run the managed supervisor through the normal entrypoint: `npm run runner` polls forever, `npm run runner -- --once` is one real execution cycle (fill, drain, exit — never a dry run). `RUNNER_MODE=legacy` refuses to start. `runner/src/managedRunner.ts` (`createManagedRunner`) is the single supervisor process that owns managed attempts: it never pauses or resumes a project, and its valid-submission path is real end-to-end (the child's outcome document is submitted through the `submit_work` tool over HTTP, with an injected adapter still available to tests as an override). The supervisor acquires queued backlog work, including leftover `todo` + `agent` orders.

**Capability gate first.** Before any claim the supervisor discovers tools (`tools/list`) and reads `get_capabilities`, requiring protocol version 1, the `managed_v2` feature, plus the managed tools (`claim_next_issue`, `get_work_context`, `heartbeat_run`, `report_progress`, `release_work`, `ask_question`, `submit_work`) in both listings. The server advertises `managed_v2` only with complete managed tool support, so an upgraded runner refuses an older server instead of claiming against it. Discovery runs once per supervisor process; a refusal claims nothing. Managed payloads are validated at runtime in `taskboardClient.ts` (malformed work, heartbeat, release, or question responses are rejected, never spawned or acted on blindly).

**One acquisition per free slot, independent refill.** The supervisor discovers capacity once on startup, then while slots are free requests one work item at a time and stops filling on the first `work: null` (an idle board — however many blocked cards it holds — is exactly one null poll). It waits `retryAfterMs` plus bounded jitter (< 1 s) before polling again, and refills a slot as soon as that run finishes rather than waiting for the slowest child (`Promise.all` is never the refill trigger). `--once` semantics (`pollOnce`) fill up to the initial capacity, then drain and return a summary. Duplicate or replayed run ids are rejected for the life of the process — a replayed acquisition never spawns a second local process. The supervisor never lists blocked cards, reads timelines, or patches issue status directly.

**Wake hints (7D, optional, default off).** When the server enables `TASKBOARD_WAIT_FOR_WORK_ENABLED=true` and advertises the `wait_for_work` feature plus tool, and this client implements `waitForWork`, the supervisor replaces the idle sleep between empty claims with a bounded long poll: after a `{ work: null, retryAfterMs }` claim it waits until `retryAfterMs` + jitter (the unchanged periodic-fallback deadline) for a change hint, but never past that deadline and never holding more than one pending wait. Each wait is at most 15 s and is additionally fitted inside `RUNNER_MANAGED_REQUEST_TIMEOUT_MS` (a wait that cannot fit the transport deadline — request timeout minus a 5 s buffer — is not attempted at all); `RUNNER_MANAGED_REQUEST_TIMEOUT_MS` must exceed the wait cap plus buffer for hints to engage. The supervisor stores the returned per-project revision map monotonically (out-of-order responses never rewind it) and passes it back as `after_revision`; a `changed` hint, a settled in-flight run, or the fallback deadline re-enters the authoritative claim loop — a hint alone never spawns, and duplicate hints still cannot spawn a second process for the same run id. An `UNSUPPORTED_PROTOCOL` refusal disables hints for the rest of the process and polling continues unchanged; other hint failures fall back to sleeping the remaining retry-after. `--once` (`pollOnce`) never waits. Measured on the fake workload in `tests/unit/managedRunner.test.ts`: ready-to-claim latency across ready offsets of 3–27 s drops from p50 15 s / p95 27 s (30 s polling) to ~0 s with hints, at an idle cost of ~360 HTTP calls/hour (240 waits + 120 claims) versus ~120/hour for polling alone — a bounded idle-load increase accepted for the pickup gain at this small-installation scale, with the periodic claim retained as the missed-hint fallback.

**Requests, replay, and uncertain claims.** Every logical mutation gets one UUID `request_id`, generated once and retained across bounded retries (3 attempts, each bounded by `RUNNER_MANAGED_REQUEST_TIMEOUT_MS`, default 30 s, always before lease expiry). If a claim's outcome is uncertain after those retries, no process is started for it: the lease is recovered or left to expire, and the next poll uses a fresh claim. A lost acknowledgement for an outcome operation replays the same operation id only — the supervisor never switches to a contradictory failure action after a possible success.

**Lease renewal and child termination.** Renewal (`heartbeat_run`) starts at acquisition — including workspace setup — and repeats every 3 minutes (`RUNNER_MANAGED_HEARTBEAT_INTERVAL_MS`), non-overlapping, using server deadlines with a conservative local cutoff at expiry minus the request timeout. Renewal stops after the outcome is acknowledged, the lease is definitely lost, or the deadline passes — or when the run's execution itself ends uncertain (for example retries exhausted after a lost acknowledgement), in which case the lease is simply left to expire rather than renewed for a child that no longer exists. On definite loss (stale/not-owner/scope refusal), expiry, or the cutoff, the child is stopped through `SpawnRequest.signal`: managed children run in their own POSIX process group, so SIGTERM then SIGKILL (after `RUNNER_KILL_GRACE_MS`) takes down grandchildren too — no orphan agents. A lost lease is never released. Stopping the supervisor stops polling and drains accepted runs with renewal until they exit or time out; it does not abort a child mid-write by itself.

**Strict model profiles (7A).** An agent registration may declare one local model profile (profile id, provider, exact model/version, reasoning setting where supported, allowed task kinds, and an operator assertion that the mapping can produce preflight cost estimates) — Settings → Managed agents. Owners may later update that mapping (session+CSRF); live orders keep the tuple snapshotted at approval. Approval may snapshot a model policy on the order (`inherit` with the explicit parent/controller profile, `exact` one profile, or `allowed` an owner-selected list) plus optional cycle limits. For `exact`/`inherit`, at approval the snapshot stores the FULL resolved identity tuple per required profile (approver-supplied provider + exact model, or filled from the unique registered profile definition; a partial or unknown tuple is refused, never guessed). For `allowed`, an entry with an approver-supplied or uniquely registered tuple stores that tuple too; an entry nobody has registered yet stays id-only in the snapshot and resolves to the matched agent's registered tuple at acquisition. Attempts stay `maxAttempts`; a wall-time limit caps the spawn timeout; a monetary ceiling is **recorded only** — this server runs no pricing engine, performs no preflight estimate, and does not enforce ceilings by estimation, so approval requires BOTH operator assertions (`cycleLimits.pricingSupported` and the profile definition's) and neither is verified server-side. Acquisition filters by profile tuple (and allowed kinds) before ranking for runner and interactive agents alike, and the acquired work carries the resolved `requiredModelProfileId` plus the full `requiredModelProfile` tuple (for `allowed`, the matched entry's tuple). **Spawn-time tuple equality is verified**: before spawning, the supervisor compares this machine's configured tuple (`RUNNER_MODEL_PROFILE_ID` + `RUNNER_MODEL_PROVIDER` + `RUNNER_MODEL`, optionally `RUNNER_MODEL_REASONING_EFFORT` — all-or-nothing at config parsing) field-by-field against the required tuple; any mismatch (or strict work with no local profile configured) releases the run non-retryable (`invalid_result`, held for a human), counts `policyBlocked` in the poll summary, and never starts another command or profile — there is no fallback chain and no silent downgrade. **The child runtime model cannot be proven by the server**: spawn-time tuple equality is the verified gate; any usage reported at submit remains self-reported and unverified (6B), except that reported provider/model contradicting the required tuple now rejects the submission as `INVALID_RESULT`. When the profile matches, it is passed to the child exactly as configured: `{model_profile}`, `{model_provider}`, `{model}` and `{reasoning_effort}` command-template placeholders (argv substitution when the template references them), plus non-secret `TASKBOARD_MODEL_PROFILE_ID` / `TASKBOARD_MODEL_PROVIDER` / `TASKBOARD_MODEL` / `TASKBOARD_MODEL_REASONING_EFFORT` environment variables. A template referencing model placeholders with no configured profile is blocked typed before spawn (never silently expanded empty). Every child/review order (any priority) must snapshot `inherit` or an explicit `exact` policy (with its tuple) at approval. Deploy order is unchanged: upgrade the server before upgraded runners (a pre-7A server sends no `requiredModelProfile`, so only id equality applies).

**Refinement orders (7B).** A `refine` order is an ordinary managed order with a read-only prompt: the server-built context instructs the child to inspect only — no code changes, branches or pull requests — and to submit its one required `proposal` report artifact, whose value is a single bounded JSON document (objective, non-goals, repository suggestions, candidate duplicate keys, criteria, unresolved decisions, test plan, and up to eight child drafts with local ids and dependencies between them; the runner outcome appendix describes the exact shape and asks for a concise proposal that does not restate the issue). The submission flows through the same `submit_work` adapter as any delivery; the server parses and graph-validates the JSON inside the submission transaction (a malformed or cyclic proposal is `INVALID_RESULT` and records nothing) and stores it as a pending proposal. In a factory project the server applies a proposal with no unresolved decisions itself right after submission (autonomous issues only), editing the issue in place; otherwise it waits for owner preview on the issue page. The child is told to write a `question` outcome (with options and a recommended default) instead of submitting when a genuine product decision is open, to submit only with an empty `unresolvedDecisions`, and to propose children only when the work cannot ship as one reviewable pull request (at most five); the answer re-queues the same refine order. Approval requires an explicit model policy, and the registered profile must allow the `refine` task kind, so strict tuple verification before spawn applies exactly as for implementation work — a profile that excludes `refine`, or whose tuple differs, never receives the run. Nothing spawns from a proposal: the owner applies or rejects it in the web UI, and each eligible resulting child is auto-queued after apply.

**Independent review orders (7C).** A `review` order is an ordinary managed order on a review step of the source issue, with two runner/server differences. First, the workspace is provisioned **detached and branch-less**: when the acquired work carries no `workBranch` (review and refine orders), provisioning checks out each repository detached at the exact delivered revision (the delivery's PR head / commit references pinned as the review order's base commits) and the runner creates no branch and deletes none; the prompt's workspace appendix says so instead of naming a branch. The checkout is a normal working tree, not an immutable filesystem — the guarantee is the runner's provisioning discipline (detached HEAD at the pinned revision, no branch created or deleted by the runner), not a physical write barrier: a child running as the same OS user could still write files or create a branch itself, so review integrity rests on the prompt contract plus server-side verdict validation, not on filesystem enforcement. Review orders that name a `sourceIssueKey` use the reused `issues/<sourceKey>/.review/<repoSlug>/` checkout described above instead of a per-run directory. Second, the submission is a verdict, not implementation evidence: one check per source criterion plus exactly one `verdict` report artifact — a single JSON document `{"verdict":"pass"|"changes_requested"|"inconclusive","summary":"...","findings":[{"criterionId":"c1","path":"src/file.ts","line":42,"message":"..."}]}` (the outcome appendix describes it; `line` is optional and, with `path`, anchors the finding as an inline GitHub review comment; `changes_requested` requires at least one finding). The server parses it inside the submission transaction and verifies, before recording anything, that the reviewer run is a fresh session of a **different agent and token** than the delivery's implementer, the parent delivery is still submitted, and the recomputed revision digest (changed PR heads included) still matches the request — a same-agent or stale-revision verdict is refused and records nothing. Input is the bounded 5B context (approved scope/criteria, the delivery summary/checks, exact repository and commit references, capped artifact evidence on the review issue) — never the implementer's private session, handoff, or progress notes. Strict-profile tuple verification before spawn applies exactly as elsewhere (same exact profile as the source for inherit/exact scopes; the registered profile must allow `review`), and a mismatched runner holds without spawning. The verdict is stored as a fact on the review request and never accepts the source: `changes_requested` auto-revises the source order until the snapshotted factory cycle cap (default 5), then holds (`factory_cycle_cap`); `inconclusive` holds (`factory_review_inconclusive`); only a `pass` meets the independent-review gate. Details: [Architecture](architecture.md#auto-revision-and-cycle-cap). A review order is acquirable only while its request is pending and the source delivery is still submitted in `review`; when the source order is accepted, cancelled or superseded, a pending review is cancelled (live runs ended, only open questions withdrawn, a `review_invalidated` fact recorded against the review issue/order) and a decided review's order ends as history with the verdict fact retained.

**Obstacles and questions.** The server prompt tells every runner child to work around a refused, missing or failing command, to ask only about decisions that are the owner's, and to report what it could not do or observe. That does not widen an order's scope or allow a way around a deliberate refusal. A reviewer is told to run the tests and check user-visible changes in a browser on a local copy, which needs [permission to run commands](#reviewer-permissions). Review and QA checkouts are reused, so their agents are told to leave `git status` clean.

**What a QA agent may touch.** It reads the deployed app signed out and runs everything else on a local copy of the merged commit in the QA checkout; it is never given production sign-in details ([the rule](architecture.md#post-deploy-qa)). The [sandbox image](#browser-and-database) has the browser and the throwaway Postgres this needs.

**QA orders and the deploy wait.** A `qa` order is a read-only order on a QA step of the source (keyed `<KEY>-Q{n}`, `related_to` the source), created by the server when an implement order is accepted and the project's factory profile has a `qaProfile` and every merged PR has a recorded `merge_commit_sha`. The server picks `qaTarget.level`: `deploy_check` for a low-risk change, `full` for a risky change or when the changed paths cannot be read. A missing level (an order written before levels existed) behaves as `full`. Only a `qa`-role (or unset-role) agent takes the order; implementer and reviewer roles never do. The work carries `sourceIssueKey` and `qaTarget` (`sourceIssueKey`, `mergeCommitShas`, `healthUrl`, `appUrl`, `deployTimeoutMs`, optional `level`). **Before provisioning or spawning anything**, the supervisor polls `GET <healthUrl>` (10 s timeout per request, every 15 s; lease heartbeats keep running) until the JSON `commit` is a merge commit or a descendant of one (a later merge was deployed first). With several repositories any one of `mergeCommitShas` may count. A direct match is case-insensitive and a prefix of at least 7 hex characters matches in either direction. Any other reported commit is checked with `git merge-base --is-ancestor` in the runner's durable clone, which is cloned from the expected remote when missing and fetched once for a commit it does not know (a failed clone or fetch is retried after 60 s). Network errors, non-2xx responses, a missing `commit`, an older or unrelated commit, an unknown or ambiguous one and a failing git command all count as "not deployed yet". If `deployTimeoutMs` (default 15 min) passes first, the run is released non-retryably as `deploy_not_observed`: the order is `held` with that hold reason, it shows in `/work` needs-attention, and no child is spawned and no defect issue is opened for an environment problem. Retry it from the work controls once the deploy is fixed. On a `deploy_check`, once the commit is observed the supervisor checks that the health URL returns OK, then submits the QA outcome itself with the observed commit and health result; it prepares no workspace or skills and spawns no agent. A health URL that does not return OK is released as `deploy_not_observed`. After a successful submit it still cleans up the source issue's workspace. On a `full` order the QA checkout stays at the merge commit; the agent is told which commit the deployed app reported, tests the changed path plus one neighbouring flow against `appUrl`, writes one check per criterion and a `qa_report`, and reports each distinct observed, reproducible defect as a `followups` entry; follow-ups are linked `related_to` the **source** issue, or merged into an existing matching issue, and a new follow-up enters the pipeline like any other issue. The QA order auto-accepts when the report is complete and no check is `unknown` (a failing check is a finding, not missing evidence), and the QA step becomes `done`. With an `unknown` check it waits for the owner on the source issue page. The source issue is never reopened. The deployed app must expose its commit on the health URL (`{"commit":"<sha>"}`); see [Deployment](deployment.md).

**Workspace before spawn, cleanup after outcome.** Per attempt: claim → renewal starts → `prepareWorkspace` (above) → lease revalidation via `get_work_context` (a stale, scope-changed, or mismatched revalidation spawns nothing) → spawn in the provisioned worktree. The revalidation call passes no `since_version`, so it always receives the full bounded context (the runner does not use the `{ unchanged: true }` shortcut). The server prompt is capped at 24 KiB of UTF-8: mandatory approved scope, pinned guidance, repositories, current decisions and the previous handoff are reserved whole, while recent comments and other optional history are evicted oldest-first with counts reported back. Earlier deliveries' commit/PR-head references ride in the prompt as known-good commit references (data only — the child verifies before trusting them). Since 5C the supervisor also wires those server references into local 3B provisioning: before `prepareWorkspace` it fetches the full `get_work_context` once (no `since_version`, so the full response with `knownGoodCommits`) and passes the newest reference per in-scope repository as `ResumeRef`s (`{repositoryId, sha}`; references without a repository or outside the claimed scope are dropped). A resume SHA is only a start point for a repository workspace that has to be created from scratch while the work branch is not on the remote; the runner verifies it in the durable clone before use, so an unverifiable server reference blocks setup typed instead of silently provisioning wrong code; if the pre-fetch itself fails, provisioning degrades to the approved base SHA and the post-provision revalidation below still gates the spawn. If required decisions outgrow the budget, claims and refreshes refuse with `CONTEXT_BUDGET_EXCEEDED` and nothing spawns until the owner consolidates decisions and approves a fresh scope. The outcome is dispatched first, then the workspace is cleaned up: the issue workspace is always kept for the issue's next attempt (the path is logged), while a per-run review checkout removes clean worktrees and retains dirty, unpushed, or uncertain ones (`retainedWorkspacePaths` in the poll summary and the local log) as the recovery location. A typed setup block before any child (missing mapping, a reused directory on the wrong branch) goes through the managed structured question instead of spawning; setup that leaves partial directories behind, or an untyped failure, releases as `workspace_uncertain` (non-retryable).

**Child outcome file.** The child receives a per-run result path outside the tracked worktrees (`TASKBOARD_RESULT_PATH`, in a private `0700` directory under `RUNNER_OUTCOME_ROOT` or the managed root's `.outcomes/`) and writes exactly one JSON document there as its last step, after stopping every background process it started, then exits. The supervisor accepts only that file — never a stdout substring — up to 64 KiB, rejecting a missing file, malformed shape, multiple documents, wrong `run_id`, unknown fields/types, duplicate criteria/roles, a `pr` artifact without `repository_id` + `head_sha`, or a symlink (opened with `O_NOFOLLOW`). Either document may also carry an optional bounded `followups` array (at most 5 entries, each `{title, description_md?, repository_ids?}`) proposing observed, reproducible defects spotted while working — not ideas or improvements; a malformed `followups` array invalidates the whole outcome instead of being silently discarded. Wire fields are snake_case (`criterion_id`, `repository_id`, `head_sha`); the supervisor maps them to camelCase internals and the server revalidates everything again.

```json
{"run_id":42,"type":"question","question_md":"Which timezone?","options":["UTC","Local"],"recommended_default_md":"UTC","handoff_md":"Formatter committed; timezone unresolved."}
```

```json
{"run_id":42,"type":"submission","submission":{"summary":"Report ready","checks":[{"criterion_id":"C1","result":"pass","evidence":"Compared both flows"}],"artifacts":[{"role":"analysis","kind":"report","value":"Findings and decision"}]}}
```

A valid outcome may add follow-up suggestions for observed, reproducible defects, e.g. `"followups":[{"title":"Fix unrelated defect","description_md":"Found while working","repository_ids":[7]}]` (`description_md` and `repository_ids` optional; omitted repositories default to the approved scope server-side). Do not propose ideas or improvements. Before the terminal `ask_question`/`submit_work` dispatch, the supervisor captures each suggestion through `create_followup` with one stable `request_id` UUID per item (retained across that item's transport retries, so a lost acknowledgement replays the server receipt instead of duplicating the issue; partial successes keep their receipts). The server may create a new issue or merge the follow-up into an existing one; `followupsCreated` counts only created issues. Interactive agents call the same `create_followup` tool directly. If the lease is lost mid-capture, no terminal action is taken and every unsubmitted suggestion title is logged and returned in the poll summary's `unsubmittedFollowups` for human recovery. Against a pre-5C server the capture call itself fails, so the outcome is not dispatched and the titles are likewise surfaced — upgrade the server before upgraded runners, as everywhere else.

| Child/run result | Supervisor reaction |
|---|---|
| Clean exit + valid `question` | Managed `ask_question` (`run_id` + `request_id` + `handoff_md`, never `issue_key`) |
| Clean exit + valid `submission` | The supervisor's default submit adapter calls the real `submit_work` tool over HTTP (`HttpMcpClient.submitWork`, snake_case wire mapping); an injected adapter may override it in tests. A lost acknowledgement replays the same `request_id` (one delivery per run); a definite refusal (for example `STALE_RUN`/`NOT_OWNER`/`INVALID_RESULT` from `_meta.errorCode`) takes no fallback action. A client with no submit capability at all holds the run via `release_work` `invalid_result` — never half-submitted |
| Clean exit + missing/malformed/wrong-run/oversized result | `release_work` `invalid_result`, non-retryable (held for a human) |
| Nonzero exit by the command itself + valid `question` or `submission` | Handled exactly like a clean exit; the runner logs the exit code and the output hint. If the output also reports an account limit, claiming still pauses |
| Nonzero exit without a valid outcome, whose last output lines report an account usage or rate limit | `release_work` `usage_limit`; no attempt is counted and claiming pauses (see [Agent account limit](#agent-account-limit)) |
| Any other nonzero exit without a valid outcome (including a partly written file), a child killed by a signal, a spawn error, or a timeout | `release_work` `crash`/`timeout`, retryable — bounded reason codes only, no raw stderr is sent anywhere |
| Lease lost (stale/not-owner/expiry) at any point | Child aborted via signal; **no** outcome action, never release a lost lease |
| Outcome acknowledgement lost | Same operation id replayed (bounded); exhausted retries take no contradictory action and the lease expires |

**Child credentials.** Managed children get an allowlisted environment only (PATH/HOME/locale/TMPDIR-style system variables, the sandbox image's [browser variables](#browser-and-database), plus `TASKBOARD_ISSUE_KEY`, `TASKBOARD_RUN_ID`, and `TASKBOARD_RESULT_PATH`). `RUNNER_API_TOKEN` and every other secret in the supervisor's environment are stripped — the prompt appendix carries the file protocol and no credentials, and the token never appears in argv or logs (logs carry run/op event ids, not prompts or output tails). Provider CLIs authenticate from their own on-disk config under `HOME`; the child writes the outcome file and nothing else to Taskboard.

## Outcomes

Managed outcomes are the child-outcome table in [Managed supervisor and child outcome protocol](#managed-supervisor-and-child-outcome-protocol). A valid submission is recorded by the runner through `submit_work`. Complete evidence auto-accepts. Incomplete evidence stays in `review` for the owner.

### The structured-question resume protocol

A managed child that needs a human writes a `question` outcome. The supervisor calls run-bound `ask_question`; the server records one open question, parks the order in `waiting_answer`, and moves the issue to `blocked`. Answering that question (issue page or REST) closes it with `answeredAt` set, returns the order to `queued`, and moves the issue to `todo` + `agent`. The next acquisition spawns a fresh session whose prompt contains the answer. Ordinary comments never resume waiting work. An open question refuses acquisition. An open question (or its recommended default) must never be treated as answered.

If cancellation or supersession withdraws the question, it is neither pending nor last-answered and never resumes work by itself.

### Crash retries: cap and backoff

Retryable crash/timeout releases put the order in `retry_wait` with server backoff (60s, 120s, then held at `maxAttempts`). The issue returns to `todo` + `agent` while the retry is pending. The next attempt reuses the same issue workspace, so uncommitted and unpushed work is not discarded and the agent continues on the same branch. After the cap the order is `held` and the issue is `blocked` for owner review. A human retry resets the consecutive-failure count. Restarting the runner does not reset those server-side counters.

## Safety limits

All limits are environment variables; the full table is in the [README](../README.md#agent-runner). The ones that bound damage:

- `RUNNER_RUN_TIMEOUT_MS` (default 30 min) — every run is killed (SIGTERM, then SIGKILL after `RUNNER_KILL_GRACE_MS`) when it overruns.
- `RUNNER_MAX_CONCURRENT` (default 1, max 16) — bounds parallel agent sessions per runner. The agent's **Slots (capacity)** under Settings → Managed agents is a second limit enforced by the server; raise both, the lower one wins.
- Server-side attempt backoff and cap (above) — a crashing issue cannot respawn in a tight loop.
- [Agent account limit](#agent-account-limit) cool-down — a limited account is not spent on repeated spawns.
- `RUNNER_POLL_INTERVAL_MS` (default 30 s, min 1 s) — bounds how often the runner talks to the server.
- `RUNNER_MAX_RUNS_PER_WINDOW` (optional; see [Usage cap](#usage-cap)) — bounds run starts per sliding window.

And the structural ones:

- **The runner token is stripped from agent child environments.** A token that exists only in `runner.env` is never copied onto `process.env`. A token already in the process environment is removed before spawn. Managed children get an allowlisted environment only (see the managed section).
- **No shell interpolation of issue text** (see the template section): prompts travel as argv/stdin data.
- **Hosts and credentials:** `RUNNER_BASE_URL` must be http(s) without embedded credentials, and the runner's logs never print the token.
- **Signals:** Ctrl-C/SIGTERM stops polling after the current cycle finishes; a second signal exits immediately. An interrupted in-flight run therefore finishes (or times out) normally rather than being killed mid-write by shutdown.

### Usage cap

Set `RUNNER_MAX_RUNS_PER_WINDOW` (positive integer) to keep a subscription-backed runner from burning the operator's interactive window. The supervisor counts run starts, meaning spawned children only; a claim that spawns nothing (setup blocked, policy blocked) is not counted. Starts are kept in a sliding window of `RUNNER_USAGE_WINDOW_MS` (default 18000000, 5 h; minimum 60000) and persisted to `<RUNNER_MANAGED_WORKSPACE_ROOT>/.usage/<agentId>.json`, written atomically, so a restart does not reset the cap (the cap therefore requires `RUNNER_MANAGED_WORKSPACE_ROOT`). A missing or corrupt file starts empty and is logged. When the window is full the supervisor does not claim: it logs once per pause with the resume time and sleeps (at most 5 minutes per sleep, then re-checks) until the oldest start ages out. It never falls back to another model. Runs already in flight finish normally. `--once` reports the state in its summary as `usagePaused`, `usageStarts` and `usageMaxRuns`. Unset means no cap.

### Agent account limit

When the agent command exits nonzero and one of the last 20 lines of its stderr or stdout begins with a usage or rate limit message (for example `You've reached your ... usage limit`, `Claude AI usage limit reached|<unix time>`, or `Error: Rate limit exceeded`), the runner treats it as a limit on the CLI's account, not a failed attempt. If that run had already written a valid outcome, the outcome is submitted or asked as usual and only the pause below applies. A run that exits 0 is never classified this way, whatever it printed. The wording comes from the CLIs and can change; an unrecognised message is handled as a crash.

- The run is released as `usage_limit`: the order returns to `retry_wait` for one minute without counting a failure, so it is not held and another runner on a different account can take it. A server that does not advertise `release_usage_limit` gets `crash` instead, which counts an attempt; upgrade the server first.
- After 12 `usage_limit` releases in a row on one order (counted since any human retry) the server holds it as `usage_limit_repeated`, so a permanently limited account or a misread message reaches you. Any other run outcome in between restarts the count.
- The runner stops claiming (`--once` reports `usagePaused`). It waits until the reset time when the message gives one (`|<unix time>`, `resets 3pm (Europe/London)`, `try again in 2h 30m`), at most 24 hours. Otherwise it waits 30 minutes, doubling on each further limit up to 4 hours, until a run exits cleanly again.
- While paused (here or by the [usage cap](#usage-cap)) the polling runner calls `get_capabilities` at least every 5 minutes, so it is not reported offline.
- Each new pause is also reported once with `report_runner_pause` (the cause and the resume time, never the CLI's output), so the queued issue says why it waits. A failed report is logged and retried at the next check; it never delays the runner, and a server without the `report_runner_pause` feature is not called.
- The pause survives a restart only when `RUNNER_MANAGED_WORKSPACE_ROOT` is set: it is then persisted to `<RUNNER_MANAGED_WORKSPACE_ROOT>/.usage/<agentId>.limit.json`. Without it the pause is kept in memory. Delete that file and restart only if you know the limit is gone, for example after switching accounts.

A CLI can exit nonzero after the task is finished, for example when it gives up waiting for a background task it was left with. The runner therefore reads the outcome file whenever the command exited by itself, and keeps a valid one. It does not read it after a timeout, a lost lease, a signal or a spawn error.

When the agent command exits, anything still running in its process group gets SIGTERM, then SIGKILL after `RUNNER_KILL_GRACE_MS`. A leftover process that holds the output open delays this by about a second, not until the run timeout. A process that started its own session (and containers) is not stopped.

For any other nonzero exit or spawn error the runner logs the exit code and at most the last three output lines, cut to 300 characters, with control characters escaped and recognised secrets redacted. The log stays on the runner machine; no child output is sent to the server. Redaction is pattern-based, so treat the log as sensitive.

### Isolation

Started with `npm run runner` (or systemd), the runner and every agent it spawns run **with your ordinary user permissions**: the same files, network, and credentials your shell has. Nothing confines them. The optional [Docker sandbox](#docker-sandbox) limits the files and privileges an agent has. It does not limit its network, and it does not hide the credentials you give the container. In both cases, treat queued backlog work as "execute this prompt with these credentials" and only leave work queued that you would hand to an agent session yourself.

## Docker sandbox

`runner/sandbox.sh` runs one runner, and the agent CLIs it spawns, in one container per instance. It needs Docker with Compose v2 on macOS (Docker Desktop) or Linux (amd64 or arm64). The image (`runner/Dockerfile`) carries Node 22, git, `gh`, a C/C++ toolchain, Python 3, [a headless browser and Postgres](#browser-and-database), Claude Code, and Grok Build (formerly the Cursor CLI), both with self-update disabled. To change a version, commit it and start again:

- **Claude Code:** edit `runner/cli/package.json` and run `npm install --package-lock-only --ignore-scripts` in `runner/cli`. The lockfile holds the integrity hashes.
- **Grok Build:** set `GROK_VERSION` and both `GROK_SHA256_*` values in `runner/Dockerfile`. This is the unified build, which signs in with a Cursor account; the npm package `@xai-official/grok` only knows xAI accounts, whose allowance is separate.

Rootless Docker and user namespace remapping are not supported: the env file and volume ownership assume container uids are host uids.

Each instance `<name>` has its own env file (`runner.<name>.env` in the repository root, or in the directory `TB_ENV_DIR`), container, network, and two named volumes:

| Volume | Mounted at | Holds |
|---|---|---|
| `tb-runner-<name>_data` | `/data` | Workspaces, repository clones, outcome files, usage window |
| `tb-runner-<name>_home` | `/home/runner` | CLI logins and CLI configuration |

The only host path in the container is that env file, mounted read-only. There is no host home directory, Docker socket, privileged mode, host network, or published port. The process is non-root with every capability dropped, `no-new-privileges`, and a read-only root filesystem with a `/tmp` tmpfs.

### Set up an instance

1. **GitHub token.** Create a [fine-grained token](https://github.com/settings/personal-access-tokens/new), preferably owned by a bot account that is not a repository admin. Select only the factory repositories (and the skill pack repository if it is private). An instance that implements needs **Contents** and **Pull requests** read and write; one that only refines and reviews needs only read for both, because verdicts are posted by the [GitHub App](github-integration.md), not by this token. A token with write access can push any unprotected branch and merge pull requests. Protect the default branch first, and require a review from someone other than the token's account if agents must not merge.
2. **Agent and env file.** Register an agent with its own API token (Settings → Managed agents), as for a host runner. Then, in the repository root, `cp runner.env.example runner.claude.env && chmod 600 runner.claude.env`, and set the usual `RUNNER_*` keys and the [sandbox keys](configuration.md#docker-sandbox-keys), at least `GH_TOKEN`, `GIT_USER_NAME`, and `GIT_USER_EMAIL`. Differences from a host env file:
   - `RUNNER_MANAGED_WORKSPACE_ROOT` and `RUNNER_OUTCOME_ROOT` are fixed by the compose file; values in the file are ignored.
   - `RUNNER_REPOSITORIES` entries take no `path`, and `expectedRemote` must be an `https://` URL. There are no SSH keys in the container.
   - `RUNNER_AGENT_COMMAND` cannot name a script on the host.
   - `localhost` in `RUNNER_BASE_URL` is the container itself.

   For a second instance, repeat this with its own agent, token, and file, for example `runner.grok.env`.
3. **Log in once** per CLI and instance. The login is stored in the home volume:

Run these from the repository root:

```bash
runner/sandbox.sh login claude claude   # instance "claude", Claude Code CLI
runner/sandbox.sh login grok cursor     # instance "grok", Grok Build with a Cursor account
```

4. **Run.**

```bash
runner/sandbox.sh start claude    # build if needed, start, check that it stays up
runner/sandbox.sh status claude
runner/sandbox.sh logs claude     # Ctrl-C leaves the runner running
runner/sandbox.sh stop claude     # waits for the current run
runner/sandbox.sh shell claude    # a shell with the same mounts and limits
```

`start` waits 10 seconds. If the runner exits or restarts in that time, it prints the last log lines, stops the container, and exits non-zero. Success means only that the process is up: check `logs` for a rejected token or an unreachable server.

Do not run a host runner and a sandboxed runner with the same token and agent id at once. The container starts with empty workspaces; push or finish work retained on the host first.

For Grok Build, set `RUNNER_AGENT_COMMAND='grok --no-auto-update --always-approve -m {model} -p "{prompt}"'`. The sandbox offers only the Cursor sign-in.

### Stop, restart, and upgrades

`stop` sends one SIGTERM; the entrypoint ignores repeats, so a second `stop`, or interrupting the first one, does not cut the run short. Compose kills the container after `TB_STOP_GRACE` (default `35m`), which must stay above `RUNNER_RUN_TIMEOUT_MS`. An idle or paused runner exits at once, or within 15 s when a `wait_for_work` call is still open. `start` after a code change recreates the container and drains the old one first. A changed env file needs `stop` and then `start`.

A crashed runner is restarted automatically (`restart: unless-stopped`) and its workspaces are still in the data volume. The interrupted run is retried once the server expires its lease.

Restarting the Docker daemon (including a Docker Desktop restart or update, or a reboot) cuts a current run, which is then handled like a crash. Instances that were running come back when the daemon starts, on Docker Desktop only once Docker Desktop itself is running. Instances you stopped stay stopped, so after stopping them for a reboot, run `start` again.

Volumes survive `stop`, `start`, and image rebuilds. `runner/sandbox.sh reset <name>` removes the instance's container, network, and both volumes, which loses its logins and unpushed work.

The image runs as the uid and gid of the user who runs `sandbox.sh`. Under `sudo` it uses the invoking user; from a root shell, the owner of the env file, or 1000 if root owns it. `start`, `login`, and `shell` refuse if that uid cannot read the env file and print the `chown` to run. Volumes keep the ownership they were created with, so keep using the same user. `sudo` normally drops variables such as `TB_ENV_DIR`; pass them after it: `sudo TB_ENV_DIR=/path runner/sandbox.sh start claude`.

### On a Linux server

Use this instead of the unconfined recipe under [Running on a server](#running-on-a-server-ubuntu).

1. Install Docker Engine with the Compose plugin. A user who can talk to the Docker daemon is effectively root on the host.
2. Clone this repository. Node is not needed on the host.
3. Set up each instance as above, for example `claude` and `grok`, with the agent roles and model policies from step 6 of the server recipe. Map repositories without `path`.
4. `runner/sandbox.sh login claude claude` and `runner/sandbox.sh login grok cursor`.
5. `runner/sandbox.sh start claude` and `runner/sandbox.sh start grok`. Docker restarts them after a reboot if the daemon is enabled (`sudo systemctl enable docker`); no systemd unit is needed.

To update, `git pull`, then run `start` for each instance.

### What the sandbox does not protect

- **The network is open.** Outbound traffic is not filtered. An agent can send anything it can read to any host.
- **Host and LAN services may be reachable.** On Docker Desktop, a service listening only on the Mac's `127.0.0.1` is reachable from the container as `host.docker.internal:<port>`. On Linux, expect that services listening on the host's non-loopback addresses, other containers' published ports, LAN machines, and a cloud metadata endpoint (`169.254.169.254`) are reachable.
- **No firewall is shipped.** On a shared Linux server, host firewall rules can restrict the container's traffic, but they must cover both forwarded traffic (the `DOCKER-USER` chain) and traffic to the host itself (`INPUT`); none are provided or tested here. Set [`TB_BRIDGE`](configuration.md#docker-sandbox-keys) to give an instance a fixed interface name that such rules can match. A dedicated VM with a network firewall is the stronger answer. Docker Desktop offers [air-gapped containers](https://docs.docker.com/enterprise/security/hardened-desktop/air-gapped-containers/) on business plans (not tested here).
- **Agents can read every credential in the container:** the env file (including `RUNNER_API_TOKEN` and `GH_TOKEN`) and the CLI logins. With `GH_TOKEN` an agent can push branches and merge pull requests that branch protection allows. Use tokens you can revoke, scoped as narrowly as possible.
- **State persists between runs.** An agent can change anything in both volumes, including CLI settings, hooks, git configuration, other issues' workspaces, and the usage window file. Reset the instance if a run is suspect.
- **The runner runs git in agent-writable clones.** In the sandbox its git ignores the global configuration, hooks, and `core.fsmonitor`, but still honors the rest of each clone's configuration, which can name commands to run. The runner and agents share a uid, so treat this as no boundary between them.
- **Processes can outlive a run.** A process an agent detaches keeps running, with the same access, until the container stops.
- **Disk and network use are not limited.** Volumes can fill the Docker disk and take down other containers on the host, and bandwidth is not capped.
- **It is a container, not a VM.** It shares the kernel of the Docker host.

Agents in the sandbox also cannot use what only your machine had: your global agent instructions, skills and MCP servers, Docker (so tests that need it, or a database you start with it, cannot run), or system package installs.

### Browser and database

The image carries what agents need to verify work in any project, so they do not spend a run installing it. When the runner runs in this image (`TASKBOARD_SANDBOX_TOOLS=1`, set by the Dockerfile), it says so in one sentence of the agent prompt. Both packages come from Debian and, like the other apt packages, are not version-pinned.

**Chromium** is at `/usr/bin/chromium`, with the Liberation, DejaVu, and Noto color emoji fonts. It runs headless as the non-root user and renders local pages without a network. The image sets `CHROME_BIN` and `PUPPETEER_EXECUTABLE_PATH`, and stops Puppeteer and Playwright packages from downloading browsers on install; the runner passes these on to agents. Playwright has no such variable for the executable, so pass the path:

```js
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium' });
```

The project still needs `playwright` or `puppeteer` in its own dependencies. A Playwright version newer than the Debian Chromium may use features that it lacks.

Chromium's own sandbox is **off** (`--no-sandbox`, set in `/etc/chromium.d/taskboard-sandbox` for every launcher): it needs user namespaces or a setuid helper, which the container's seccomp profile, dropped capabilities, and `no-new-privileges` refuse. A hostile page that exploits the browser therefore gets what the agent already has, including the credentials in the container. Open the project's own pages, not untrusted sites.

**`tb-with-db <command…>`** runs a command against a throwaway Postgres cluster:

```bash
tb-with-db npm test
```

It creates the cluster under `/tmp`, listens on a free port on `127.0.0.1` only, sets `TEST_DATABASE_URL` and `DATABASE_URL` to an empty database `tb_test`, and returns the command's exit code. The cluster is stopped and deleted when the command ends, fails, or is killed. Concurrent calls get separate clusters. Durability is off (`fsync=off`), and the files count against `TB_TMP_SIZE` and `TB_MEMORY`. The server version is the one in the image's Debian release (15 on bookworm), which may differ from what a project uses in CI.

### Reviewer permissions

A headless Claude reviewer can only run what its permission rules allow. A reviewer should run the tests and, for user-visible changes, the app in the browser, so **in the Docker sandbox only** let it run any command:

```bash
RUNNER_AGENT_COMMAND='claude -p "{prompt}" --model {model} --effort {reasoning_effort} --permission-mode acceptEdits --add-dir /data/workspaces --add-dir /tmp --allowedTools "Read,Grep,Glob,Write,Edit,Bash" --disallowedTools "Bash(git push:*),Bash(gh pr merge:*),Bash(gh pr review:*),Bash(gh pr create:*),Bash(gh pr close:*)"'
```

`{model}` and `{reasoning_effort}` come from `RUNNER_MODEL` and `RUNNER_MODEL_REASONING_EFFORT` (see [Agent command template](#agent-command-template)); set the model profile and the effort, or drop those two flags.

This is for the sandbox because there the container is the boundary. The denied commands guard against mistakes and are **not a security boundary**: a shell can get around prefix rules. Any command, including code from the change under review, can read the container's credentials and use the network, so use it only for repositories where you accept that. A reviewer needs only a read-only `GH_TOKEN`, which is what actually keeps it from pushing (see [Set up an instance](#set-up-an-instance)).

The command above is for a review and refine instance. It denies pushing and opening pull requests, which an implementer needs.

**Outside the sandbox** (a runner with your own user rights) do not allow `Bash` as a whole. Add narrow entries to that user's `~/.claude/settings.json`, matching the project's own commands:

```json
{
  "permissions": {
    "allow": [
      "Bash(npm ci)",
      "Bash(npm test:*)",
      "Bash(npx vitest run:*)"
    ]
  }
}
```

Even narrow rules execute code from the change under review. A reviewer records what it could not run as `unknown`.

## Running on a server (Ubuntu)

Two runners on one box: a Claude runner (refine and review) and a Grok runner (implement, research and QA). Both use the same checkout and build with separate env files and tokens. This recipe runs them unconfined as a dedicated user; to confine them, follow [On a Linux server](#on-a-linux-server) instead.

1. **User and Node.** Create a dedicated user with no production secrets on the machine: `sudo useradd --system --create-home --shell /bin/bash taskboard-runner`. Install Node 22 or newer (from NodeSource or `nvm` for that user) so that `/usr/bin/node` is the binary the units start.
2. **Checkout and build,** as that user: `git clone <this repo> ~/taskboard && cd ~/taskboard && npm ci && npm run build:runner`. This produces `dist-runner/index.js`.
3. **Repositories.** Map each factory repository in `RUNNER_REPOSITORIES` without `path`, for example `[{"id":1,"expectedRemote":"https://github.com/owner/repo.git"}]`; the runner clones from the remote into `RUNNER_MANAGED_WORKSPACE_ROOT` (see Managed workspaces).
4. **Git push credentials.** Give the user a bot GitHub account or a fine-grained token scoped to the factory repositories only (contents and pull requests: read/write; a user that only refines and reviews needs read only), stored in that user's git credential helper. Never put production deploy keys or application secrets on this machine.
5. **Agent CLIs.** Install each CLI and log in as `taskboard-runner` so its credentials live under that user's `HOME`: `sudo -iu taskboard-runner`, then authenticate `claude` and `grok` ([Grok Build](https://x.ai/cli), with your Cursor account) there. A systemd unit started as that user sees the same `HOME`.
6. **Taskboard side.** Register two agents with distinct tokens (Settings → Managed agents), role unset: the Claude profile with `allowedKinds` `refine` and `review`, the Grok profile with `implement`, `research` and `qa`. Then, in each project's factory settings, set both `refineModelPolicy` and `reviewModelPolicy` to that Claude profile (exact profile id, provider and model). Put each in its own env file, `/etc/taskboard-runner/claude.env` and `/etc/taskboard-runner/grok.env` (mode `0600`, owned by `taskboard-runner`), with its own `RUNNER_API_TOKEN`, `RUNNER_AGENT_ID`, `RUNNER_AGENT_COMMAND`, `RUNNER_MODEL_*`, `RUNNER_MANAGED_WORKSPACE_ROOT` (a different directory per runner), `RUNNER_REPOSITORIES` and `RUNNER_SKILL_PACK_GIT_URL`. Recommended for the Claude runner: `RUNNER_MAX_RUNS_PER_WINDOW=8` (per 5 h) and `RUNNER_MAX_CONCURRENT=1`.
7. **systemd template.** Save as `/etc/systemd/system/taskboard-runner@.service` (the instance name selects `/etc/taskboard-runner/<name>.env`):

```ini
[Unit]
Description=Taskboard runner (%i)
After=network-online.target
Wants=network-online.target

[Service]
User=taskboard-runner
WorkingDirectory=/home/taskboard-runner/taskboard
ExecStart=/usr/bin/node dist-runner/index.js --env-file /etc/taskboard-runner/%i.env
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

8. **Start and watch:**

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now taskboard-runner@claude taskboard-runner@grok
journalctl -u taskboard-runner@claude -f
```

`systemctl stop` or `restart` sends SIGTERM: the runner stops polling and lets in-flight runs finish or time out before exiting (a second signal exits immediately), so raise `TimeoutStopSec` above `RUNNER_RUN_TIMEOUT_MS` if you want clean drains. To update, `git pull && npm ci && npm run build:runner`, then restart both units.

## Troubleshooting

- **`Taskboard rejected the runner API token`** — `RUNNER_API_TOKEN` is missing, revoked, or copied from the wrong token. Create a fresh dedicated token and put it in `runner.env`. A non-blank process variable overrides the file.
- **Runner logs `Refusing to claim work: ... get_capabilities ...`** — the server is too old for this runner: `managed_v2` or a managed tool is missing. Upgrade/deploy the Taskboard server first, then let the runner continue (deploy order: server before upgraded runners).
- **Issue sits `blocked` with an open runner question** — workspace setup failed on this machine, or the child asked a question. Fix the mapping/checkout or answer the question on the issue; answering returns the order to the queue. Replying with an ordinary comment does not resume it.
- **Issue stuck `blocked` with a held order** — the retry cap was reached, a non-retryable release ran, or a factory/context hold is in place. Review the hold reason on the issue page, fix the cause, then retry, revise, or cancel.
- **Run held with `policyBlocked` / model-tuple mismatch** — the work's required tuple (profile id, provider, exact model, reasoning) does not exactly equal this runner's `RUNNER_MODEL_*` mapping in some field (or none is configured, or the command template references model placeholders with no profile configured). The supervisor holds the run without spawning and never substitutes another profile. Fix the local profile mapping (or register/run an agent carrying the required tuple), then retry the held work from Agent work controls.
- **Managed supervisor refuses to claim / outcome uncertain** — the capability gate found a missing managed tool or a non-v1 protocol (upgrade the server first), or a claim/outcome reply was lost beyond the bounded same-request-id retries. No second process is started for an uncertain claim and no contradictory action follows an uncertain outcome; check the run id in the log, recover the lease state, or let the lease expire. Since 4A the supervisor submits valid outcomes itself through the real `submit_work` tool (capability gate requires the tool in both `tools/list` and `get_capabilities`); a valid submission reaching a client with no submit capability is held as `invalid_result`, never submitted.
- **Managed provisioning reports `WORKSPACE_SETUP_BLOCKED`** — a repository has no `RUNNER_REPOSITORIES` mapping, the mapped checkout's (or the durable clone's) `origin` differs from `expectedRemote`, a base/handoff SHA is unknown, `origin/<defaultBranch>` cannot be verified, `git fetch origin` failed while creating a new issue worktree, or an existing issue workspace directory is not a worktree of the durable clone on the work branch. Fix the mapping/checkout, check the runner's git credentials for the remote, or run a local sync (`git fetch`) and retry; for a wrong-branch reuse, check out the work branch in that directory (or move the directory aside — commit or save anything in it first) and retry. No child was started. The runner never resets or deletes an existing issue workspace by itself.
- **Factory run asks to set `RUNNER_SKILL_PACK_GIT_URL`** — claimed work carried a `skillIndex` and the runner has no pack URL (or the pin SHA was missing). Set `RUNNER_SKILL_PACK_GIT_URL` in `runner.env` to the same git URL as the registered skill pack, pin the project pack, answer the question; the next attempt retries workspace setup (an existing issue workspace is reused). Skills are never copied into `~/.cursor/skills` or `~/.claude/skills`.
- **Factory run asks a setup question about the managed root, `projectSlug`, or containment** — skill materialization's surrounding checks threw `WorkspaceSetupError` (missing `RUNNER_MANAGED_WORKSPACE_ROOT`, an unsafe `projectSlug`, or a missing containment root). No child started. Fix the runner workspace configuration, then answer the question; the next attempt retries workspace setup (an existing issue workspace is reused).
- **Factory run held as `workspace_uncertain` after skill materialization** — `materializeSkills` failed (clone, pin mismatch, missing selected skill, or destination/symlink refusal). The supervisor releases the run non-retryable and starts no child. Fix the pack URL, pin, selected skills, or destination on the runner machine, then retry the held work from Agent work controls.
- **QA run held as `deploy_not_observed`** — the health URL never reported the merged commit, or a newer one containing it, within `deployTimeoutMs`. Check that the deploy finished and that the app exposes its commit on the health URL (Coolify: `SOURCE_COMMIT` must reach the running app; Taskboard itself reports it on `/healthz` when `SOURCE_COMMIT` is set), that `healthUrl` in the project's factory settings is reachable from the runner machine, that the deployed commit contains the merged one, and that the runner can clone and fetch the repository. Then retry the held QA order from the work controls.
- **Managed provisioning refuses `projectSlug`** — the work's project slug is not a safe directory component. No child was started; the control plane must send a slug that is a single path segment.
- **Runner logs `agent account limit`** — the agent CLI reported a usage or rate limit. Claiming resumes by itself at the logged time; see [Agent account limit](#agent-account-limit).
- **Runner logs `usage cap reached ... not claiming work until <time>`** — `RUNNER_MAX_RUNS_PER_WINDOW` starts have been used in the window. This is intended; the runner resumes by itself. Delete `<root>/.usage/<agentId>.json` only if you deliberately want to reset the count.
- **Agent exits cleanly but the issue never completes** — the child must write a valid outcome file. The supervisor submits that outcome with `submit_work`. A missing or malformed file is released as `invalid_result` and held for a human. The runner log names the reason (`outcome file rejected: …`).

## See also

- [README](../README.md#agent-runner) — env variable table and limits at a glance
- [MCP](mcp.md) — tokens and client configuration for the spawned agent
- [Configuration](configuration.md) — server variables (the runner reads none of them)
- [Architecture](architecture.md) — where the runner sits in the system
