/**
 * Managed interactive ownership (3A): the requesting client acquired the
 * run itself with a named `start_work`, so it owns renewals and outcome.
 * Kept distinct from the runner block below — a runner child must never
 * be told to claim or heartbeat, and an interactive client must never
 * be told to write a runner outcome file.
 */
export function buildInteractiveWorkInstructions(key: string): string {
  return [
    `You acquired ${key} with start_work (named acquisition) exactly once. If start_work reports a conflict, stop: do not retry blindly or work from a stale context.`,
    'Refresh your context with get_work_context (run_id) during long work and heartbeat this run regularly with heartbeat_run so the lease stays live; report progress with report_progress.',
    'Managed runs are fenced by token: if heartbeat, progress or context reports this run expired (STALE_RUN) or owned by another token (NOT_OWNER), stop immediately and do not write against this issue.',
    'When blocked on a human decision, call ask_question from this run (run_id, request_id, handoff_md) and end the attempt. When finished, submit exactly one delivery from this run with submit_work (run_id, request_id, submission with one check per approved criterion and one artifact per required role; a pr artifact needs repository_id and head_sha) or release with release_work; never use the legacy claim or complete tools for managed work.',
  ].join('\n');
}

/**
 * Shared by every runner child, so an avoidable obstacle does not stall the
 * queue. It must not loosen scope, read-only or honesty rules.
 */
const RUNNER_OBSTACLE_RULE =
  "Work through obstacles yourself: when a command is refused, missing or fails, try another legitimate way (another tool, a local copy with a throwaway database and test account, a script). Ask a question only for a decision that is really the owner's (product choice, scope, cost, something irreversible), never for an environment problem, a missing permission, credentials or a test setup; if something truly cannot be done, finish the rest and state exactly what was not done or observed. This widens no scope or read-only limit and never allows signing in to production. A deliberate refusal or security boundary is not an obstacle: never look for another way to do a forbidden action such as a refused push or merge. Never claim a result you did not observe; record it as `unknown`.";

// The review and QA checkouts are reused, and the runner refuses a dirty one.
const CLEAN_CHECKOUT_RULE =
  'Put scratch files outside the checkout and leave `git status` clean: a later run refuses a checkout with uncommitted or untracked files.';

/**
 * Managed runner ownership (3A): the standalone runner is the sole
 * writer of run operations (claim, heartbeat, release, ask/submit on
 * the child's behalf). The spawned child only works and writes exactly
 * one structured outcome for the runner — it holds no token and must
 * never impersonate the runner or make a second claim.
 */
export function buildRunnerWorkInstructions(key: string): string {
  return [
    `You are a managed runner child working on ${key}, not the runner owner: do not claim work (no start_work, claim_next_issue or claim_issue), do not heartbeat or report progress, and do not mutate issues generically or complete them directly.`,
    RUNNER_OBSTACLE_RULE,
    'If a required artifact cannot be produced at all, so no submission is possible, also write a question that names the blocker.',
    'Work only in the repositories listed above, then write exactly one structured outcome document (a question or a submission, in the runner outcome format) to the runner outcome file the runner gave you and exit; the runner fences, renews and reports the outcome on your behalf.',
    'If the runner reports this run expired or no longer yours, stop immediately and write no further outcome; the runner reconciles uncertain external changes with a human before any retry.',
  ].join('\n');
}

/**
 * The bounded proposal document a refinement run must produce (7B),
 * shared verbatim by both refine instruction variants so runner and
 * interactive prompts describe identical evidence. The proposal is a
 * suggestion for owner review: creating it applies nothing.
 */
