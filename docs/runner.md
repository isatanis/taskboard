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

1. Create a **dedicated API token for this runner/machine** under **Settings → MCP tokens** (for example `runner-my-laptop`). The plaintext `tb_…` is shown once. Use it only in the runner's environment (`RUNNER_API_TOKEN`) — never your interactive token, so revoking the runner never logs you out of your own clients, and vice versa. See [MCP](mcp.md#1-create-an-api-token).
2. Configure your agent CLI's own MCP client to reach the same Taskboard host (the spawned agent needs its own credentials to call `claim_issue`/`complete_issue`; the runner also claims before spawning, see below). The runner deliberately does **not** inject `RUNNER_API_TOKEN` into agent child environments.
3. Make sure each repository on the issue has a `folder_hint` pointing at a checkout on this machine, or set `RUNNER_WORKSPACE_ROOT` so the fallback folder exists (see Folder resolution).
4. Run it:

```bash
export RUNNER_BASE_URL=http://localhost:8787
export RUNNER_API_TOKEN=tb_…
export RUNNER_AGENT_COMMAND='claude -p "{prompt}"'   # adjust to your CLI
npm run runner            # poll forever
npm run runner -- --once  # a single poll cycle, then exit
```

A compiled build is also available: `npm run build:runner` emits `dist-runner/`, runnable with `node dist-runner/index.js`.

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

1. **Capability gate.** Discover tools with `tools/list`, then call `get_capabilities`: the runner requires `protocolVersion` 1, the `server_prompt` and `structured_questions` features, and the tools it uses (`get_capabilities`, `get_issue_context`, `list_issues`, `claim_issue`, `get_issue`, `update_issue`, `add_comment`) in both listings. Any failure aborts the cycle **before anything is claimed or resumed** and logs the reason — an old server simply has no `get_capabilities`. **Deploy order: upgrade the Taskboard server before upgraded runners.** The version is never guessed from the tool count.
2. **Blocked resumes.** For each `blocked` issue assigned to an agent, check whether a human has answered since the issue blocked (protocol below). Resumed issues consume a concurrency slot.
3. **Todo claims.** While slots remain (`RUNNER_MAX_CONCURRENT`, default 1), list `todo` issues assigned to an agent and claim each with `claim_issue`. Over MCP a lost race is a tool result (`isError` with "cannot be claimed"), not an HTTP status — the runner maps it to a skip: it logs the conflict and does not spawn. (A defensive HTTP 409 mapping exists too.)
4. **Context.** Fetch `get_issue_context` and spawn with its `prompt` field **verbatim** — the one server-rendered handoff, byte-identical to the `work_on_issue` MCP prompt. The runner does no local prompt rendering; a missing or empty `prompt` (or repositories without `id`/`slug`) is rejected by the client as a too-old server.
5. **Folder.** Resolve the repository folder (below). A missing folder does not spawn anything.
6. **Spawn** the agent command in that folder and wait, enforcing `RUNNER_RUN_TIMEOUT_MS` (SIGTERM, then SIGKILL after `RUNNER_KILL_GRACE_MS`).

### Folder resolution

The agent runs in the first linked repository's folder (v1: one session per issue; other repositories are named in the prompt):

