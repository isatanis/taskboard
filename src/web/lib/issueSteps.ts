import type { WorkIssueStep } from '../../shared/contracts.js';
import { isEndedOrderState } from './workLabels.js';

/**
 * The source issue page is the only owner surface for a step, so it
 * has to offer the actions a hidden step URL used to: answer, retry,
 * cancel, stop, and accept. A decided review is cancelled from the
 * source controls (`cancel_review`). A live QA order is accepted or
 * stopped from the step, because the source page has no QA controls.
 */
export function stepNeedsOwner(step: WorkIssueStep): boolean {
  if (step.openQuestion !== null) return true;
  if (step.orderState === null || isEndedOrderState(step.orderState)) return false;
  if (
    step.orderState === 'held' ||
    step.orderState === 'waiting_answer' ||
    step.orderState === 'retry_wait'
  ) {
    return true;
  }
  if (step.runState === 'expired' || step.runExpired) return true;
  return step.kind === 'qa_step';
}
