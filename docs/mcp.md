# MCP

Taskboard exposes a remote MCP server over HTTP at `https://<host>/mcp`. Clients authenticate with `Authorization: Bearer tb_…` using an API token for your account. The route is stateless: each request builds a new MCP server and transport (`sessionIdGenerator` is unset). There is no MCP session cookie.

Send MCP JSON-RPC to `POST /mcp` with that bearer header. A missing, unknown, or revoked token is `401` before any tool runs. Tool failures from the issue services come back as an MCP result with `isError: true` and the error message, not as an HTTP 500. Input that fails schema validation is also an `isError` result.

## 1. Create an API token

Create one in the UI under **Settings → MCP tokens**. The page shows the plaintext token once, at creation, and tells you not to commit it.

You can also create one through the API with a logged-in session:

- `POST /api/v1/settings/api-tokens` with JSON body `{ "name": "<token name>" }`
- Send the session cookie (`tb_session`) from your logged-in browser session, plus the `tb_csrf` cookie value in the `x-csrf-token` header (required for `/api/v1/*` mutations)

```bash
curl -X POST https://<host>/api/v1/settings/api-tokens \
  -H 'Content-Type: application/json' \
  -H 'x-csrf-token: <tb_csrf cookie value>' \
  -b 'tb_session=<session cookie value>' \
  -d '{"name":"Cursor on my laptop"}'
```

A successful request returns `201` with `{ "id", "name", "token" }`. The plaintext `token` (prefixed `tb_`) is shown **once** — copy it immediately. Only its hash is stored server-side, so it cannot be retrieved again later. List responses include metadata only (no plaintext).

