# GitHub integration

GitHub support is optional. With `GITHUB_APP_ID` or `GITHUB_APP_PRIVATE_KEY` unset, the app client is a stub: boot still succeeds, installation listing reports `configured: false`, and API calls that need GitHub return a not-configured error. Empty strings count as unset. The webhook is separate: with `GITHUB_WEBHOOK_SECRET` unset, `POST /webhooks/github` rejects every delivery with `401`.

Set all three variables to turn the integration on. The private key may be a PEM with newlines escaped as the two characters `\` and `n`; the client turns those into real newlines. A multi-line PEM also works.

## GitHub App setup

Do this only when you want pull-request linking. The private key and webhook secret belong in the host environment (Coolify env, or a local `.env` that is not committed), never in the repo.

1. On GitHub: **Settings → Developer settings → GitHub Apps → New GitHub App**. Set the homepage URL to `https://<domain>`.
2. **Webhook.** URL: `https://<domain>/webhooks/github`. Secret: the same value as `GITHUB_WEBHOOK_SECRET`. Subscribe to the **Pull request** (`pull_request`), **Check suite** (`check_suite`), and **Status** (`status`) events.
3. **Permissions.** Repository permissions → **Metadata: Read** (GitHub requires this), **Pull requests: Read and write** (read for linking; write so the App can post independent-review verdicts as pull request reviews), **Contents: Read and write** (GitHub requires it to merge a pull request through the API), **Checks: Read**, and **Commit statuses: Read**. Nothing else. Code is pushed by the runner's own git credentials, never by the App. Linking alone works with Metadata and Pull requests read; without write access verdicts are still recorded in Taskboard and simply not posted, and without Contents write the factory merge below is refused by GitHub.
4. Generate a private key (the `.pem` download). Set `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, and `GITHUB_WEBHOOK_SECRET` in the environment.
5. Install the app on the account or organization and choose the repositories Taskboard should see. After the app is configured, **Settings → GitHub App** in Taskboard lists those installations. Register the repositories Taskboard should attach to issues (a webhook only links a pull request when the GitHub repository id matches a registered repository).

Deploy-time ordering (domain, TLS, then the app) is in [Deployment](deployment.md). Variable definitions are in [Configuration](configuration.md).

## What a delivery does

`POST /webhooks/github` is outside session and CSRF auth. Authenticity is the HMAC-SHA256 signature in `x-hub-signature-256` over the **raw** body, checked before any JSON parse.

- Unsigned, missing, or wrong secret: `401` and `{"error":"Invalid signature"}`. This includes the case where `GITHUB_WEBHOOK_SECRET` is unset. The handler does not parse JSON first.
- Body larger than 5 MiB: `413` before the signature check.
- Signed, but not a `pull_request`, `check_suite`, or `status` event, a `pull_request` action other than `opened`, `reopened`, `synchronize`, or `closed`, a `check_suite` action other than `completed`, or a `status` in state `pending`: `204` with no body.
- Signed `pull_request` for a repository that is not registered (no row with that GitHub repository id): `204`.
- Signed, handled delivery that Taskboard accepts: `200` and `{"ok":true}`.

Handled actions are `opened`, `reopened`, `synchronize`, and `closed`. On `closed`, a pull request with `merged: true` is stored as `merged`; otherwise it is `closed`. A completed `check_suite` (repository registered, `head_sha` present) answers `200` and re-evaluates the submitted deliveries that claim that head SHA, as does a `status` event that is no longer `pending`; see [Merge and CI repair](#merge-and-ci-repair).

## How issue keys are found

`src/server/lib/prLink.ts` reads keys from the pull request branch, title, and body. Prefixes are the `keyPrefix` values of projects that exist at delivery time.

- **Branch.** The branch name must start with `<prefix>-<number>`, optionally followed by a hyphen and more text. `IS-15-fix-auth` yields `IS-15` when `IS` is a project prefix. A branch that merely contains a key later in the name does not match this rule.
- **Title and body.** A key matches as a whole word: prefix, hyphen, digits, bounded by word boundaries (`IS-15` inside a sentence counts). Matching is case-insensitive; stored keys are uppercase. A review or QA step key such as `IS-15-R1` or `IS-15-Q1` is not read as `IS-15`, so `Fixes IS-15-R1` neither links nor closes the source. An existing numeric step key is ignored because that issue is a step, not a task.

Each candidate that matches an existing issue is linked to the pull request. Unknown keys are skipped.

### Linking vs. recording a merge (TB-10/TB-12)

Linking and recording a merge are distinct. Every key above links the pull request to the issue for visibility (a `pr_linked` activity), but only some mentions are eligible on merge:

| Mention | Links? | Merge recorded? |
|---|---|---|
| Branch prefix (`IS-15-fix-auth`) | Yes | Yes |
| Closing reference in title/body — a closing keyword (`close`/`closes`/`closed`/`fix`/`fixes`/`fixed`/`resolve`/`resolves`/`resolved`, case-insensitive) immediately followed by the key, e.g. `Fixes IS-15`. A comma/`and` list after one keyword (`Fixes IS-15, IS-16 and IS-17`) covers every key in the list. Title and body are parsed separately, each line independently: the list continues only across an explicit comma or `and` separator (horizontal whitespace around the separator is allowed), never across a bare space, a newline (LF/CR/CRLF, including blank lines), or the title/body boundary — so `Fixes IS-15` as the title plus `IS-16 is tracked separately.` as the body closes only `IS-15`, and `Fixes IS-15 IS-16` on one line closes only `IS-15`. | Yes | Yes |
| Plain title/body mention (e.g. a follow-up filed as `IS-16`, or `See IS-15`) | Yes | No — no `pr_merged` activity is recorded |

So naming follow-up issues in a pull request body is safe: they show as linked, but merging records no `pr_merged` activity for them. Eligibility is recomputed from each delivery's payload (`classifyPrIssueKeys` in `src/server/lib/prLink.ts`, enforced in the pull-request service's `applyPullRequestMerged`): a redelivered `closed`/`merged` webhook re-derives the same observation set from its branch/title/body. Manually linking a pull request to an issue (REST/MCP) is an intentional association — calling the merge rule without a transition set records the merge on every explicitly linked issue. A merge never moves issue status.

## `onPrMerged`

Each project still stores an `onPrMerged` setting (`none`, `review`, or `done`; default `review`). On managed projects a merge never applies that rule as a status move. The webhook records `pr_merged` for eligible issues and stores a verified merge observation. Delivery acceptance is the managed evidence path.

The observation runs only when the stored pull request state is `merged`, and only for transition-eligible issues (branch key or closing references — see "Linking vs. transitioning on merge" above). Plain title/body mentions stay linked but are left untouched, with no `pr_merged` activity. Already `done` or `cancelled` issues are likewise left entirely untouched. For every other eligible issue the merge is recorded exactly once as a `pr_merged` activity. Status stays unchanged.

Applying a merge is idempotent per issue and pull request. A second delivery for the same pair does not insert another `pr_merged` activity (so it also cannot fire a `pr_merged` automation again or produce a second Inbox merge item, which is derived from that activity). That covers a redelivery after a crash between saving the pull request and applying the rule. Concurrent identical deliveries are serialized the same way: the stored pull-request row is locked and its `merged` state verified before the per-pair check/insert runs, so exactly one delivery records the merge, however the deliveries interleave. Calling the merge rule for a pull request not stored as `merged` is a no-op.

`merged` is terminal for a pull request: once stored as merged, later non-merged payloads are ignored as stale — a late `opened`/`reopened`/`synchronize` or closed-unmerged delivery arriving out of order does not downgrade the stored state, overwrite its title/branch, or create new links from its outdated branch/title/body, and late GitHub enrichment fetched before the merge landed is ignored the same way. A merged redelivery still updates the stored row and re-runs the idempotent observation.

A merge does not withdraw an open structured question.

### Verified merge observations and managed reconciliation

The webhook merge is evidence for delivery reconciliation — the webhook never moves a managed issue by itself (submission, not the webhook, moved it to `review`).

Every valid merged delivery for a registered repository also stores a **verified merge observation** (`pull_request_merge_observations`, one row per pull request): the delivery's `pull_request.head.sha` (stored lowercased) and the time Taskboard observed it. Key facts:

- The observation is written even when no issue is linked yet, so a pull request merged before its delivery exists still converges later. The first observation wins: redeliveries preserve it, and stale open/reopened/synchronize deliveries after a merge are ignored as above.
- Only `pull_request.head.sha` is recorded as the merge observation — never the merge commit SHA. The merged webhook's `pull_request.merge_commit_sha` is stored separately on the pull request row (`pull_requests.merge_commit_sha`, 40-hex, first write wins) and is used only as the post-deploy QA target (see [Architecture](architecture.md#post-deploy-qa)); it is never acceptance evidence. A merged delivery whose head SHA is missing or not a full 40-hex commit SHA still records `pr_merged` when eligible, but stores no observation and therefore cannot certify a managed delivery.
- Pull-request **display** state is not evidence: a manual link or GitHub enrichment that shows `merged` never writes an observation.

A submitted managed delivery is (re-)evaluated by the reconciler (`reconcileDelivery`) after submission commits, on every merged webhook delivery (including redeliveries whose observation already exists), and through an explicit admin retry per project. Automatic acceptance (`submitted` → `accepted`/`done`) happens only when **all** gates pass:

- the order is an `implement` or `research` order in `submitted` state, at the same scope version as the issue and the delivery;
- no open structured question is pending (a merge never withdraws one on managed work);
- the approved snapshot does not require human review;
- `onPrMerged` `review`/`none` does not hold an otherwise complete auto-queued delivery (`policy_not_done` applies only when the snapshot requires human review);
- if the approved snapshot requires independent review (`requiresIndependentReview`) or the owner requested one for this delivery, a **passing verdict from a different agent** is recorded against the exact revision digest (delivery, checks, artifacts and claimed PR heads). A verified merge alone never completes such a delivery, the delivering agent's self-approval never substitutes, and a verdict for a changed head or a replacement delivery is stale (`independent_review_stale`) — while a current pass meets only this gate and never bypasses verified-PR evidence (`required_pr_unverified`), human review where required, or any other gate above; manual owner acceptance is blocked by the same reasons until the gate is met or the delivery is revised;
- every declared check passes (agent-reported evidence, not independent CI); and
- every required pull-request artifact is **verified**: a merge observation exists for the artifact's repository + pull-request number whose head SHA equals the artifact's claimed `headSha` (case-insensitive), provenanced by the delivery's explicit artifact binding or by a classification link (branch key / closing reference recorded as `pr_merged`). A manual link alone and a plain title/body mention certify nothing, and extra linked PRs never count toward the required set. `closed` without merge leaves the delivery submitted/pending, awaiting revision. Research work with a complete report can auto-accept without a pull request.

On managed projects, `pr_merged` automations apply through a unique (issue, pull request, rule) receipt written in the same transaction as their effects and marker; status/assignment actions are skipped (recorded as `skippedActionTypes`), so a rule can never force managed work to done.

`complete_issue` refuses every project. Finish managed work with `submit_work`. The webhook records the merge; it does not accept the delivery.

When merged work cannot pass the evidence gates (the merged head differs from the delivered one, or the merge came after a held or cancelled order), the owner can complete the issue with **Mark as shipped** on the issue page. It needs a linked merged pull request and records no acceptance; see [Mark as shipped](architecture.md#mark-as-shipped).

## Independent review on GitHub

After an independent review verdict is recorded, the server posts it once per review request to each open pull request in the reviewed delivery, as the App (so GitHub accepts `APPROVE` and `REQUEST_CHANGES`, which it refuses from the PR author's own account). The review is anchored to the artifact's claimed head SHA, and its body starts with the Taskboard issue key and the verdict:

| Verdict | GitHub review event |
|---|---|
| `changes_requested` | `REQUEST_CHANGES` — one inline comment per finding that has a `path` and `line`; the other findings are listed in the body |
| `pass` | `APPROVE` with the reviewer's summary |
| `inconclusive` | `COMMENT` |

If GitHub answers `422` (an inline line is not part of the diff), the post is retried once with every finding rendered in the body instead. The review id and URL are stored on the review request (`github_review_id`, `github_review_url`), written only while still unset, so a retry never posts twice. Posting happens after the verdict transaction commits, outside any lock. A missing or unconfigured App, a repository without a GitHub full name, or a GitHub failure never undoes or blocks the verdict; the explicit `POST /api/v1/work/projects/:id/reconcile` retry posts decided reviews (at most 25, decided within the last 7 days, on still-open pull requests) that have no review id yet. A delivery with several PR artifacts records the first successful review; a failure on a later PR is logged and not retried.

The source issue gets one short system comment (verdict, finding count, one-line summary, PR link). The repair order's prompt carries the findings and the review URL and tells the agent to push to the issue's work branch and not open a new pull request.

## Merge and CI repair

Taskboard merges approved pull requests itself instead of enabling GitHub auto-merge, which stays armed across later pushes and could merge an unreviewed fix commit. For a submitted implement delivery with an open pull request artifact, the merge gate holds only when all of these are true:

1. The project's factory profile exists and `autoMerge` is on (default on; the checkbox is under **Advanced factory settings** on the project's page). A project without a factory profile is never auto-merged.
2. A decided `pass` independent review is bound to the delivery's current revision digest (a stale or different-agent pass does not count).
3. The delivery gate verdict has no blocking reason other than the missing merge evidence (`required_pr_unverified`). Human-review requirements, failing declared checks, scope changes and open decisions all keep the merge from happening.
4. Checks are green on the artifact's claimed head SHA: every check run completed as `success`, `neutral` or `skipped`, and the combined commit status is `success` or has no statuses, **and at least one check run or commit status succeeded**. Queued or running checks mean "wait"; nothing happens until a later trigger.

**No passing check.** A head with no check runs and no statuses, or with only `skipped` and `neutral` runs, is never auto-merged; there is no setting to bypass this. Every commit is in that state for a moment after a push, and a repository without CI stays in it. When everything else in the gate holds, Taskboard records the wait, the issue page shows **No passing checks, not auto-merged**, and the home overview lists the issue under needs attention. A later `check_suite` or `status` trigger (or the reconcile sweep) merges it once a check passes; otherwise merge the pull request yourself on GitHub, and the `closed` webhook records the merge as usual. A conflicting branch is still sent back for a rebase, because GitHub runs no `pull_request` workflows on it. When GitHub has not yet computed whether the branch conflicts, Taskboard asks again after 1 and 2 seconds, then after 30 seconds, 2 minutes and 10 minutes. Those later looks are in-memory timers that a server restart drops; after that, run the reconcile call below.

The gate only sees what has registered on the commit. If one fast check succeeds before another system has reported at all, the head looks green. To close that window, mark the checks that matter as required in branch protection (see below).

Then the server calls `PUT /repos/{owner}/{repo}/pulls/{n}/merge` with `merge_method: squash` and `sha` set to the claimed head SHA. GitHub refuses the merge when the head moved, and Taskboard never retries against a moved head. Each (pull request, head SHA) is claimed once in `pull_request_merge_requests` before the call, so concurrent triggers and redelivered webhooks cannot merge twice. A delivery with several pull requests merges only when every one is green, and merges them in order. The normal `closed`/merged webhook then records the verified merge observation and the delivery is accepted unchanged.

Triggers: a `pass` review being published, a completed `check_suite` or a finished `status` for a claimed head SHA, and the explicit `POST /api/v1/work/projects/:id/reconcile` sweep (at most 25 submitted implement orders; it is also the only trigger that retries a head whose merge ended in an error). A missing or unconfigured App skips everything.

**CI repair.** When the pull request's current head SHA has failing checks (`failure` or `timed_out`; cancelled and action-required runs only block the merge), Taskboard fetches up to 10 failing check runs (name, output title and summary, 2 KiB each) and runs the same factory revision as a `changes_requested` review: the submitted order is superseded and a replacement is queued, with the failures in its prompt under "CI failures on <sha7>". It counts as a factory cycle against the cap (reaching it holds the order with `factory_cycle_cap`) and the issue gets one short system comment ("CI failed on <sha7>: <check names>"). Idempotent per delivery and head SHA, so a redelivered `check_suite` never revises twice. This does not need a review verdict first.

**Merge conflicts.** When GitHub reports `mergeable_state: dirty`, or refuses a merge with `405`/`409` and the pull request is then `dirty`, one revision is queued with the single finding "Rebase `<branch>` on `<default branch>` and resolve conflicts; push to the same branch." It counts as a factory cycle, at most one per delivery. Any other merge refusal (not mergeable for another reason such as branch protection, head moved, GitHub errors) records its class on the merge request row, posts one short system comment, and is not retried by webhooks; run a reconcile to retry.

A conflict is also repaired **before the review**, so no review run is spent on code that has to change (GitHub runs no `pull_request` CI on a conflicting pull request, so no check event would report it). Taskboard reads mergeability right after a submission, and again for the repository's submitted deliveries (newest 25) when a `pull_request` webhook reports another pull request merged there (once more after 30 seconds, because GitHub can still report the old state). The repair happens only when `autoMerge` is on, the order requires independent review, the delivered head is still the open head, and nothing but the review and the missing merge evidence blocks the delivery gate. A queued review is cancelled; a review that is running or waiting for an answer is left to finish, and the repair then follows its verdict. Unknown mergeability is retried on the same schedule as under **No passing check**, with the same restart caveat. A push straight to the default branch triggers no such look.

**Branch protection (optional).** Required status checks on the default branch are compatible: Taskboard's check gate waits for the same checks, and GitHub refuses a merge while one is missing. A required approving review may block the API merge because the App's `APPROVE` review might not satisfy your rules, so leave required approvals off (or let the App bypass them) when Taskboard should merge.

**Reconcile is manual.** Nothing schedules `POST /api/v1/work/projects/:id/reconcile` and the web app has no button for it: it runs only when the owner calls it with a session. A merge GitHub refused stays refused until then.

**Requiring a check such as `ci`.** GitHub then refuses a merge until that check has passed on the head, which also covers other checks succeeding before it registers. Taskboard evaluates only what has registered, so it can attempt a merge in that gap (an aggregate job that `needs` others appears late); GitHub answers `405`, the refusal is recorded, webhooks do not retry it, and you either merge on GitHub or call reconcile. Do not enable **Require branches to be up to date before merging**: each merge would leave the other open pull requests behind, their merges would be refused the same way, and Taskboard does not update branches (it rebases only on a conflict).

## Test delivery

After the app is installed and the repository is registered:

- A signed `pull_request` delivery that Taskboard handles returns `200` and `{"ok":true}`. A pull request whose branch, title, or body mentions an issue key shows up on that issue. On merge, only the branch-key issue and explicit closing references (`Fixes IS-15`, `Closes IS-15`, …) record `pr_merged` and a verified observation; a key merely mentioned in the title/body (e.g. as a follow-up) is linked but records no merge. Issue status does not change. Redelivering the same merged event is safe (one merge record, even if deliveries run concurrently), and an older open/synchronize delivery arriving after the merge is ignored.
- An unsigned delivery, or one signed with a different secret, returns `401` before the body is parsed as JSON.
- GitHub's ping event is not `pull_request`, `check_suite`, or `status`. A signed ping is acknowledged with `204`, not `200`.

## See also

- [Deployment](deployment.md)
- [Configuration](configuration.md)
- [MCP](mcp.md)
