# Factory loop v2: one issue, one workspace, GitHub-native review and merge

Date: 2026-12-21
Status: implemented (slices 1–6)
Supersedes: the "Later slices" section of `2026-12-19-autonomous-development-factory-design.md`

## Goal

The owner opens an issue and does nothing else unless asked. The factory
refines it, implements it, opens a pull request, reviews it on GitHub,
repairs until the review passes, merges, waits for the Coolify deploy, runs
QA against the deployed app, and opens new issues for anything QA finds.

Constraints:

- Every stage of one issue runs in one workspace and one branch, and an
  interrupted run resumes from that workspace.
- Review findings live on the GitHub pull request. Taskboard keeps a short
  summary and a link.
- Orchestration is deterministic Taskboard state, not an LLM orchestrator.
- High-volume stages run on Grok. Claude runs are few and capped per usage
  window, because the same Claude window is used interactively.
- No new feature reimplements something GitHub or Coolify already does.

## Current gaps this design closes

| Gap | Where |
|---|---|
| A worktree and branch per run (`<KEY>-r<runId>-<repoId>`), while the server prompt asks for `<KEY>-<slug>`. A repair cycle can open a second PR. | `runner/src/workspace.ts`, `src/server/services/workContext.ts` |
| Crash retries copy leftover files into a fresh worktree instead of reusing it. | `runner/src/workspace.ts` |
| Independent review is a separate top-level issue with its own detached checkout. | `src/server/services/reviews.ts` |
| Review findings are never written to GitHub. The GitHub App is read-only in code. | `src/server/github/client.ts` |
| `autoMerge` is stored and unused, while acceptance waits for a merge. A passed review stalls until a human merges. | `project_factory_profiles`, `reconcileDelivery.ts` |
| No `qa` order kind and no deploy awareness. | — |
| Refinement needs owner approval with an explicit model policy, and auto-queue never creates it. | `autoQueue.ts`, `workOrders.ts` |
| Durable project clones are made from an operator checkout, which a server does not have. | `runner/src/workspace.ts` |
| No per-agent usage cap. | — |

## Pipeline

```
issue created
  → refine      (Claude, short)  complete scope; ask only product decisions
  → implement   (Grok)           branch <KEY>-<slug>, open PR
  → review      (Claude)         GitHub PR review + Taskboard summary
      changes_requested → fix (Grok, same branch) → review   (cap 5)
      pass → server enables GitHub auto-merge
  → CI red      → fix with failing check names (same cycle counter)
  → merged      → source accepted; a linked QA issue is queued
  → qa          (Grok)           wait until the deployed app reports the
                                 merge SHA, then test it (own QA issue)
      findings → create_followup → new issues → their own cycles
      done     → QA issue done, source workspace removed
```

Every stage except QA is a work order on the **same issue**. The existing
invariant of at most one running run per issue serializes the stages, so they
can share a workspace safely. QA is a work order on its own linked QA issue
that checks out into the source issue's workspace.

Healthy cycles never notify the owner. The owner is notified (inbox
`needsAttention`, as today) for: an open question, cycle cap reached,
`inconclusive` review, merge conflict, deploy SHA timeout, QA setup failure,
and a QA finding that is a product decision rather than a defect.

## 1. Issue workspace and stable branch

- On the first implement acquisition the server assigns the issue a branch
  name `<KEY>-<slug-of-title>` (max 60 chars) and stores it on the issue
  (`issues.work_branch`, nullable, immutable once set). It is on every work
  payload. The PR number is already tracked through `issue_pull_requests`.
- The runner provisions one workspace per issue:
  `<root>/projects/<projectSlug>/issues/<KEY>/<repoSlug>/`, a worktree of the
  durable clone on `work_branch`. Every later order on the issue (fix,
  review, QA, crash retry) reuses it.