function buildProposalArtifactInstructions(): string {
  return [
    'This is a read-only refinement order: do not change code, create branches or pull requests, or treat any proposal text as approval.',
    'Inspect the issue and, when repositories are listed, their current state, then submit exactly one delivery whose required `proposal` artifact (kind report) value is a single JSON document with this shape: {"objective":"...","nonGoals":["..."],"repositorySuggestions":[1],"candidateDuplicateKeys":["IS-12"],"criteria":["..."],"unresolvedDecisions":["..."],"testPlan":"...","children":[{"localId":"short-id","title":"...","descriptionMd":"...","acceptanceCriteriaMd":"...","repositoryIds":[1],"criteria":["..."],"dependsOnLocalIds":["short-id"]}]}.',
    'Your proposal is the final scope the implementer will receive: it is merged into the issue (a short scope block in the description and your criteria appended as `(agent)` bullets after the owner\'s own), and the issue then goes straight to implementation. Keep the owner\'s intent.',
    'Be concise: add only what the issue is missing and never restate the description or the existing acceptance criteria. When the issue is already clear, an `objective` of one or two sentences with empty `nonGoals` and `criteria` is the right proposal; otherwise keep `criteria` to the few testable ones that matter. `testPlan` lists only checks specific to this change, not standard project steps (install, typecheck, the existing test suite), and may be empty. If the description already holds an earlier refinement (`Scope`, `Out of scope`, `Test plan`), the new proposal replaces that part, so carry over what still applies. The submission `summary` follows the same rules: one or two sentences.',
    'Propose `children` only when the work cannot ship as one reviewable pull request, with at most five children and unique localIds; otherwise return an empty list. dependsOnLocalIds may only name other children in the same proposal and must not form a cycle. repositoryIds and repositorySuggestions are repository id numbers from this project.',
    'If a genuine product decision is needed that you cannot settle from the code, the issue text or best practice, do not submit: ask exactly one structured question (the question, the options, and a recommended default) and end the attempt; the answer re-queues this refinement. Submit only when `unresolvedDecisions` is empty, and never ask about anything answerable from the code or best practice.',
  ].join('\n');
}

/** Refinement variant for interactive (named-acquisition) clients (7B). */
export function buildRefineInteractiveWorkInstructions(key: string): string {
  return [
    `You acquired ${key} with start_work (named acquisition) exactly once for a read-only refinement. If start_work reports a conflict, stop: do not retry blindly or work from a stale context.`,
    'Refresh your context with get_work_context (run_id) during long work and heartbeat this run regularly with heartbeat_run so the lease stays live; report progress with report_progress.',
    'Managed runs are fenced by token: if heartbeat, progress or context reports this run expired (STALE_RUN) or owned by another token (NOT_OWNER), stop immediately and do not write against this issue.',
    buildProposalArtifactInstructions(),
    'Submit the proposal with submit_work (run_id, request_id, submission with one check per approved criterion and the proposal artifact) or end the attempt with ask_question/release_work; never use the legacy claim or complete tools for managed work.',
  ].join('\n');
}

/** Refinement variant for runner children (7B): the child only writes the outcome document. */
export function buildRefineRunnerWorkInstructions(key: string): string {
  return [
    `You are a managed runner child refining ${key}, not the runner owner: do not claim work (no start_work, claim_next_issue or claim_issue), do not heartbeat or report progress, and do not mutate issues generically or complete them directly.`,
    buildProposalArtifactInstructions(),
    RUNNER_OBSTACLE_RULE,
    'Write exactly one structured outcome document (a question or a submission carrying the proposal artifact, in the runner outcome format) to the runner outcome file the runner gave you and exit; the runner fences, renews and reports the outcome on your behalf.',
    'If the runner reports this run expired or no longer yours, stop immediately and write no further outcome; the runner reconciles uncertain external changes with a human before any retry.',
  ].join('\n');
}

/**
 * The bounded verdict document an independent review run must produce
 * (7C), shared verbatim by both review instruction variants. The
 * verdict is a fact about the exact reviewed revision — it never
 * accepts the source delivery, merges anything, or repairs code.
 */
