# Autonomous development factory

Date: 2026-12-19  
Status: approved design, awaiting spec review  
Scope: Taskboard managed runner, project workspaces, skill packs, review/fix loop, gated merge, and post-merge QA

## Goal

Turn the managed runner into an autonomous development factory. A human creates work, chooses the start mode, and then stays on the loop: fix broken flows, answer product questions, and intervene when the factory escalates. The factory implements, reviews, repairs, merges, and verifies.

Taskboard remains the control plane. The runner remains the execution plane. Factory behavior is new managed order kinds, project configuration, and supervisor duties on top of the existing lease, receipt, and delivery model.

## Decisions locked in this design

| Decision | Choice |
|---|---|
| Start mode | Chosen per task at creation. `human_gated` keeps today's owner approval. `autonomous` lets the factory start from project defaults. Default is `autonomous`. |
| Merge | Gated auto-merge for autonomous work: independent review `pass`, required CI green, and pre-merge smoke pass. |
| Architecture | Extend the managed control plane. Keep leases, receipts, deliveries, and independent review. |
| First implementation slice | Project workspace, skill binding, owner settings for agents and workspace skills, and the review/fix loop. QA orders and auto-merge ship in later slices. |
| Human role | On the loop. The human does not babysit a healthy cycle. |
| Settings | The owner edits agent and workspace settings in Taskboard. Changes apply to orders approved after the save. A live order keeps its snapshot. |

## Current gaps

The managed runner already claims owner-approved work, provisions isolated worktrees, heartbeats a lease, and maps one child outcome file to `ask_question`, `submit_work`, or `release_work`. Independent review already requires a different agent and token, a detached checkout of the delivered revision, and a verdict bound to a revision digest.

The factory loop is missing:

- `changes_requested` records a fact and waits for a human revision. There is no automatic repair/review cycle.
- Review, implement, and QA are not separate runner roles with separate tokens and skill sets.
- Skills are absent from Taskboard. The operator's `isatanis/agent-skills` pack (`pre-pr-gate`, `own-pr-shepherd`, `team-pr-review`, `post-deploy-qa`, plus the always-on autonomy rule) is not bound to projects or injected into runs.
- Managed workspaces are per-run under a machine-wide root. A project has no durable workspace assembled from its linked repositories.
- GitHub App permissions are Metadata read and Pull requests read. The factory cannot post reviews, read checks as a merge gate, or merge.
- There is no QA order kind, no pre-merge smoke gate, and no post-merge verification run.
- Cycle count, escalation, and a factory attention path do not exist. The inbox already surfaces `needsAttention`, which this design reuses.
- Agent model profiles cannot be edited after registration, and Taskboard has no workspace-level skill picker.

## Architecture

Three planes stay separate:

1. **Control plane (Taskboard server).** Owns issues, start mode, work orders, leases, deliveries, review requests, factory cycles, skill-pack pins, and merge/QA gates. Never spawns agent processes.
2. **Execution plane (runner processes on the operator machine).** Owns process lifecycle, project workspace provisioning, skill materialization, git commit/push, and outcome files. Talks to Taskboard only through MCP.
3. **Forge (GitHub).** Owns pull requests, checks, reviews, and merges. Taskboard stores observations and gates. The GitHub App performs the merge in the auto-merge slice, under a recorded receipt. Implementer children push branches with the operator machine's git credentials.

One supervisor process still owns every managed attempt it claims. Children never claim, heartbeat, submit, or merge. A lost lease is never released. Uncertain acknowledgements replay the same `request_id`.

Factory work uses three registered agents, each with its own token:

| Role | Agent kind | Token | Allowed order kinds |
|---|---|---|---|
| Implementer | `runner` | dedicated implementer token | `implement`, `research`, `refine` |
| Reviewer | `runner` | dedicated reviewer token | `review` |
| QA | `runner` | dedicated QA token | `qa` (new) |

Self-review stays forbidden: the reviewer agent and token must differ from the implementer. QA must also differ from the implementer. One machine may run three runner processes. A single process with mixed roles is out of scope for v1, because review already requires a distinct token.

## Task start

Issue creation (and the later edit surface, while no live order exists) carries `startMode`:

- `human_gated` — current managed approval. The owner snapshots objective, criteria, repositories, artifact roles, model policy, and review requirements. The factory does not start until that approval exists.
- `autonomous` — default. Creating the issue as `todo` + agent, or moving it there, asks the factory starter to build an approval snapshot from project defaults: linked repositories, acceptance criteria on the issue, required artifact roles from the project factory profile, `requiresIndependentReview: true`, and the project's default model policy.