- Before each spawn the runner normalizes the workspace for the order kind:
  - implement/fix: check out `work_branch`; `git fetch`; if the remote branch
    exists and is ahead, fast-forward. Local uncommitted changes from an
    interrupted run are kept (that is the resume).
  - review: require a clean tree (leftover implementer changes are never
    stashed or discarded silently; a dirty tree holds as
    `workspace_uncertain`); check out the delivered PR head detached.
  - qa: detached at the merge commit.
- The prompt says "this workspace may contain work from a previous attempt;
  read `git status` and `git log` first". No file copying between run
  directories.
- The workspace is removed only when the issue reaches `done` or
  `cancelled`, and only if the branch is merged or pushed. Otherwise it is
  retained and reported, as today.
- Durable clones come from the repository's git URL (`expectedRemote`) when
  the mapping has no local `path`. Identity is still repository id plus
  remote.
- Removed: per-run run directories, leftover-file copy and `WORKSPACE_HELD`
  copy verification.

## 2. Review on GitHub

- The review record keeps its existing review issue and `review` order (a
  full move onto the source issue was rejected during slice 2 as a large,
  risky refactor of review invariants for little user value). Instead the
  review runs inside the source issue's workspace: the review payload
  carries `sourceIssueKey`, and the runner provisions a detached checkout of
  the delivered head at `issues/<sourceKey>/.review/<repoSlug>/`, re-pointed
  for every review. The distinct-agent and distinct-token rules, the
  revision digest and the `changes_requested` cap stay.
- The reviewer verdict JSON gains an optional `line` per finding.
- After the verdict is recorded, the server posts it once per revision digest
  as a GitHub pull request review through the GitHub App:
  - `changes_requested` → review event `REQUEST_CHANGES`, one inline comment
    per finding with `path` + `line`, findings without a line in the body.
  - `pass` → `APPROVE` with the summary.
  - `inconclusive` → `COMMENT`.
  The App identity differs from the author's account, so GitHub accepts
  approve/request-changes. Posting is idempotent: the review id is stored on
  the review request, and a retry never posts twice. A GitHub failure does
  not undo the verdict; it is retried by reconciliation.
- Taskboard records one system comment: verdict, finding count, a one-line
  summary, and the GitHub review link. Not the findings themselves.
- The fix order's prompt carries the review link and the findings (already
  bounded), and instructs: push to `work_branch`, do not open a new PR, reply
  to each addressed comment.
- App permissions: Pull requests read/write, Checks read, Contents read,
  Metadata read. Code push stays with the runner's git credentials.

## 3. Merge and CI

- Taskboard merges directly; it does not use GitHub native auto-merge, which
  stays armed across later pushes and could merge an unreviewed fix commit.
  Repository branch protection (required status checks) is optional.
- Merge gate for a submitted implement delivery's open PR artifact: the
  factory profile exists with `autoMerge` on (default on); a decided `pass`
  review bound to the current revision digest; the reconcile verdict has no
  blocking reason except the missing merge evidence (`required_pr_unverified`),
  reusing the existing evaluator; and checks are green on the artifact's
  claimed head SHA (all check runs `success`/`neutral`/`skipped`, combined
  status `success` or empty, no checks at all counts as green; pending waits).
- When the gate holds, the server calls the merge API with
  `merge_method: squash` and `sha` set to the claimed head SHA, so GitHub
  refuses a moved head and the server never retries against one. Attempts are
  claimed per (pull request, head SHA) in `pull_request_merge_requests`
  before the call, with no network call inside a transaction. The existing
  merge webhook, merge observation and reconcile then accept the delivery.
- Triggers: a `pass` review published, a `check_suite` `completed` webhook for
  a claimed head SHA, and the bounded project reconcile sweep (the only
  trigger that retries an errored head).
- CI repair: failing checks (`failure`, `timed_out`) on a submitted delivery's
  head fetch up to 10 failing runs (name, output title and summary, 2 KiB
  each) and run the same factory revision as `changes_requested`, counted
  against the cycle cap (cap reached holds with `factory_cycle_cap`). The
  findings reach the fix prompt as a "CI failures" section and the issue gets
  one short system comment. Idempotent per (delivery, head SHA).
