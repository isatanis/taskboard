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
  held: 'Paused',
  submitted: 'Waiting for your review',
  accepted: 'Accepted',
  superseded: 'Replaced',
  cancelled: 'Cancelled',
};
