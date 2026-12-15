# GitHub integration

GitHub support is optional. With `GITHUB_APP_ID` or `GITHUB_APP_PRIVATE_KEY` unset, the app client is a stub: boot still succeeds, installation listing reports `configured: false`, and API calls that need GitHub return a not-configured error. Empty strings count as unset. The webhook is separate: with `GITHUB_WEBHOOK_SECRET` unset, `POST /webhooks/github` rejects every delivery with `401`.

Set all three variables to turn the integration on. The private key may be a PEM with newlines escaped as the two characters `\` and `n`; the client turns those into real newlines. A multi-line PEM also works.

## GitHub App setup

Do this only when you want pull-request linking. The private key and webhook secret belong in the host environment (Coolify env, or a local `.env` that is not committed), never in the repo.

1. On GitHub: **Settings → Developer settings → GitHub Apps → New GitHub App**. Set the homepage URL to `https://<domain>`.
2. **Webhook.** URL: `https://<domain>/webhooks/github`. Secret: the same value as `GITHUB_WEBHOOK_SECRET`. Subscribe to the **Pull requests** (`pull_request`) event only.
3. **Permissions (minimal).** Repository permissions → **Metadata: Read** (GitHub requires this) and **Pull requests: Read**. Nothing else.
4. Generate a private key (the `.pem` download). Set `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, and `GITHUB_WEBHOOK_SECRET` in the environment.
5. Install the app on the account or organization and choose the repositories Taskboard should see. After the app is configured, **Settings → GitHub App** in Taskboard lists those installations. Register the repositories Taskboard should attach to issues (a webhook only links a pull request when the GitHub repository id matches a registered repository).

Deploy-time ordering (domain, TLS, then the app) is in [Deployment](deployment.md). Variable definitions are in [Configuration](configuration.md).

## What a delivery does

`POST /webhooks/github` is outside session and CSRF auth. Authenticity is the HMAC-SHA256 signature in `x-hub-signature-256` over the **raw** body, checked before any JSON parse.

- Unsigned, missing, or wrong secret: `401` and `{"error":"Invalid signature"}`. This includes the case where `GITHUB_WEBHOOK_SECRET` is unset. The handler does not parse JSON first.
- Body larger than 5 MiB: `413` before the signature check.
- Signed, but not a `pull_request` event, or a `pull_request` action other than `opened`, `reopened`, `synchronize`, or `closed`: `204` with no body.
- Signed `pull_request` for a repository that is not registered (no row with that GitHub repository id): `204`.
- Signed, handled delivery that Taskboard accepts: `200` and `{"ok":true}`.

Handled actions are `opened`, `reopened`, `synchronize`, and `closed`. On `closed`, a pull request with `merged: true` is stored as `merged`; otherwise it is `closed`.

## How issue keys are found

`src/server/lib/prLink.ts` reads keys from the pull request branch, title, and body. Prefixes are the `keyPrefix` values of projects that exist at delivery time.

- **Branch.** The branch name must start with `<prefix>-<number>`, optionally followed by a hyphen and more text. `IS-15-fix-auth` yields `IS-15` when `IS` is a project prefix. A branch that merely contains a key later in the name does not match this rule.
- **Title and body.** A key matches as a whole word: prefix, hyphen, digits, bounded by word boundaries (`IS-15` inside a sentence counts). Matching is case-insensitive; stored keys are uppercase.

Each candidate that matches an existing issue is linked to the pull request. Unknown keys are skipped.

### Linking vs. transitioning on merge (TB-10/TB-12)

Linking and the `onPrMerged` status transition are distinct. Every key above links the pull request to the issue for visibility (a `pr_linked` activity), but only some mentions are eligible on merge:

| Mention | Links? | Merge recorded / transitions? |
|---|---|---|
| Branch prefix (`IS-15-fix-auth`) | Yes | Yes |
| Closing reference in title/body — a closing keyword (`close`/`closes`/`closed`/`fix`/`fixes`/`fixed`/`resolve`/`resolves`/`resolved`, case-insensitive) immediately followed by the key, e.g. `Fixes IS-15`. A comma/`and` list after one keyword (`Fixes IS-15, IS-16 and IS-17`) covers every key in the list. Title and body are parsed separately, each line independently: the list continues only across an explicit comma or `and` separator (horizontal whitespace around the separator is allowed), never across a bare space, a newline (LF/CR/CRLF, including blank lines), or the title/body boundary — so `Fixes IS-15` as the title plus `IS-16 is tracked separately.` as the body closes only `IS-15`, and `Fixes IS-15 IS-16` on one line closes only `IS-15`. | Yes | Yes |
| Plain title/body mention (e.g. a follow-up filed as `IS-16`, or `See IS-15`) | Yes | No — status is unchanged and no `pr_merged` activity is recorded |

So naming follow-up issues in a pull request body is safe: they show as linked, but merging does not move them and records no `pr_merged` activity for them. Eligibility is recomputed from each delivery's payload (`classifyPrIssueKeys` in `src/server/lib/prLink.ts`, enforced in the pull-request service's `applyPullRequestMerged`): a redelivered `closed`/`merged` webhook re-derives the same transition set from its branch/title/body. Manually linking a pull request to an issue (REST/MCP) is an intentional association — calling the merge rule without a transition set applies it to every explicitly linked issue.

## `onPrMerged`

Each project has an `onPrMerged` setting:

| Value | When a linked pull request is merged |
|---|---|
| `none` | Status does not change, but the merge is still recorded (see below). |
| `review` | Status becomes `review`. This is the default for a new project. |
| `done` | Status becomes `done`. |

The rule runs only when the stored pull request state is `merged`, and only for transition-eligible issues (branch key or closing references — see "Linking vs. transitioning on merge" above). Plain title/body mentions stay linked but are left untouched, with no `pr_merged` activity. Already `done` or `cancelled` issues are likewise left entirely untouched. For every other eligible issue the merge is recorded exactly once as a `pr_merged` activity: under `none` the status is unchanged but the activity is still written (TB-12 — `none` means "do not transition", not "pretend the merge never happened", so inbox/insights consumers can see the merge event), and when the issue is already at its target (for example already `review` with setting `review`), status is unchanged but the merge is still recorded once.

Applying a merge is idempotent per issue and pull request. A second delivery for the same pair does not change status again and does not insert another `pr_merged` activity (so it also cannot fire a `pr_merged` automation again or produce a second Inbox merge item, which is derived from that activity). That covers a redelivery after a crash between saving the pull request and applying the rule. Concurrent identical deliveries are serialized the same way: the stored pull-request row is locked and its `merged` state verified before the per-pair check/insert runs, so exactly one delivery applies the rule and records the merge, however the deliveries interleave. Calling the merge rule for a pull request not stored as `merged` is a no-op.

`merged` is terminal for a pull request: once stored as merged, later non-merged payloads are ignored as stale — a late `opened`/`reopened`/`synchronize` or closed-unmerged delivery arriving out of order does not downgrade the stored state, overwrite its title/branch, or create new links from its outdated branch/title/body, and late GitHub enrichment fetched before the merge landed is ignored the same way. A merged redelivery still updates the stored row and re-runs the idempotent rule application.

When the merge does move an issue, it goes through the shared lifecycle transition logic: any claim lease stamps are cleared, and an issue that was `blocked` with an open structured question has that question closed as `withdrawn` (never recorded as answered) because the merge retires the block. Under `none` there is no status move, so an open question stays open and only the merge is recorded.

### Verified merge observations and managed reconciliation

Legacy projects behave exactly as above. Managed projects instead treat the webhook merge as evidence for delivery reconciliation — the webhook never moves a managed issue by itself (submission, not the webhook, moved it to `review`).

Every valid merged delivery for a registered repository also stores a **verified merge observation** (`pull_request_merge_observations`, one row per pull request): the delivery's `pull_request.head.sha` (stored lowercased) and the time Taskboard observed it. Key facts:

- The observation is written even when no issue is linked yet, so a pull request merged before its delivery exists still converges later. The first observation wins: redeliveries preserve it, and stale open/reopened/synchronize deliveries after a merge are ignored as above.
- Only `pull_request.head.sha` is recorded — never the merge commit SHA. A merged delivery whose head SHA is missing or not a full 40-hex commit SHA still applies the legacy merge handling, but stores no observation and therefore cannot certify a managed delivery.
- Pull-request **display** state is not evidence: a manual link or GitHub enrichment that shows `merged` never writes an observation.

A submitted managed delivery is (re-)evaluated by the reconciler (`reconcileDelivery`) after submission commits, on every merged webhook delivery (including redeliveries whose observation already exists), and through an explicit admin retry per project. Automatic acceptance (`submitted` → `accepted`/`done`) happens only when **all** gates pass:

- the order is an `implement` order in `submitted` state, at the same scope version as the issue and the delivery;
- no open structured question is pending (a merge never withdraws one on managed work);
- the approved snapshot does not require human review;
- the effective merge policy is `done` — the more restrictive of the policy captured in the approved snapshot and the project's current `onPrMerged`, so a later policy change can tighten but never silently relax the approved one (`none`/`review` never auto-accept; non-PR outcomes always need a human);
- if the approved snapshot requires independent review (`requiresIndependentReview`) or the owner requested one for this delivery, a **passing verdict from a different agent** is recorded against the exact revision digest (delivery, checks, artifacts and claimed PR heads). A verified merge alone never completes such a delivery, the delivering agent's self-approval never substitutes, and a verdict for a changed head or a replacement delivery is stale (`independent_review_stale`) — while a current pass meets only this gate and never bypasses verified-PR evidence (`required_pr_unverified`), human review where required, or any other gate above; manual owner acceptance is blocked by the same reasons until the gate is met or the delivery is revised;
- every declared check passes (agent-reported evidence, not independent CI); and
- every required pull-request artifact is **verified**: a merge observation exists for the artifact's repository + pull-request number whose head SHA equals the artifact's claimed `headSha` (case-insensitive), provenanced by the delivery's explicit artifact binding or by a classification link (branch key / closing reference recorded as `pr_merged`). A manual link alone and a plain title/body mention certify nothing, and extra linked PRs never count toward the required set. `closed` without merge leaves the delivery submitted/pending, awaiting revision.

On managed projects, `pr_merged` automations apply through a unique (issue, pull request, rule) receipt written in the same transaction as their effects and marker; status/assignment actions are skipped (recorded as `skippedActionTypes`), so a rule can never force managed work to done.

`complete_issue` on the MCP server does not set status. It posts a summary comment and can link pull request URLs. The webhook is what applies `onPrMerged`.

## Test delivery

After the app is installed and the repository is registered:

- A signed `pull_request` delivery that Taskboard handles returns `200` and `{"ok":true}`. A pull request whose branch, title, or body mentions an issue key shows up on that issue. On merge, only the branch-key issue and explicit closing references (`Fixes IS-15`, `Closes IS-15`, …) transition per `onPrMerged` (and record `pr_merged`, including under `none`); a key merely mentioned in the title/body (e.g. as a follow-up) is linked but does not move. Redelivering the same merged event is safe (one merge record, even if deliveries run concurrently), and an older open/synchronize delivery arriving after the merge is ignored.
- An unsigned delivery, or one signed with a different secret, returns `401` before the body is parsed as JSON.
- GitHub's ping event is not `pull_request`. A signed ping is acknowledged with `204`, not `200`.

## See also

- [Deployment](deployment.md)
- [Configuration](configuration.md)
- [MCP](mcp.md)