- Merge conflict (`mergeable_state: dirty`, or a 405/409 refusal followed by
  `dirty`) queues one revision with a single rebase finding, counted as a
  cycle. Other merge errors record an error class and one system comment and
  are not retried by webhooks.
- `autoMerge` in the factory profile is live (default on, editable in the
  Projects factory form). Off means the loop stops at "approved, ready to
  merge". A project without a factory profile is never auto-merged.

## 4. Post-deploy QA (Coolify)

QA runs on a **separate QA issue**, modelled on the independent review issue,
so the source issue is accepted on merge exactly as before and QA never
blocks or reopens it.

- Coolify deploys on merge. The deployed app must expose the commit it runs:
  `GET <healthUrl>` returns `{ "commit": "<sha>" }`. In Coolify this comes
  from the predefined `SOURCE_COMMIT` variable (verify it reaches the running
  application). Taskboard does this itself: the optional server env
  `SOURCE_COMMIT` is reported by `/healthz` as `{ "status": "ok", "commit":
  <value|null> }`. This is the only per-project app change and needs no
  Coolify API token.
- `pull_requests.merge_commit_sha` is written from the merged webhook. The
  merge observation keeps `head.sha` as acceptance evidence.
- The factory profile `qaProfile` is `{ healthUrl, appUrl, deployTimeoutMs?
  (60 000 to 3 600 000, default 900 000), notes? (at most 2000) }`, validated
  on write and edited in the Projects factory form. Secrets stay in the
  runner-side env file.
- When a source **implement** order is accepted (auto or manual) and the
  profile has a `qaProfile` and every PR artifact of the delivery has a
  `merge_commit_sha`, the server creates, once per source order (unique
  `qa_requests.sourceOrderId`), a top-level issue `QA: <KEY> <title>`
  `related_to` the source, with one queued `qa` order. Creation runs after the
  acceptance commit and is idempotent and best-effort. Merges recorded before
  the migration have no `merge_commit_sha` and get no QA. `qa` orders are never
  created by generic approval or revision.
- QA snapshot: objective "Verify <KEY> on the deployed app", criteria copied
  from the source, one required `qa_report` report artifact, the factory
  profile default model policy, factory fields as for review orders, and
  `qaTarget { sourceIssueKey, mergeCommitShas[{repositoryId, sha}], healthUrl,
  appUrl, deployTimeoutMs }`. The work payload carries `sourceIssueKey` and
  `qaTarget`.
- Roles: `qa` takes only `qa` orders; implementer and reviewer never take
  them; an unset role may take any kind.
- The runner, before provisioning or spawning, polls `healthUrl` (GET, 10 s
  timeout, every 15 s, lease heartbeats continuing) until the JSON `commit`
  matches a merge commit. Match is case-insensitive and a prefix of at least 7
  characters matches in either direction; any one of `mergeCommitShas` is
  enough. On `deployTimeoutMs` it releases non-retryable
  `deploy_not_observed`: the order is `held` with that hold reason, shown in
  `/work` needsAttention, no child is spawned and no defect issue is opened
  for an environment problem.
- The QA child tests the changed path plus one neighbouring flow against
  `appUrl`, read-only, with one check per criterion plus `qa_report`. Each
  defect is a `followups` entry (repro, expected vs actual) through
  `create_followup`, linked `related_to` the **source** issue and auto-queued,
  so it enters the pipeline at refine.
- The QA order auto-accepts when the report is complete (a failing check is a
  finding, not missing evidence) and the QA issue becomes `done`. A failing
  check never reopens the source. A project without `qaProfile` creates no QA.
- Workspace: a detached checkout at the merge commit in
  `issues/<sourceKey>/.qa/<repoSlug>/`, skills in `.qa/.skills/qa/`. After the
  runner successfully submits the QA outcome it removes the source issue
  workspace `issues/<sourceKey>/` (branch worktrees, `.review/`, `.qa/`):
  only clean worktrees whose HEAD is contained in a remote branch, never
  forced. Anything else is retained and reported.