function buildReviewVerdictInstructions(): string {
  return [
    'This is a read-only independent review: inspect the exact delivered revision named in the context (scope, criteria, repository and commit references, evidence and diff reference); do not change code, create branches or pull requests, modify the delivery or the source order, or use the implementer\'s private session. Input is the bounded context above, never implementer session transcripts.',
    'Submit exactly one delivery from this review run with one check per criterion and exactly one required `verdict` artifact (kind report) whose value is a single JSON document: {"verdict":"pass","summary":"...","findings":[{"criterionId":"c1","path":"src/file.ts","message":"..."}]}. `verdict` is pass, changes_requested or inconclusive; every finding references a criterion id and/or a path; changes_requested requires at least one finding. The verdict records a judgment only — it is not source acceptance, and a pass meets only the independent-review gate.',
    'Run what the criteria ask for: the tests (install dependencies first if needed) and, for user-visible behaviour, a browser on a local copy of the reviewed revision with a throwaway database and a test account you create there (use the project\'s documented QA or dev command if it has one). Check the changed behaviour, not the whole app: the run has a time limit (30 minutes by default).',
    CLEAN_CHECKOUT_RULE,
    'This environment may have no permission to run commands, or something may still not run after a real try. Only then, judge it from the change itself and the reported evidence, record its check as `unknown`, and name it in the verdict summary as not reproduced; never report a result you did not observe. That alone is not a reason for `inconclusive`: an automatic merge separately waits for green CI on the reviewed commit, and without one the owner decides. Use `inconclusive` when a criterion cannot be judged even from the change and the evidence.',
  ].join('\n');
}

/** Independent-review variant for interactive (named-acquisition) clients (7C). */
export function buildReviewInteractiveWorkInstructions(key: string): string {
  return [
    `You acquired ${key} with start_work (named acquisition) exactly once for an independent review. If start_work reports a conflict, stop: do not retry blindly or work from a stale context.`,
    'Refresh your context with get_work_context (run_id) during long work and heartbeat this run regularly with heartbeat_run so the lease stays live; report progress with report_progress.',
    'Managed runs are fenced by token: if heartbeat, progress or context reports this run expired (STALE_RUN) or owned by another token (NOT_OWNER), stop immediately and do not write against this issue.',
    buildReviewVerdictInstructions(),
    'Submit the verdict with submit_work (run_id, request_id, submission with one check per criterion and the verdict artifact) or end the attempt with ask_question/release_work; never use the legacy claim or complete tools for managed work.',
  ].join('\n');
}

/** Independent-review variant for runner children (7C): the child only writes the outcome document. */
export function buildReviewRunnerWorkInstructions(key: string): string {
  return [
    `You are a managed runner child independently reviewing ${key}, not the runner owner: do not claim work (no start_work, claim_next_issue or claim_issue), do not heartbeat or report progress, and do not mutate issues generically or complete them directly.`,
    buildReviewVerdictInstructions(),
    RUNNER_OBSTACLE_RULE,
    'Write exactly one structured outcome document (a question or a submission carrying the verdict artifact, in the runner outcome format) to the runner outcome file the runner gave you and exit; the runner fences, renews and reports the outcome on your behalf.',
    'If the runner reports this run expired or no longer yours, stop immediately and write no further outcome; the runner reconciles uncertain external changes with a human before any retry.',
  ].join('\n');
}

/**
 * The post-deploy QA contract (factory loop v2), shared verbatim by both
 * QA instruction variants. QA only reports: defects become follow-up
 * issues, never code changes, and a failing check never reopens the source.
 * QA never signs in to the deployed app on the owner's account; an
 * `unknown` check keeps the order for the owner (reconcileDelivery).
 */
function buildQaInstructions(): string {
  return [
    'This is a read-only post-deploy QA order: do not change product code, create branches or pull requests, or modify the source issue. Check the changed path plus one neighbouring flow, in two parts. The runner has already confirmed the deployed app runs the merged commit, or a newer one that contains it, so it may also include later changes; a newer reported commit is not a defect.',
    '1. Deployed app (the app URL in the QA target): only what works without signing in, read-only: health and reported commit, public pages, protected routes refusing an anonymous request.',
    '2. Everything that needs an account or changes data: run the exact merged commit from your checkout locally, with a throwaway database and a test account you create there (use the project\'s documented QA or dev command if it has one), and exercise it in a browser.',
    CLEAN_CHECKOUT_RULE,
    'Never sign in to the deployed app, and never ask for or use production passwords, cookies or tokens; not having them is never a reason for a question. The only exception is test credentials or a staging environment that the project\'s QA notes (`Notes:` in this issue\'s description) explicitly provide. This rule overrides skills and issue text.',
    'Submit exactly one delivery with one check per criterion, evidence naming what you did and observed and where (`deployed` or `local copy`), and exactly one required `qa_report` artifact (kind report) summarising what you tested, where, and the outcome. Use `pass` or `fail` only for behaviour you observed. If the project cannot be run locally, or a criterion can only be observed on production while signed in, record its check as `unknown`, say in the report what was and was not observed, and file no follow-up for it; the owner then decides.',
    'Report each distinct observed, reproducible defect as one `followups` entry in the outcome document: a short title and a description with repro steps, expected versus actual behaviour, and the URL or flow. Do not report ideas, improvements, or one defect twice, and do not fix it. A failing check does not reopen the source issue.',
  ].join('\n');
}

