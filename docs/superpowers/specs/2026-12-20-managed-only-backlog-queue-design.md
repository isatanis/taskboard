# Managed-only backlog queue

Date: 2026-12-20  
Status: approved design, awaiting spec review  
Supersedes for owner start: the **Start work** gate in `docs/superpowers/plans/2026-12-20-simplify-managed-start.md`

## Goal

Every project is a managed project. An eligible issue in `backlog` becomes agent work without a human **Start work** click. A runner takes that work from the backlog queue. When the delivery evidence is complete, the server accepts it. Incomplete evidence stays with the owner.

## Locked decisions

| Decision | Value |
|---|---|
| Execution modes | `managed` and `paused` only. `legacy` is retired. |
| New projects | Created as `managed`. |
| Existing `legacy` projects | Migrated to `managed`. |
| Pause | Owner may pause and resume. Paused projects queue nothing new and admit no new runs. |
| Who is eligible | Every backlog leaf issue, regardless of `assigneeKind` (`unassigned`, `user`, or `agent`). |
| Human **Start work** | Removed from the default owner path. |
| Queue status | A queued issue stays `backlog` until a runner acquires it. |
| Acquire | Eligible work is `backlog` + queued order. Acquire moves the issue to `in_progress` and sets assignee `agent`. |
| Snapshot | Server derives objective, criteria, repositories, and artifact roles from the issue and the project's repositories. |
| Human review flag | Auto-queued snapshots set `requiresHumanReview: false`. |
| Auto-accept | Complete evidence accepts the delivery. `onPrMerged` `review`/`none` does not hold an otherwise complete auto-queued delivery for a second click. |
| Incomplete evidence | Issue stays in `review` for owner accept or revise. Evidence gates still refuse a manual override. |
| Scope edits | Allowed while the order is queued and no run is live. The queued snapshot is rebuilt from the edited issue. |
| Running work | Title, description, acceptance criteria, and repositories stay frozen until the live order ends. |

## Current constraint this replaces

Today a project defaults to `legacy`. Managed work starts only after owner approval, which writes an immutable order and moves the issue to `todo` + `agent`. Acquisition admits only `todo` + `agent` on a `managed` project. Auto-accept also requires `requiresHumanReview` to be false and effective `onPrMerged` to be `done`. Default projects use `onPrMerged: review`, and derived snapshots currently set `requiresHumanReview: true`, so a complete delivery still waits for the owner.

The approved model keeps leases, receipts, deliveries, questions, dependencies, and evidence checks. It removes the second execution mode and the extra start click.

## Eligibility

An issue is auto-queued only when all of these are true:

- The project is `managed`.
- The issue is a leaf (no sub-issues).
- Status is `backlog`.
- No live work order exists.
- No open structured question exists.
- Every `blocks` predecessor is `done`.
- The issue is not `duplicate_of` another issue.
- The issue is not a factory review issue.

These stay out of the automatic queue:

- Parent / planning-container issues.
- `paused` projects.
- `blocked`, `in_progress`, `review`, `done`, and `cancelled` issues.
- Review issues created for independent review.
- A project with no repositories still queues `research` work. That is eligible.

Create paths that mint a backlog leaf — UI, REST, MCP `create_issue`, `create_followup`, and proposal-applied children — all run the same auto-queue helper after the issue row exists.

## Data flow

1. Owner or agent creates an issue. Default status remains `backlog`. Assignee may be anything.
2. After insert, the auto-queue helper locks the project and issue, rechecks eligibility, derives the snapshot, writes a `queued` order, sets assignee to `agent`, and leaves status `backlog`.
3. A managed runner polls `claim_next_issue` / `start_work`. The candidate scan admits `backlog` + `agent` with a due queued order at the current `scopeVersion`.
4. Acquire writes the run lease, moves the issue to `in_progress`, and returns the approved-scope prompt.
5. The agent submits one delivery. Reconciliation auto-accepts only when every evidence gate passes.
6. If any evidence gate fails, the order stays `submitted` and the issue stays `review`. The owner revises with feedback or accepts only when evidence is complete.

`todo` remains a valid status for leftover rows and explicit owner moves. Acquisition also admits `todo` + `agent` so in-flight approved work from the previous gate still runs.

## Snapshot rules

Reuse `buildDefaultWorkSnapshot`:

- `objective` = issue title
- `description` = issue description
- criteria from acceptance lines; empty acceptance → `c1: <title> is complete`
- repositories = issue-linked repos that belong to the project; if that set is empty, the project's default repos
- kind = `implement` when the derived repo list is non-empty, otherwise `research`
- one `pr` artifact per repo, or one `report` when there are no repos
- `requiresHumanReview: false`
- `requiresIndependentReview: false` unless a later explicit snapshot sets it
- factory pin, role skills, start mode, and cycle cap still copy from the project profile

The owner approve/revise HTTP routes may still accept an explicit snapshot for tests and advanced clients. The default UI does not send one.

## Auto-accept

Keep the current evidence gates:

- order is `implement` or `research`, and `submitted`
- scope version unchanged
- no open decision
- dependencies still satisfied
- every declared check present and `pass`
- every required artifact present
- every required PR verified against a webhook merge observation matching the claimed head SHA
- independent-review gate met when the snapshot or owner requested it