- Webhooks from Coolify are not used. Polling the app's own health endpoint
  works for any host and is the single source of truth for "deployed".

## 5. Refine every issue

Built in slice 5.

- In a project with a factory profile, every eligible backlog leaf with
  `issues.refined_at` null is auto-queued as a `refine` order first. Its
  model policy is the profile's `refineModelPolicy`, falling back to
  `defaultModelPolicy`; with neither, refine cannot name the explicit policy
  it requires, so the issue is queued as `implement` directly. Sub-issues,
  issues that already had implement/research work, and review/QA issues are
  never refined. Projects without a profile are unchanged. Follow-up issues
  (for example from QA) start unrefined, so they are refined too.
- The refine child reads the issue and the code, then edits the issue in
  place through its proposal (the shared apply core):
  - every owner-written criterion stays verbatim; each proposed criterion not
    already present (case-insensitive) is appended as `(agent) <text>`;
  - the description gets one short block (scope, out of scope, test plan)
    fenced by `<!-- refine -->` / `<!-- /refine -->`; a later refine replaces
    the block instead of stacking another;
  - children only when the work cannot ship as one reviewable pull request
    (at most 5); children are created already refined.
- Applying sets `refined_at`, bumps the scope version, and the issue
  re-enters auto-queue as `implement` (or its children are queued).
- If the issue is `autonomous` and the proposal has no `unresolvedDecisions`
  (and no apply blocker), the server applies it right after the delivery
  commits, as the system. The pending state under the proposal lock is the
  exactly-once guard; no receipt is written because receipt owner keys are
  limited to users and tokens. Otherwise the proposal stays pending and shows
  up in `/work` needsAttention as an owner-review item.
- When a product decision is genuinely needed the agent writes a `question`
  outcome (options and a recommended default) instead of submitting; the
  answer re-queues the same refine order. It never asks about anything
  answerable from the code or best practice.
- The owner can edit the issue at any time before implement starts; the
  existing queued-snapshot rebuild covers that.
- `startMode: human_gated` still stops after refine for owner approval.

## 6. Skills

Skill packs stay as built in slice 1 (pinned git pack, per-role skill ids,
materialized into the run). Skill ids are now chosen by stage, not only by
agent role:

| Stage | Chosen when | Default skills |
|---|---|---|
| refine | `refine` order | `grilling` (asks only decision questions), `domain-modeling` |
| implementer | other `implement`/`research` orders | `pre-pr-gate` |
| fix | `implement` order carrying repair feedback (review, CI, conflict); falls back to the `implementer` ids when none are set | `own-pr-shepherd` |
| reviewer | `review` order | `code-review` or `team-pr-review` |
| qa | `qa` order | `post-deploy-qa` |