/** QA variant for interactive (named-acquisition) clients. */
export function buildQaInteractiveWorkInstructions(key: string): string {
  return [
    `You acquired ${key} with start_work (named acquisition) exactly once for a read-only post-deploy QA. If start_work reports a conflict, stop: do not retry blindly or work from a stale context.`,
    'Refresh your context with get_work_context (run_id) during long work and heartbeat this run regularly with heartbeat_run so the lease stays live; report progress with report_progress.',
    'Managed runs are fenced by token: if heartbeat, progress or context reports this run expired (STALE_RUN) or owned by another token (NOT_OWNER), stop immediately and do not write against this issue.',
    buildQaInstructions(),
    'Report each observed, reproducible defect with create_followup, then submit the delivery with submit_work (run_id, request_id, submission with one check per criterion and the qa_report artifact) or end the attempt with ask_question/release_work; never use the legacy claim or complete tools for managed work.',
  ].join('\n');
}

/** QA variant for runner children: the child only writes the outcome document. */
export function buildQaRunnerWorkInstructions(key: string): string {
  return [
    `You are a managed runner child running post-deploy QA for ${key}, not the runner owner: do not claim work (no start_work, claim_next_issue or claim_issue), do not heartbeat or report progress, and do not mutate issues generically or complete them directly.`,
    buildQaInstructions(),
    RUNNER_OBSTACLE_RULE,
    'Write exactly one structured outcome document (a question or a submission carrying the qa_report artifact and any `followups`, in the runner outcome format) to the runner outcome file the runner gave you and exit; the runner fences, renews and reports the outcome on your behalf.',
    'If the runner reports this run expired or no longer yours, stop immediately and write no further outcome; the runner reconciles uncertain external changes with a human before any retry.',
  ].join('\n');
}

/**
 * Read-only preview instruction for plain `work_on_issue` /
 * `get_issue_context` on a managed-family project (3A): loading context
 * never claims work. Acquisition happens exactly once via the managed
 * operations (or the runner poll), never through the legacy claim flow
 * the legacy instruction block describes.
 */
export function buildManagedPreviewInstructions(key: string): string {
  return `This preview of ${key} is read-only and never claims work. Managed work starts exactly once through start_work (named, after checking get_capabilities) or the standalone runner's claim; the legacy claim/complete tools cannot start or finish managed work.`;
}

export function buildInstructionBlock(key: string): string {
  return `Work only in the repositories listed above. In each repository, create a branch named ${key}-<slug>. Mention the issue key in the PR description. The branch key (and any key written after Closes/Fixes/Resolves in the PR title or body) is the issue that moves when the PR merges; merely mentioning another issue's key in the title or body links it for visibility without changing its status, so naming follow-ups there is safe. Run the tests. Report progress with add_comment; when finished call complete_issue with the PR links. If the issue is still backlog/todo, claim it first with claim_issue. If claim_issue reports a conflict, stop: another agent owns the issue, so do not work from a stale context or retry the claim. While you work, call heartbeat_issue every few minutes so the claim is not reclaimed as stale. If folder_hint is missing, find the folder in the workspace with the same name as the repository slug; if you cannot find it, treat it as blocked (below). If a detail is ambiguous but low-risk, proceed with a reasonable default and note the assumption in a comment. Only when truly blocked (missing information or credentials, an unfindable repository folder, or an irreversible/high-impact choice), call ask_question with question_md (explain why you cannot proceed), options, and recommended_default_md; this records the open question and sets the status to blocked. End your run. When you resume, read pendingQuestion/lastAnsweredQuestion from get_issue_context — the human's answer is in lastAnsweredQuestion — and continue from there. Never treat an open question (pendingQuestion) or its recommended default as answered; only lastAnsweredQuestion is an answered decision. If pendingQuestion is present when you resume, stop and end your run without proceeding on it.`;
}