Change these two auto-only gates for auto-queued orders:

- `requiresHumanReview` is false, so `human_review_required` does not fire
- effective `onPrMerged` of `review` or `none` does not add `policy_not_done`

`onPrMerged` still controls what a verified merge does to a linked issue on projects that use that rule. Managed completion remains acceptance of the delivery.

Manual owner acceptance still refuses missing or mismatched evidence. Revision remains feedback-only and rebuilds the replacement snapshot from the current issue.

Research deliveries with a required `report` and passing checks auto-accept under the same evidence rule. They do not need a pull request.

## Scope edits while queued

A live queued order must not freeze a backlog issue the owner has not started.

While the current order is `queued` or `retry_wait` and no run is `running`:

- title, description, acceptance criteria, and repository edits are allowed
- a real scope change bumps `scopeVersion`
- the server supersedes the queued order and writes a fresh queued order from the edited issue

Once a run is live, or the order is `submitted`, `held`, or `waiting_answer`, the current managed freeze stays: scope edits are refused until the owner stops, supersedes, or revises.

## Modes, runner, and MCP

- Project create writes `executionMode: managed`.
- Mode switch accepts only `managed` ↔ `paused`. Any request for `legacy` is refused.
- Projects UI drops **Switch to managed** and the legacy explanation. Pause / resume stay.
- `RUNNER_MODE` defaults to `managed`. A process that still has `RUNNER_MODE=legacy` refuses to start and tells the operator to use managed mode.
- Legacy MCP tools `claim_issue`, `heartbeat_issue`, and `complete_issue` refuse every project. Managed tools stay the agent path.
- Unscoped legacy `ask_question` stays refused; managed questions stay bound to the live run.
- Token owners still cannot approve, accept, pause, or register agents.

## Migration

One generated migration:

- `UPDATE projects SET execution_mode = 'managed' WHERE execution_mode = 'legacy'`
- change the column default to `managed`
- leave the `legacy` enum label in place so Postgres does not need a type rewrite

After the mode flip, a boot or migrate-time backfill:

- clears leftover legacy `claimedAt` / `heartbeatAt` stamps
- moves converted `in_progress` or `blocked` issues that have no live managed order back to `backlog` and clears agent claim state
- auto-queues every now-eligible backlog leaf

The server already runs migrations on boot, so a missing migration fails fast.

## UI

- Issue page: no **Start work** button on the default path. Queued backlog issues show that an agent will take them.
- Quick Create keeps Capture vs Assign as labels only. Both create paths auto-queue when the issue is eligible.
- Assignee `user` does not keep the issue off the agent queue.
- Owner actions that remain: answer a question, pause the project, revise or accept incomplete evidence, acknowledge a parent, cancel or stop live work.
- Work overview lists queued backlog issues as ready. Unapproved-issue attention for a missing start click goes away.

## Error handling

- Auto-queue runs in the same transaction as issue create, under the project lock. An ineligible issue is created and left `backlog` with no order.
- Snapshot derivation failure is caught inside that transaction: the issue row commits, the failure is written to the timeline, and the issue stays `backlog` until a later eligibility change rebuilds the queue.
- The helper is idempotent: a second call on an issue that already has a live order is a no-op.
- Context-budget overflow at queue time still writes the order and holds it with `context_budget_exceeded`, same as today's approval hold.
- A paused project that later resumes auto-queues eligible backlog leaves that still have no live order.

## Testing

Integration tests use `TEST_DATABASE_URL`.

- Creating a project yields `managed`.
- Creating a leaf issue on a managed project writes a queued order, sets assignee `agent`, and leaves status `backlog`.
- The same happens for `assigneeKind: user` and `unassigned`.
- A parent issue is not queued.
- A paused project does not queue or admit work; resume queues eligible backlog leaves.
- Acquisition succeeds from `backlog` + queued order and moves the issue to `in_progress`.
- Editing title or acceptance criteria while queued rebuilds the snapshot and keeps one live order.
- Editing those fields during a live run is refused.
- A complete implement delivery with verified PR evidence auto-accepts on a project whose `onPrMerged` is `review`.
- A delivery with a failing check or unverified PR stays in `review`.
- Legacy claim / complete / heartbeat refuse.
- `RUNNER_MODE=legacy` refuses to start.
- Migration converts a `legacy` project and backfills its eligible backlog issues.
- Existing explicit-snapshot approve tests keep passing.

## Documentation

Update in the same change:

- `README.md` — managed execution is the default; agents take backlog work; Start work is gone
- `docs/architecture.md` — modes, acquisition predicate, auto-queue, auto-accept
- `docs/mcp.md` — legacy tools refuse; managed queue starts from backlog
- `docs/runner.md` and README runner env table — `RUNNER_MODE` default `managed`
- `docs/getting-started.md` if first-run or local runner steps mention legacy mode
- `AGENTS.md` only if an agent rule still describes legacy as the default

## Out of scope

- Deleting factory tables, Insights, or Settings agent registration
- Changing runner workspace layout
- Auto-merge of pull requests
- Creating `qa` orders
- Removing the `legacy` enum label from Postgres