Autonomous start holds for a human when a required default is missing: no acceptance criteria, no linked repository, no factory profile, no matching enabled agent for a required role, or a context-budget overflow. The hold appears in the existing work overview `needsAttention` section.

`human_gated` work still uses gated auto-merge only when the approved snapshot opts into factory merge. Autonomous work uses gated auto-merge by default.

## Pipeline

Healthy autonomous cycle:

1. **Start.** Factory starter writes the approval snapshot, or the owner approves a `human_gated` issue.
2. **Implement.** Implementer runner claims the order, provisions the project run workspace, materializes the project's implementer skills, and spawns the child. The child follows `pre-pr-gate`: run the changed path, one bounded independent self-review, tests, commit, push, open the pull request. The child writes one submission outcome. The runner submits the delivery. The issue moves to `review`.
3. **Independent review.** Submission with `requiresIndependentReview` creates a review issue and `review` order, as today. The reviewer runner provisions a detached checkout of the delivered heads, materializes reviewer skills (`team-pr-review`), and submits a verdict bound to the revision digest.
4. **Repair loop.** `changes_requested` automatically revises the source order with the findings as feedback, queues a new implement attempt, and increments the factory cycle counter. The implementer follows `own-pr-shepherd`: fix valid findings, push, submit a replacement delivery. A changed head invalidates the previous verdict. A new review runs against the new digest.
5. **Pass.** `pass` meets only the independent-review gate.
6. **Pre-merge smoke.** A `qa` order of subtype `pre_merge` checks out the pull-request heads, starts the project with the project's QA profile, and walks the changed path plus one neighbor flow. Failure is treated like `changes_requested`: findings become revision feedback, the cycle counter increments, and the implementer repairs.
7. **CI gate.** Required checks on the claimed head SHAs must be green. Pending checks wait. Failed checks enter the repair loop with the failing check names as findings.
8. **Merge.** When review `pass`, smoke pass, and CI green all hold for the same head SHAs, the factory merges. Merge is receipted and idempotent per pull request + head SHA.
9. **Post-merge QA.** After the verified merge observation, a `qa` order of subtype `post_merge` starts the project at the merge result and runs UI and functional checks (`post-deploy-qa`). Pass records a QA delivery. Fail opens a new `todo` + agent issue linked `related_to` the source, with the findings as the description, and the factory runs that issue as its own cycle.
10. **Accept.** Existing delivery reconciliation still requires verified merge observations, passing checks, and any remaining gates. Post-merge QA pass is an additional factory gate before autonomous acceptance.

`inconclusive` review, a smoke/QA setup failure, a merge conflict, or a missing factory profile holds the cycle for a human.

## Review/fix cycle cap

A factory cycle is one implement delivery plus the review (and, in later slices, smoke) that judges it.

- Cycles 1–4: repair and re-review continue without notifying the human, unless a hold condition fires.
- After the fifth cycle fails to reach `pass` (or smoke pass, once that slice exists): the source order is held with `holdReason: factory_cycle_cap`, the issue stays in `review`, and the human is notified through inbox `needsAttention`.
- The human may revise scope, answer a question, raise the cap for that issue, or cancel.

The cap is per source issue + scope version. A human revision starts a new cap. Retryable runner crashes still use the existing `maxAttempts` backoff and do not consume a review cycle unless a delivery was submitted.

## Skills

A **skill pack** is a git repository of Agent Skills (`SKILL.md` directories), pinned by commit SHA. `isatanis/agent-skills` is the first pack. Additional packs are registered the same way.

Project factory profile stores:

- pack id + pinned SHA
- always-on rule path inside the pack (for `agent-skills`, `skills/agent-onboard/agent-autonomy.md`)
- per-role skill ids:
  - implementer: `pre-pr-gate`, `own-pr-shepherd`, plus any project extras
  - reviewer: `team-pr-review`
  - QA: `post-deploy-qa`
- optional project-local skill directory, copied into the run, never executed from a dirty operator checkout

At spawn the runner materializes the pinned pack into the run workspace under a skills directory the child can read, and appends a short skill index to the prompt: role, skill ids, and filesystem paths. Skills are read from the pinned copy. The runner does not install packs into the operator's global Cursor or Claude skill homes, so two projects cannot leak skills into each other.