Session and CSRF cookies are `Secure`. Against plain `http://localhost`, a non-browser client has to copy them out of `Set-Cookie` and send them on this request. See [Deployment](deployment.md#verify-after-deploy).

## 2. Configure your MCP client

Replace `<host>` with your Taskboard host and `tb_…` with the token from step 1.

Cursor (`mcp.json`):

```json
{
  "mcpServers": {
    "taskboard": {
      "url": "https://<host>/mcp",
      "headers": {
        "Authorization": "Bearer tb_…"
      }
    }
  }
}
```

Claude Code (`.mcp.json`):

```json
{
  "mcpServers": {
    "taskboard": {
      "type": "http",
      "url": "https://<host>/mcp",
      "headers": {
        "Authorization": "Bearer tb_…"
      }
    }
  }
}
```

> **Warning: config files hold your plaintext token.** Both `mcp.json` and `.mcp.json` contain the raw `tb_…` token in the `Authorization` header. Never commit these files (or a project-local copy of them) to git — keep them local only and make sure they are excluded from version control. Anyone with the file has full MCP access as you; if a token leaks, revoke it under **Settings → MCP tokens** and create a new one.

## 3. Work on an issue from your client

- **`work_on_issue` prompt:** invoke the `work_on_issue` prompt with an `issue_key` argument (for example `IS-1`). It loads the issue context and presents it as a ready-to-work message: the issue, its repositories (with folder hints), linked pull requests, pending/last-answered structured question, recent comments, and the instruction block — plus parent/sibling or sub-issue progress when the issue is part of a sub-issue tree.
- **`get_issue_context` tool:** call the `get_issue_context` tool with `{ "issue_key": "IS-1" }` to fetch the same context programmatically and include it in your workflow. Its output carries the structured fields plus a required `prompt`: string — the server's one authoritative rendering, byte-identical to the `work_on_issue` prompt body. Clients (including the agent runner) must use that `prompt` verbatim instead of assembling their own copy; an older server without the field is detectable and must be upgraded first (see `get_capabilities` below).
- **`get_capabilities` tool:** read-only wire-contract discovery. Call `tools/list` first, then `get_capabilities` with `{}`: it returns `{ protocolVersion: 1, features: ["server_prompt", "structured_questions", "conditional_release", "managed_v2"], tools: [...] }`, where `tools` is the server's actual registered tool list. Clients that claim or spawn work must verify the protocol version and required features from this response — never guess a deployment version from the tool count alone — and fail before claiming when they are missing. **Deploy order: upgrade the Taskboard server before upgraded runners/clients that require these capabilities.**

## Tools

`src/server/mcp/tools.ts` registers these 30 tools, plus the `work_on_issue` prompt. Names below are the MCP identifiers.

| Name | Kind | Purpose |
|---|---|---|
| `list_projects` | Tool | List every project. |
| `create_project` | Tool | Create a project. `key_prefix` is 2–5 uppercase letters and stays immutable. |
| `list_repositories` | Tool | List registered repositories. |
| `register_repository` | Tool | Register a repository. Repositories imported from GitHub also appear in the list. |
| `update_repository` | Tool | Patch a repository by id. Only fields you send change. |
| `create_issue` | Tool | Create an issue in the project named by `project_key` (the project's key prefix), or as a sub-issue with `parent_key` (the sub inherits the parent's project; `project_key` is then optional). When `repository_ids` is omitted, a root issue inherits the project's default repositories and a sub-issue inherits its parent's repositories; send `repository_ids: []` to link none. Responses include `startMode` (`human_gated` \| `autonomous`); this tool does not accept `startMode`, so created issues get the project's factory-profile `defaultStartMode`, or `autonomous` when no profile exists. |
| `list_issues` | Tool | List issues. Optional filters: project key, status, repository, assignee kind, search text. Each row includes `startMode`. |
| `get_issue` | Tool | Get one issue by key (for example `IS-1`), including repositories, pull requests, the timeline, and `startMode`. |
| `update_issue` | Tool | Patch an issue by key. Only fields you send change. This tool does not accept `startMode`. Send `parent_key` to attach the issue as a sub-issue of that parent, or `parent_key: null` to detach it. While a live order is queued or in `retry_wait` with no running attempt, title/description/acceptance/repository/assignee edits are allowed and the queued snapshot is rebuilt. Status stays frozen until acquire. Running, submitted, held, and waiting-answer work stay frozen. Completion-like moves (`review`/`done`) are refused. |
| `add_comment` | Tool | Add a Markdown comment. Comments created through MCP are attributed to the agent. |
| `claim_issue` | Tool | Retired. Refuses every project. Acquire managed work with `start_work` or `claim_next_issue`. |
| `heartbeat_issue` | Tool | Retired. Refuses every project. Renew a managed run with `heartbeat_run`. |
| `ask_question` | Tool | Ask the human a structured question: records an open question (`options`, `recommended_default_md`) and moves the issue to `blocked`. The unscoped `issue_key` shape refuses. Managed shape: `run_id` + `request_id` + `handoff_md` together (no `issue_key`) — only the live run owner may ask, the question binds to the run, and the attempt ends waiting for the answer. |
| `start_work` | Tool | Managed: acquire the named issue for `agent_id` with a fresh `request_id` UUID. Returns the server-built `work` (`runId`, `orderId`, prompt, repositories, versions, plus optional factory fields `projectSlug`, `workBranch`, `sourceIssueKey` (review orders: the issue under review), `factoryRole`, `skillIndex`). A named ineligible start is a conflict error; stop on conflict. Reuse the same `request_id` only to replay the same logical start. |
| `claim_next_issue` | Tool | Managed: poll for the next acquirable managed item for `agent_id` (optional `project_key`). An empty queue returns `{ work: null, retryAfterMs }`, not an error. A claimed `work` object is the same shape as `start_work` (including optional `projectSlug`, `workBranch`, `sourceIssueKey` (review orders: the issue under review), `factoryRole`, `skillIndex`). |
| `wait_for_work` | Tool | Managed wake hint (opt-in, 7D): wait up to `timeout_ms` (server-capped at 15 s) until the per-project queue revision differs from `after_revision` or a retry becomes due, then return only `{ revision, changed }`. Grants nothing — no ownership, work, or eligibility; re-enter `claim_next_issue`. One pending wait per agent. Requires the server opt-in; otherwise `UNSUPPORTED_PROTOCOL`. |
| `get_work_context` | Tool | Managed: context for your live `run_id` — the current bounded work (prompt at most 24 KiB, same `work` object as acquisition, including optional `projectSlug`, `workBranch`, `sourceIssueKey` (review orders: the issue under review), `factoryRole`, `skillIndex`) plus issue family, resolved decisions on the current order, the guidance revision pinned at approval, the previous attempt's handoff, known-good commit references from earlier deliveries, dependency facts, linked PRs, explicit reviewed decisions, and order delivery requirements. Pass `since_version` to poll cheaply: a value equal to the current `contextVersion` answers `{ unchanged: true, contextVersion }` (owner and fence checks still run first); an older, future, or omitted version returns the full context. Only the run owner token may read it; reads never claim work. |
| `heartbeat_run` | Tool | Managed: extend your live run's lease. An expired lease is refused stale instead of renewed. Replay-safe by `request_id`. |
| `report_progress` | Tool | Managed: record a progress `summary` on your live run (advances `contextVersion`). Replay-safe by `request_id`. |
| `release_work` | Tool | Managed: end your live run without submitting (`reason`: `voluntary`, `invalid_result`, `workspace_uncertain`, `crash`, `timeout`; plus `retryable`). Replay-safe by `request_id`. |
| `submit_work` | Tool | Managed: submit exactly one evidence-backed delivery for your live run — `submission` with `summary`, one `checks` entry per approved criterion (`criterion_id`, `result` `pass`/`fail`/`unknown`, `evidence`), and one `artifacts` entry per required role (`role`, `kind` `pr`/`report`/`commit`/`test`, `value`, plus `repository_id`/`head_sha` where required; a `pr` artifact requires both and binds by repository + pull number, never title). Only the run-owner token may submit. The run ends `succeeded`, its order becomes `submitted`, and the issue moves to `review` — submission is not acceptance. Replay-safe by `request_id`: the same UUID and body return the recorded `deliveryId`; a different body under one UUID is `REQUEST_MISMATCH`, and a second submit under a new UUID is `STALE_RUN`. On a `refine` order the single required artifact is `proposal` (kind `report`) whose `value` is one JSON proposal document (see Refinement orders below); a malformed or cyclic graph fails `INVALID_RESULT` with nothing recorded, leaving the run live to resubmit. |
| `create_followup` | Tool | Managed: capture an unrelated defect spotted by your live run as a new `backlog` issue in the same project, linked `related_to` the source issue — `run_id` + `request_id` + `title` + `description_md`, with optional `repository_ids` that may only narrow the approved scope (omitted means the whole scope). The follow-up is auto-queued as agent work. Never a sub-issue, a `blocks` edge, or a closing reference; the source approval and run are unchanged, actor attribution and the standard `issue_created` automation hook apply once, and replaying the same `request_id` with the same body returns the recorded follow-up (`issueId`, `key`, `linkId`). Only the run-owner token of a running attempt may call it — stale, cancelled, waiting, or another owner's attempt is refused (`STALE_RUN`/`NOT_OWNER`), and duplicate titles under different request ids create separate issues (review them via the related links; nothing is auto-merged or auto-marked duplicate). |
| `complete_issue` | Tool | Retired. Refuses every project. Finish managed work with `submit_work`. |
| `link_pull_request` | Tool | Link a pull request URL to an issue. GitHub URLs resolve the repository by `owner/name` unless you pass `repository_id`. |
| `get_capabilities` | Tool | Read-only discovery: `protocolVersion` (1), `features`, and the actual registered tool names. Verify after `tools/list` before claiming work. |
| `get_issue_context` | Tool | Issue, repositories (`id`, `slug`, folder hints), pull requests, pending/last-answered structured question, recent comments, the instruction block, and the required server-rendered `prompt` (identical to the `work_on_issue` prompt body). For a sub-issue it also includes `parent` and `siblings`; for a parent it includes `subIssues` and `subIssueCounts` progress. |
| `list_automations` | Tool | List workflow automations in creation order. |
| `create_automation` | Tool | Create a rule: `trigger`, AND-combined `conditions` (`project_id`, `label_includes`, `priority`, `assignee_kind`), and `actions`. Rules you create take effect immediately. |
| `update_automation` | Tool | Patch a rule by `id`, including the `enabled` toggle. Only fields you send change. |
| `delete_automation` | Tool | Delete a rule by `id`. |
| `work_on_issue` | Prompt | Same context as `get_issue_context`, rendered as one user message. Argument: `issue_key`. |

Every project is managed. Eligible backlog leaves are queued automatically. There is no MCP tool for mode changes, approval, acceptance or agent registration, and token owners can never approve work. `get_capabilities` advertises the `managed_v2` feature only with the complete managed tool set registered; the managed runner requires that feature plus every managed tool and refuses older servers (protocol version other than 1 is likewise refused). Project and issue responses carry `executionMode` explicitly. Legacy `claim_issue`/`heartbeat_issue`/`complete_issue` and unscoped `ask_question` refuse. Run ownership always comes from the bearer token — owner fields sent in tool arguments are ignored. Managed failures carry a stable machine-readable `errorCode` in the tool result metadata (`_meta.errorCode`) alongside the readable message: `NOT_ELIGIBLE`, `STALE_RUN`, `NOT_OWNER`, `CAPACITY`, `SCOPE_CHANGED`, `REQUEST_MISMATCH`, `UNSUPPORTED_PROTOCOL`, `INVALID_RESULT`, `CONTEXT_BUDGET_EXCEEDED`. Branch on the code, never on the English text. Work items also carry optional factory fields (slice 1): `projectSlug` (the project's slug, used by the runner as a workspace directory component), `factoryRole` (`implementer` \| `reviewer` \| `qa`, or null when the acquiring agent has none), and `skillIndex` (`role`, `skillIds` from the order snapshot for that role, `alwaysOnRulePath`, `pinSha`) when that role is set, or `null` when the agent has no factory role. Acquisition honors that role: `reviewer` takes only `review` orders, `implementer` does not take `review` orders, `qa` takes none until `qa` orders exist, and a null role keeps the earlier eligibility rules. `pinSha` is null when the snapshot has no pack. Pre-factory payloads may omit these fields. The pack git URL is not on the work object. There is no MCP tool to register skill packs, write factory profiles, or patch agent settings; those are owner session routes. Control-plane factory behavior: [Architecture](architecture.md#factory-workspace-slice-1). Work items also carry the approved strict model policy (7A): `modelPolicy` (`inherit` with an explicit `parent` controller profile, `exact` with one `profileId`, or `allowed` with an owner-selected `profileIds` list — `exact`/`inherit` store the full resolved identity tuple at approval; `allowed` entries store it when approver-supplied or uniquely registered, and otherwise stay id-only in the snapshot until acquisition resolves the matched agent's registered tuple) and the single resolved `requiredModelProfileId` plus the full `requiredModelProfile` tuple (for `allowed`, the matched entry's tuple), plus any `cycleLimits` (wall-time cap and a monetary ceiling that is **recorded only** — the server runs no pricing engine and enforces no ceiling by estimation; approval requires both operator pricing assertions, neither verified server-side). Acquisition matches a registered agent's declared tuple exactly, for `start_work` and `claim_next_issue` alike: a named start whose profile differs fails `NOT_ELIGIBLE` naming the required profile, an empty queue returns `work: null`, and a different profile is never substituted or downgraded to. Spawn-time tuple equality is the verified gate (the runner checks its configured tuple before spawning); the child runtime model cannot be proven by the server — reported usage stays self-reported/unverified (6B), except that reported provider/model contradicting the required tuple rejects the submission as `INVALID_RESULT`. `CONTEXT_BUDGET_EXCEEDED` is a typed hold: the required context (approved scope plus current decisions and handoff) alone exceeds the 24 KiB prompt budget, so acquisition and context refresh refuse instead of truncating an instruction — a human consolidates or supersedes decisions and approves a fresh scope. Oversized required snapshots are rejected the same way at approval, naming the largest fields. Optional history (older comments, superseded decisions, dependency/PR/family facts) is evicted oldest-first to fit and reported in `omittedHistory` plus a note in the prompt; retrieve it by issue key with `get_issue_context`. Project guidance revisions and reviewed issue decisions are owner facts recorded through the web UI / owner work routes (`POST /api/v1/work/projects/:id/guidance`, `POST /api/v1/work/issues/:id/decisions`) — there is intentionally no MCP tool for them, and token owners are refused. `heartbeat_run` never advances `contextVersion`; progress, comments, answers, decisions, PR state changes, dependency/family edits (a parent's title or status edit advances its children, whose prompts render the parent line), priority edits, follow-up captures on the source issue, submissions and acceptances do, so an equal `since_version` is a trustworthy "nothing changed". A run ends by asking a question, submitting its one delivery with `submit_work`, or releasing its work. Submission validates against the approved scope before anything is recorded: at most 32 checks and 16 artifacts, 32 KiB per report value and 64 KiB per submission in total, no duplicate/missing/unknown criteria or roles, artifact kinds must match the required roles, and every referenced repository must be inside the approved scope — violations fail with `INVALID_RESULT` and no partial writes, leaving the live run able to submit validly. `fail`/`unknown` checks are valid evidence for review and never auto-accept: a submitted order waits for the owner's acceptance on the issue page (or automatic acceptance when every configured gate passes, including verified required-PR merge observations), and a delivery, once recorded, is immutable. Owner acceptance with missing evidence — an unverified required pull request, failing checks, missing artifacts, an open decision, or scope drift — is refused like automatic acceptance; the remedy is revision with feedback, not an override. Managed parents are planning containers: they never roll up automatically, and sub-issue progress always reports done and cancelled counts distinctly (including in the `work_on_issue` prompt). Plain `work_on_issue` remains a read-only preview and never claims work.

**Wake hints (7D, opt-in).** When the server sets `TASKBOARD_WAIT_FOR_WORK_ENABLED=true`, `get_capabilities` also advertises the `wait_for_work` feature and idle consumers may long-poll `wait_for_work(agent_id, after_revision?, timeout_ms?, project_key?)` instead of sleeping between empty claims. The reply is only `{ revision, changed }`: `revision` is a map keyed by project id (never a cross-project maximum), bumped inside readiness-changing transactions, and a due `retry_wait` instant also wakes the wait without any bump. A hint never assigns work — the following `claim_next_issue`/`start_work` decides authoritatively, duplicate or out-of-order hints are harmless re-checks, and one pending wait per agent is enforced. Without the opt-in the tool refuses `UNSUPPORTED_PROTOCOL` and polling with jitter remains the fallback; there is no broker.

**Refinement orders (7B).** An owner may approve a `refine` order on an unscheduled backlog draft: a read-only run (no code changes, branches or PRs) restricted to a registered agent whose model profile allows the `refine` task kind and matches the order's snapshot model policy exactly — approval requires an explicit policy, and profile/tuple matching at acquisition and spawn works exactly as for implementation work (no downgrade, ever). Acquire it with `start_work`/`claim_next_issue` as usual; `get_work_context` returns the refinement instructions and the proposal document shape. Finish with `submit_work` as above, where the required `proposal` report artifact's `value` is one JSON document: `objective`, `nonGoals`, `repositorySuggestions` (repository ids), `candidateDuplicateKeys` (issue keys), `criteria`, `unresolvedDecisions`, `testPlan`, and `children` — at most eight, each with a unique `localId`, `title`, `descriptionMd`, optional `acceptanceCriteriaMd`, `repositoryIds`, `criteria`, and `dependsOnLocalIds` naming only siblings in the same proposal (cycles, duplicate local ids and unknown references are `INVALID_RESULT` at submission and apply nothing). The proposal is stored pending keyed by its delivery; it creates no issues and approves nothing by itself, whatever its text says. There is deliberately no MCP tool to apply, edit or reject a proposal: the owner does that on the issue page (`/api/v1/work/proposals/:id` preview/edit/apply/reject), which validates the current scope version, proposal revision, in-project repositories and candidate keys, and the child graph before creating the drafts — each eligible child is auto-queued after apply. Refinement deliveries can be neither accepted nor revised through the implementation gates.

**Review verdicts.** A `review` order's required `verdict` report artifact is one JSON document `{"verdict":"pass"|"changes_requested"|"inconclusive","summary":"...","findings":[{"criterionId":"c1","path":"src/file.ts","line":42,"message":"..."}]}`. Each finding needs a `criterionId` and/or a `path`; the optional positive-integer `line` (a line of the reviewed head) lets the server anchor the finding as an inline GitHub review comment (see [GitHub integration](github-integration.md#independent-review-on-github)). The review work carries `sourceIssueKey`, the key of the issue under review.

On managed projects a merged pull request records `pr_merged` and does not move issue status. Delivery acceptance is the managed evidence path. See [GitHub integration](github-integration.md).

An agent that cannot proceed without a human decision calls run-bound `ask_question` (question, options, recommended default, why it cannot proceed): the question is recorded as open, the order parks in `waiting_answer`, the issue moves to `blocked`, and the attempt ends. Answer it from the issue page (or `POST /api/v1/issues/:id/questions/:questionId/answer`); answering returns the order to `queued` and the issue to `todo` + `agent` (`answeredAt` records when). Ordinary comments never resume a blocked issue. If the order is cancelled or superseded, the open question closes as `withdrawn` with no answer recorded, and it appears as neither the pending nor the last-answered question. On resume the next acquisition prompt carries the answered questions. An open `pendingQuestion` (or its recommended default) must never be treated as answered. Low-risk ambiguity should not block: proceed with a reasonable default and note the assumption in a comment.

If you run the [agent runner](runner.md), you do not move the issue yourself: the runner polls queued backlog work with `claim_next_issue`. Answering a structured question returns the order to the queue; the runner then acquires it and spawns a fresh session seeded by the managed work prompt. An open question refuses acquisition. The runner verifies `get_capabilities` before claiming anything, so upgrade the server before upgraded runners — see [Agent runner](runner.md).

Sub-issues are single-level: creating or attaching a sub-issue under a sub-issue (or attaching a parent that already has sub-issues) fails with a clear error. A parent is a planning container: it never rolls up automatically. Complete it by acknowledging its exact terminal children. Sub-issues queue and acquire like any other eligible leaf.

Automations generalize that idea: an agent can create its own follow-up rules (for example, "when an agent comments in project X, add a label"). Note that `agent_comment` fires for *every* agent comment — progress notes included — so it is not by itself a completion signal; completions are recorded separately (the `agent_completed` activity the inbox derives from `submit_work`). Enabled matching rules run in creation order, and when two rules set the same field the later one wins. Automation comments are attributed to the `system` author kind, and every applied rule appears in the timeline as `automation_applied`. On a PR merge, `pr_merged` automations evaluate after the merge observation is recorded. Status/assignment actions are skipped and recorded as `skippedActionTypes`. Three typed managed-run triggers evaluate post-commit, best-effort, alongside the historic hooks: `run_started` (immutable run id), `work_submitted` (immutable delivery id — an automation trigger only, never a second inbox notification), and `question_opened` (immutable question id). Their idempotency is scoped to (source event, source id, rule) via the `automation_applied` marker, replays never refire, and no trigger approves work, executes commands, or bypasses the managed gates.

## See also

- [Getting started](getting-started.md)
- [Deployment](deployment.md)
- [GitHub integration](github-integration.md)
- [Architecture](architecture.md#factory-workspace-slice-1)
- [Agent runner](runner.md)
