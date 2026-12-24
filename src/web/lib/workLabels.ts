import type {
  IssueStatus,
  WorkIssueViewResponse,
  WorkOrderKind,
  WorkOrderState,
} from '../../shared/contracts.js';

// Typed as full records so a kind or state added to the contracts fails
// typecheck instead of reaching the operator as a raw enum value.
export const WORK_KIND_LABELS: Record<WorkOrderKind, string> = {
  implement: 'Implementation',
  research: 'Research',
  refine: 'Refinement',
  review: 'Review',
  qa: 'QA',
};

export const WORK_STATE_LABELS: Record<WorkOrderState, string> = {
  queued: 'Queued',
  running: 'Running',
  waiting_answer: 'Waiting for your answer',
  retry_wait: 'Retry scheduled',
  held: 'On hold',
  submitted: 'Submitted',
  accepted: 'Accepted',
  superseded: 'Replaced',
  cancelled: 'Cancelled',
};

/** Evidence is complete and passing; only a verified merge is missing. */
export function awaitsVerifiedMergeOnly(acceptBlockedReasons: readonly string[]): boolean {
  return acceptBlockedReasons.length === 1 && acceptBlockedReasons[0] === 'required_pr_unverified';
}

/**
 * Note shown instead of the blocked-evidence error while only the merge is
 * missing. The client cannot tell whether Taskboard will auto-merge, or whether
 * the pull request was closed or merged at another commit, so it claims neither.
 */
export function mergeWaitNote(
  acceptBlockedReasons: readonly string[],
  mergeWaitReason: WorkIssueViewResponse['mergeWaitReason'],
): string | null {
  if (!awaitsVerifiedMergeOnly(acceptBlockedReasons)) return null;
  if (mergeWaitReason === 'no_checks') {
    return 'No check has passed on the pull request head (none ran, or all were skipped or neutral), so Taskboard has not auto-merged it. It merges if a check passes later; if no checks are coming, merge it yourself.';
  }
  return 'The pull request must be merged before this can be accepted (required_pr_unverified). Merging it is up to you unless Taskboard auto-merges it. If it is already merged or closed and this still shows, revise with feedback.';
}

/**
 * Fact chip for a submitted order. It asks for a review only when the server
 * offers the owner something to decide; otherwise it names the merge wait, or
 * says nothing because the delivery section already shows what is wrong.
 */
export function submittedChipLabel(input: {
  kind: WorkOrderKind;
  canAccept: boolean;
  acceptBlockedReasons: readonly string[];
  mergeWaitReason: WorkIssueViewResponse['mergeWaitReason'];
}): string | null {
  if (input.kind === 'review') return null;
  // A refinement is a proposal the owner previews; it is never accepted as a delivery.
  if (input.kind === 'refine') return 'Proposal awaiting your decision';
  if (input.canAccept) return 'Delivery awaiting your review';
  if (!awaitsVerifiedMergeOnly(input.acceptBlockedReasons)) return null;
  return input.mergeWaitReason === 'no_checks'
    ? 'No passing checks, not auto-merged'
    : 'Waiting on verified merge';
}

export function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

/** Time for today, day and time this year, and the year only when it differs. */
export function formatShortDate(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const time = date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  if (date.toDateString() === now.toDateString()) return time;
  const day = date.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  });
  return `${day}, ${time}`;
}

export function isEndedOrderState(state: WorkOrderState): boolean {
  return state === 'accepted' || state === 'superseded' || state === 'cancelled';
}

export function markShippedMessage(issueKey: string, pullRequests: readonly string[]): string {
  return `Mark ${issueKey} as shipped (${pullRequests.join(', ')})? This moves it to Done, ends any open agent work, and skips the evidence check: no delivery is recorded as accepted.`;
}

/**
 * The live order that choosing `status` has to cancel through the order
 * endpoint (a plain status patch is refused), or null to patch as usual.
 */
export function orderToCancelFor(
  status: IssueStatus,
  view: Pick<WorkIssueViewResponse, 'availableActions' | 'currentOrder'>,
): number | null {
  if (status !== 'cancelled' || !view.availableActions.includes('cancel')) return null;
  return view.currentOrder?.id ?? null;
}