1. `folderHint` when set — `~` expands to your home directory; relative hints resolve under `RUNNER_WORKSPACE_ROOT` (or the runner's working directory when unset). A hint that does not exist on this machine is an error, never a silent fallback to some other checkout.
2. Otherwise `<workspaceRoot>/<name>`, where the name is the repository's server-provided `slug` first, then the GitHub repo segment (`owner/repo` → `repo`), then the slugified display name.

`RUNNER_WORKSPACE_ROOT` defaults to the runner's working directory. Set it to your projects parent folder (for example `~/Projects`) to use the fallback.

## Outcomes

| Agent/run result | Runner reaction |
|---|---|
| Clean exit, issue not `blocked` | Done from the runner's side. The agent is responsible for calling `complete_issue` (the runner does not guess completion from comments — progress comments would false-positive). |
| Clean exit, issue now `blocked` | Wait. Poll each cycle for a **new user comment**; when one appears, resume with a fresh agent session seeded by a fresh `get_issue_context` (its server-rendered `prompt`, verbatim). |
| Server fails the capability gate | Log the refusal and claim/resume nothing that cycle. Upgrade the Taskboard server (server before runner), then the runner proceeds on its next cycle. |
| Crash (non-zero exit, spawn failure) or timeout | Post a failure comment (with the output tail), then release the issue to `todo` for a later retry — unless the retry cap is reached (below). |
| Repository folder cannot be resolved | Post a `Question:` comment naming the problem, set the issue `blocked`. Fixing the folder and replying resumes it like any blocked issue. Does not consume crash retries. |
| Claim conflict | A second runner (or a human action) won the issue between listing and claiming. Log and skip; no spawn, no comment. |

### The blocked/resume protocol

An agent that needs a human posts a comment starting with `Question:` and sets `blocked` (the instruction block in `get_issue_context` tells it to). The runner records the newest user comment at that moment as its baseline. On later cycles it re-reads the issue and resumes **only** when a user comment newer than the baseline exists — no new comment, no respawn, however many cycles pass. Resuming moves the issue `blocked → in_progress` (`claim_issue` only accepts `backlog`/`todo`, so the new-comment check is the guard on this path) and spawns a fresh session whose server-rendered prompt contains the human's answer (recent comments, and the last-answered-question section for structured answers).

After a runner restart the baseline is rebuilt from the timeline: the answer, if any, is the newest user comment after the latest agent `Question:` comment. An answer posted before the restart therefore still resumes the issue on the first poll. (Structured `ask_question` answers are different from resume comments: they arrive in the prompt's last-answered-question section, and an open question must never be treated as answered — the server instruction block says so.)

### Crash retries: cap and backoff

Consecutive crashes/timeouts for one issue are counted in memory. After failure *n* the issue returns to `todo` but is not claimable again until `min(RUNNER_RETRY_MAX_BACKOFF_MS, RUNNER_RETRY_BACKOFF_MS × 2^(n−1))` has elapsed. When *n* reaches `RUNNER_MAX_RETRIES` (default 3) the runner stops: it posts a final failure comment and leaves the issue `in_progress` for a human instead of looping a poison issue forever. Move it back to `todo` after fixing the cause — note the counter lives only in runner memory, so restarting the runner also resets it (v1 keeps no on-disk runner state). A clean exit (including one that ends `blocked`) resets the counter.

## Safety limits

All limits are environment variables; the full table is in the [README](../README.md#agent-runner). The ones that bound damage:

- `RUNNER_RUN_TIMEOUT_MS` (default 30 min) — every run is killed (SIGTERM, then SIGKILL after `RUNNER_KILL_GRACE_MS`) when it overruns.
- `RUNNER_MAX_CONCURRENT` (default 1, max 16) — bounds parallel agent sessions per runner.
- `RUNNER_MAX_RETRIES` + backoff (above) — a crashing issue cannot respawn in a tight loop.
- `RUNNER_POLL_INTERVAL_MS` (default 30 s, min 1 s) — bounds how often the runner talks to the server.

And the structural ones:

- **The runner token is stripped from agent child environments.** Spawned commands inherit your environment *minus* `RUNNER_API_TOKEN`; the agent authenticates through its own MCP configuration.
- **No shell interpolation of issue text** (see the template section): prompts travel as argv/stdin data.
- **Hosts and credentials:** `RUNNER_BASE_URL` must be http(s) without embedded credentials, and the runner's logs never print the token.
- **Signals:** Ctrl-C/SIGTERM stops polling after the current cycle finishes; a second signal exits immediately. An interrupted in-flight run therefore finishes (or times out) normally rather than being killed mid-write by shutdown.

### No sandboxing in v1

The runner, and every agent it spawns, runs **with your ordinary user permissions** — the same files, network, and credentials your shell has. There is deliberately no container, jail, or permission sandbox around agent runs in v1: your agent CLI is a general-purpose coding tool that needs your real checkouts. Treat `todo` + agent-assigned issues as "execute this prompt on my machine" and only queue work you would hand to an agent session yourself. If that trust model is wrong for your setup, do not run the runner — drive agents interactively over MCP instead.

## Troubleshooting

- **`Taskboard rejected the runner API token`** — `RUNNER_API_TOKEN` is missing, revoked, or copied from the wrong token. Create a fresh dedicated token and update the runner environment only.
- **Runner logs `Refusing to claim work: ... get_capabilities ...` (or a missing/empty-`prompt` error)** — the server is too old for this runner: its `tools/list` has no `get_capabilities`, or `get_issue_context` carries no server-rendered `prompt`. Upgrade/deploy the Taskboard server first, then let the runner continue (deploy order: server before upgraded runners).
- **Repeated "claim lost race" logs** — another runner (or a human) is claiming the same issues first. Normal when more than one runner is pointed at the same board.
- **Issue sits `blocked` with a runner `Question:` comment** — the repository folder could not be resolved on this machine. Fix `folder_hint`/`RUNNER_WORKSPACE_ROOT` (or create the folder), then reply on the issue; the runner resumes automatically.
- **Issue stuck `in_progress` after failures** — the retry cap was reached. The last runner comment explains; fix the cause, move the issue to `todo`, and the runner picks it up again.
- **Agent exits cleanly but the issue never completes** — completion is the agent's job (`complete_issue` with its PR links). The runner deliberately does not infer it; check the agent's own MCP configuration if it did not report back.

## See also

- [README](../README.md#agent-runner) — env variable table and limits at a glance
- [MCP](mcp.md) — tokens and client configuration for the spawned agent
- [Configuration](configuration.md) — server variables (the runner reads none of them)
- [Architecture](architecture.md) — where the runner sits in the system
