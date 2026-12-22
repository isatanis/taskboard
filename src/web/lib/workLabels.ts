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
  if (input.canAccept || input.kind === 'refine') return 'Delivery awaiting your review';
  if (!awaitsVerifiedMergeOnly(input.acceptBlockedReasons)) return null;
  return input.mergeWaitReason === 'no_checks'
    ? 'No passing checks, not auto-merged'
    : 'Waiting on verified merge';
}

export function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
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