const HOLD_SENTENCES: Record<string, string> = {
  human_stop: 'You stopped this work. Retry it or cancel it.',
  voluntary: 'The agent gave the work back unfinished. Retry it or cancel it.',
  invalid_result:
    'The agent finished without a result Taskboard could accept. Retry it or cancel it.',
  workspace_uncertain:
    'The runner could not tell what state its workspace was in, so it stopped. Check the runner, then retry or cancel.',
  deploy_not_observed:
    'The deployed app never reported the merged commit or a newer one containing it. Check the deploy and its health URL, then retry.',
  crash: 'The agent run crashed. Check the runner, then retry or cancel.',
  timeout: 'The agent run ran out of time. Retry it or cancel it.',
  expired: 'The agent stopped responding. Retry the work or cancel it.',
  context_budget_exceeded:
    'The text an agent must read is over the 24 KiB limit. Supersede this work, shorten the issue, then use Queue for an agent. The held order blocks edits until it is superseded.',
  prerequisite_reopened:
    'A prerequisite issue was reopened. Finish it again, then supersede this work; it cannot be retried.',
  factory_cycle_cap:
    'The automatic implement and review loop reached its limit. Revise with feedback or cancel the work.',
  usage_limit:
    'The agent account hit its usage limit. Retry it once the limit resets, or cancel it.',
  usage_limit_repeated:
    'The agent account kept hitting its usage limit. Check the account and the runner log, then retry or cancel it.',
  factory_review_inconclusive:
    'The independent review ended without a usable verdict. Revise with feedback or cancel the work.',
};

/** What a hold code means for the owner; a code without a sentence is shown as is. */
export function holdSentence(holdReason: string): string {
  return HOLD_SENTENCES[holdReason] ?? `On hold: ${holdReason}`;
}

const BLOCKED_PHRASES: Record<string, string> = {
  no_delivery: 'no delivery is recorded',
  project_not_managed: 'the project is not managed',
  scope_changed: 'the issue changed after this plan was approved',
  open_decision: 'a question is still waiting for your answer',
  prerequisite_unmet: 'a prerequisite issue is not done',
  duplicate_unresolved: 'a duplicate link is unresolved',
  issue_not_in_review: 'the issue is not in Review',
  independent_review_required: 'an independent review has not passed',
  independent_review_stale: 'the independent review covers an older revision',
  checks_not_passing: 'some criteria do not pass',
  missing_artifact: 'a required result is missing',
  required_pr_unverified: 'the pull request has no verified merge',
};

/** Why a submitted delivery cannot be accepted, phrased for the owner. */
export function acceptBlockedNote(input: {
  kind: WorkOrderKind;
  acceptBlockedReasons: readonly string[];
  canRevise: boolean;
}): string {
  // Neither kind is ever accepted, so their gate reasons are not the owner's problem.
  if (input.kind === 'refine') {
    return 'Apply or reject the proposal under Suggested rewrite below.';
  }
  if (input.kind === 'review') {
    return 'A review is not accepted here; its verdict applies to the reviewed delivery.';
  }
  const why = input.acceptBlockedReasons.map((r) => BLOCKED_PHRASES[r] ?? r).join('; ');
  return `You cannot accept this yet: ${why}.${input.canRevise ? ' You can revise with feedback.' : ''}`;
}

// A snapshot criterion is one raw line of the acceptance criteria, list marker included.
const LIST_MARKER = /^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?/;

export function criterionMarkdown(text: string): string {
  return text.replace(LIST_MARKER, '');
}

export function evidenceSummary(criteria: readonly { result: string | null }[]): string {
  const withEvidence = criteria.filter((c) => c.result !== null).length;
  const failing = criteria.filter((c) => c.result === 'fail').length;
  const noun = criteria.length === 1 ? 'criterion has' : 'criteria have';
  return `${String(withEvidence)} of ${String(criteria.length)} ${noun} evidence${
    failing > 0 ? `, ${String(failing)} failing` : ''
  }`;
}

/** What a review verdict other than pass leaves the owner to do. */
export function reviewVerdictNote(
  verdict: string,
  actions: ReadonlySet<string>,
): string {
  const result = verdict === 'changes_requested' ? 'asked for changes' : `came back ${verdict}`;
  const options = [
    ...(actions.has('revise') ? ['send it back with Revise with feedback'] : []),
    ...(actions.has('cancel_review')
      ? ['use Cancel review request to be able to ask for a new review']
      : []),
    ...(actions.has('cancel') ? ['cancel the work'] : []),
  ].join(', or ');
  return `The independent review ${result}.${options === '' ? '' : ` You can ${options}.`}`;
}