Pack scripts run with the child's ordinary user rights. A pack is trusted operator configuration, same trust model as `RUNNER_AGENT_COMMAND`. Updating a pin or the selected skill ids is an owner action in the project workspace settings and applies to orders approved after the change. A live order keeps the pin and skill ids snapshotted at approval.

`rfc-lifecycle`, `stakeholder-draft`, and `weekly-update` stay out of the hot loop. `agent-onboard` is an operator setup skill, not a per-run skill.

## Project workspace

Each managed project gets a factory workspace on the runner machine:

```
<RUNNER_MANAGED_WORKSPACE_ROOT>/projects/<projectSlug>/
  repos/<repoSlug>/          # durable clone or fetch target, never the operator's daily checkout
  runs/<issueKey>-r<runId>/  # per-run worktrees, same isolation rules as today
  skills/<packId>-<sha>/     # pinned materialized packs
```

Provisioning still uses `RUNNER_REPOSITORIES` identity: server repository id, local path, expected `origin`. The durable `repos/` clones are fetch sources for worktrees. The operator's primary checkout stays untouched.

Per run:

- implement/repair: worktrees on `<KEY>-r<runId>-<repoId>`, resume from known-good commits when present
- review: detached, branch-less checkout of delivered heads
- QA: detached checkout of the heads under test (`pre_merge`) or the merge result (`post_merge`)

Cleanup rules stay: remove clean worktrees, retain dirty/unpushed/uncertain paths, never force-delete. Durable project clones and pinned skill copies remain.

The project's linked repositories are the workspace membership. An issue may narrow that set; it may not add a repository outside the project.

## Owner settings

The owner configures the factory from Taskboard. Session routes stay owner-only. Tokens cannot change these settings.

Two surfaces:

1. **Settings → Managed agents.** One card per registered agent.
2. **Project → Factory workspace.** One card per managed project. This is the workspace the runner materializes.

### Agent settings

Each implementer, reviewer, and QA agent exposes:

- display name, enabled, runner label
- factory role: `implementer`, `reviewer`, or `qa`
- capacity (1–16)
- allowed projects and repositories
- allowed task kinds
- model provider
- exact model/version
- reasoning effort, when the provider supports one

Today a registered model profile is immutable, so a mapping change requires a new registration. Factory settings replace that rule: the owner may update provider, exact model, and reasoning effort on the existing agent. The update writes a new profile revision. Orders approved after the save use the new tuple. A live or already approved order keeps the tuple snapshotted at approval. Acquisition still matches the snapshotted tuple exactly. The runner still refuses to spawn when its local command cannot run that tuple. There is no silent downgrade.

`RUNNER_MODEL_*` on the machine remains the runner's local capability check. Taskboard is where the owner chooses the required model and effort. If the machine cannot run the saved tuple, work for that agent holds with an attention item that names the mismatch.

### Project workspace settings

Each managed project workspace exposes:

- linked repositories that belong in the workspace
- skill packs and pinned SHAs
- skill ids per role, chosen from the skills present in the pinned packs plus any project-local skills
- always-on rule from the selected pack
- default start mode (`autonomous` or `human_gated`)
- default model policy for autonomous start
- cycle cap (default 5)
- wall-time cap
- whether independent review is required (default on for autonomous work)
- whether gated auto-merge is enabled (default on for autonomous work)
- QA profile: start command, health probe, UI base URL, test command, runner-side env file path, timeout

Skill selection is workspace-scoped. Project A can enable `pre-pr-gate` and `team-pr-review` from `agent-skills` plus a project-local skill. Project B can pin a different pack or a different subset. The runner materializes only the skills selected for that workspace and role.

Secrets stay out of Taskboard: API tokens, git credentials, and QA env file contents remain on the runner machine.

## QA profile

Each project factory profile also stores how to run the product:

- start command
- health URL or ready probe
- UI base URL when the project has a UI
- test command
- env file path on the runner machine (never stored in Taskboard)
- timeout

QA children receive these as non-secret paths and commands. Secrets stay in the runner-side env file. A missing QA profile holds autonomous merge and post-merge QA; `human_gated` work without a QA profile can still stop at owner acceptance.

QA writes findings to the outcome document. It does not fix product code. Discovery finishes before any follow-up issue is opened.

## Escalation and human loop

The human is notified, and the cycle holds, when:

- autonomous start lacks required defaults
- workspace, skill pin, or QA profile setup fails
- a structured question is opened
- review is `inconclusive`
- the cycle cap is reached
- merge conflict or merge refusal
- CI stays red through the cap
- post-merge QA finds a product decision, not a clear defect
- a lease is lost with uncertain external writes

