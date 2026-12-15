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
 * Managed runner ownership (3A): the standalone runner is the sole
 * writer of run operations (claim, heartbeat, release, ask/submit on
 * the child's behalf). The spawned child only works and writes exactly
 * one structured outcome for the runner — it holds no token and must
 * never impersonate the runner or make a second claim.
 */
export function buildRunnerWorkInstructions(key: string): string {
  return [
    `You are a managed runner child working on ${key}, not the runner owner: do not claim work (no start_work, claim_next_issue or claim_issue), do not heartbeat or report progress, and do not mutate issues generically or complete them directly.`,
    'Work only in the repositories listed above, then write exactly one structured outcome document (a question or a submission, in the runner outcome format) to the runner outcome file the runner gave you and exit; the runner fences, renews and reports the outcome on your behalf.',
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