`roleSkillIds` gains optional `refine` and `fix` keys, `skillIndex.role`
reports the stage, and skills materialize into
`<issue workspace>/.skills/<stage>/`, outside every git tree (excluded via the
worktree's `info/exclude`). In factory runs the implementer skips the
in-session independent reviewer subagent of `pre-pr-gate`, because the
review stage is the independent review; the always-on rule file states this.

## 7. Models and usage caps

| Stage | Default model | Why |
|---|---|---|
| refine | Claude Opus | Few, short, high leverage |
| implement / fix | Grok | High volume |
| review | Claude Sonnet | Different family from the author |
| qa | Grok | Long, browser-heavy |

- One runner process per model, not per role: the Claude runner takes
  refine + review, the Grok runner takes implement + research + qa. What an
  agent takes is its registered model profile's `allowedKinds` combined with
  its factory role; a null role takes any kind the profile allows (including
  `review` and `qa`), and the legacy `implementer`, `reviewer` and `qa`
  roles keep working unchanged. Recommended setup: role unset, Claude
  `allowedKinds` `[refine, review]`, Grok `[implement, research, qa]`.
  Distinct-agent review still holds because Claude and Grok are different
  agents and tokens. The skill index is built from the order's stage
  whenever the snapshot carries a skill pin or skill ids, with or without a
  role.
- New runner settings `RUNNER_MAX_RUNS_PER_WINDOW` (optional; unset = no cap)
  and `RUNNER_USAGE_WINDOW_MS` (default 5 h, minimum 60 s). The supervisor
  counts spawned children in a sliding window, persisted to
  `<RUNNER_MANAGED_WORKSPACE_ROOT>/.usage/<agentId>.json` so a restart does
  not reset it (the cap therefore requires the managed workspace root). When
  the window is full the runner stops claiming, logs once per pause with the
  resume time, and sleeps (at most 5 minutes per sleep) until the oldest
  start ages out. It never falls back to another model. Suggested Claude
  setting: 8 runs per 5 h, concurrency 1.
- `--env-file <path>` (or `RUNNER_ENV_FILE`) lets two runners share one
  checkout with separate env files; `runner.*.env` is gitignored.
- No orchestrator LLM. Taskboard state transitions decide the next stage.

## 8. Runner on Ubuntu

Documented in `docs/runner.md` ("Running on a server (Ubuntu)"), no code beyond section 1's clone-from-remote and section 7's flags:

- one Linux user `taskboard-runner`, no production secrets on the box;
- one systemd template unit `taskboard-runner@.service` instantiated as
  `claude` and `grok`, `Restart=always`, each with its own env file passed
  with `--env-file`;
- git push credentials: a bot GitHub account or fine-grained token scoped to
  the factory repositories;
- agent CLIs authenticated under that user's `HOME`.

## Removals and freezes

- Remove: separate review issues, per-run run directories, leftover-file
  copy, the one-role-per-process limit.
- Freeze (keep, no new work): wake hints, cost/usage metrics, model pricing
  assertions, Insights managed outcomes.
- Keep: leases, receipts, fenced runs, delivery evidence, digest-bound
  review, cycle cap, context budget.

## Data model changes

- `issues.work_branch` text null.
- `work_orders.kind` adds `qa`.
- `qa_requests` (unique `source_order_id`, unique `qa_issue_id`, `qa_order_id`):
  the exactly-once guard linking a source order to its QA issue and order.
- `pull_requests.merge_commit_sha` text null, written from the merged
  webhook's `pull_request.merge_commit_sha`. Used only as the QA deploy
  target. The merge observation keeps `pull_request.head.sha` and stays the
  acceptance evidence.
- `review_requests.github_review_id` bigint null; review issue columns become
  nullable, then dropped after migration of existing rows.
- `issues.refined_at` timestamp null.
- `project_factory_profiles`: `refineModelPolicy` jsonb null; `qaProfile`
  shape fixed by Zod; `roleSkillIds` gains `refine`, `fix`.
- `work_orders.hold_reason` values add `deploy_not_observed`,
  `merge_conflict`.

## Slices (one PR each, in order)

1. **Issue workspace + stable branch** (sections 1, 8 clone-from-remote).
   Done when: a crash mid-implement resumes in the same directory; a
   `changes_requested` repair pushes to the same branch and PR.
2. **Review on the source issue + GitHub review posting** (section 2).
   Done when: a review posts inline comments on the PR once per digest and
   Taskboard shows a one-line summary with a link.
3. **Auto-merge + CI-red repair + conflict handling** (section 3).
4. **Post-deploy QA** (section 4). Done when: a merged change on a Coolify
   app is tested only after `/healthz` reports the merge SHA, a finding
   opens a linked issue that enters the pipeline, and the finished issue's
   workspace is removed.
5. **Refine-first** (section 5) and stage skill keys (section 6).
6. **Mixed-kind runners + usage cap** (section 7) and the Ubuntu runbook.

Each slice updates the docs its rows in the AGENTS.md documentation table
require, ships its migration, and is validated against the test database.

## Non-goals

- An LLM orchestrator or planner agent.
- Taskboard-side CI or merge gates beyond what GitHub enforces.
- Coolify API integration or Coolify webhooks.
- Sandboxing agent processes.
- Preview-deployment QA before merge (possible later via Coolify PR previews).