Healthy `changes_requested` inside the cap does not notify. Inbox `needsAttention` and the work overview remain the human surfaces. Ordinary comments still do not resume held work.

## GitHub and merge

Later slices expand the GitHub App beyond read:

- Pull requests: read and write (review comments optional; merge required)
- Checks: read
- Contents: read (write stays with the runner's git credentials)

Until write permissions exist, the factory can still run the review/fix loop and stop at "ready to merge" for a human. Gated auto-merge is specified now and implemented after the review/fix slice.

Merge records the same verified observation path used today (`pull_request.head.sha`). Auto-accept still requires that observation to match the delivery artifact.

Runner children push with the operator machine's git credentials. The runner token stays out of child environments.

## Data model additions

Additive, snapshotted at approval where a live order must stay stable:

- `issues.start_mode` — `human_gated` \| `autonomous`, default `autonomous`
- `skill_packs` — name, git URL, default pin SHA
- `project_factory_profiles` — project id, pack pins, per-role skill ids, QA profile JSON, default model policy, default artifact roles, default start mode, cycle cap (default 5), wall-time cap, independent-review default, auto-merge default
- `agents.factory_role` — `implementer` \| `reviewer` \| `qa`
- `agents.model_profile` becomes owner-updatable; each save increments `model_profile_revision`
- `work_orders.kind` adds `qa`
- `factory_cycles` — source issue, scope version, cycle number, delivery id, review request id, smoke result, state
- `work_orders.snapshot` gains `skillPin`, `startMode`, and `factoryCycleCap`

QA orders are created by the factory from a passed review (pre-merge) or a verified merge (post-merge). They are never owner-approved as implementation work. A QA delivery records checks and a report artifact; it does not accept the source by itself.

## First implementation slice

In scope:

- project factory workspace layout and provisioning from linked repositories
- skill pack registration, pin, project binding, and run materialization
- owner UI for agent model/effort/role/capacity and project workspace skill selection
- implementer and reviewer skill injection
- automatic revision on `changes_requested` with findings as feedback
- cycle counter, cap of 5, and human escalation
- start-mode field on issue create, default `autonomous`, with `human_gated` still using owner approval
- autonomous issues without a complete factory profile hold with an attention item; the automatic approval snapshot ships in the later starter slice

Out of scope for the first slice:

- `qa` orders, pre-merge smoke, post-merge QA
- GitHub App write permissions and auto-merge
- mixing reviewer and implementer in one runner process
- installing skills into global agent homes
- production deploy verification

Later slices, in order:

1. Autonomous starter defaults
2. QA order kind, pre-merge smoke, post-merge QA, follow-up issue creation
3. GitHub checks read, gated auto-merge, factory acceptance gate

## Error handling

- Skill pin missing or SHA unknown: hold, do not spawn, attention item names the pack.
- Skill materialization failure: `workspace_uncertain` or setup question, same as workspace setup today.
- Reviewer child writes a malformed verdict: existing `invalid_result` hold.
- Auto-revision receipt replay: same request id returns the recorded revision; a second revision of the same delivery is refused.
- Cycle cap hold is non-retryable until a human retries or revises.
- QA start command failure: hold, do not open a product-defect issue for an environment problem.
- Merge refused: hold with the forge error class, never retry merge against a moved head.

## Testing

- Unit: skill pin resolution, role-to-skill mapping, cycle counter, start-mode default, workspace path layout, model-profile revision snapshot.
- Integration: `changes_requested` creates a revision and a new queued order without a human session; cap at 5 holds; reviewer still cannot be the implementer; skill pin and model tuple are snapshotted and a later settings change does not alter a live order; a token cannot patch agent or workspace settings.
- Runner unit: materialize a fake pack into the run workspace; implementer prompt lists implementer skills; reviewer checkout stays detached.
- First slice does not claim QA or merge automation coverage.

## Non-goals

- Replacing Taskboard with an external orchestrator
- Letting children call managed MCP tools
- Sandboxing agent processes
- Auto-sending chat or email
- Review of a review
- Using skill text as approval or merge authority

## Open implementation notes

These are specified defaults, not open product questions:

- Cycle cap default is 5.
- Default start mode is `autonomous`.
- First slice includes owner settings, workspace, skills, and review/fix; starter defaults, then QA, then merge follow.
- Three runner processes, three tokens.
- Agent model and effort are edited in Taskboard; live orders keep the snapshot.
- Skills are selected per project workspace and role.
- English durable artifacts, including this spec.
