import type { WorkOrderKind, WorkOrderState } from '../../shared/contracts.js';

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

/** The one blocker that leaves the owner nothing to do but wait. */
export function awaitsVerifiedMergeOnly(acceptBlockedReasons: readonly string[]): boolean {
  return acceptBlockedReasons.length === 1 && acceptBlockedReasons[0] === 'required_pr_unverified';
}

/**
 * Fact chip for a submitted order. It only asks for the owner when the server
 * offers them something to decide; otherwise it names the wait, or says nothing
 * because the delivery section already shows what is wrong.
 */
export function submittedChipLabel(input: {
  kind: WorkOrderKind;
  canAccept: boolean;
  acceptBlockedReasons: readonly string[];
}): string | null {
  if (input.kind === 'review') return null;
  // A refinement is a proposal the owner previews; it is never accepted as a delivery.
  if (input.canAccept || input.kind === 'refine') return 'Delivery awaiting your review';
  return awaitsVerifiedMergeOnly(input.acceptBlockedReasons) ? 'Waiting on verified merge' : null;
}
