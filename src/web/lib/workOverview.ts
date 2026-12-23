import type {
  WorkOverviewItem,
  WorkOverviewSection,
} from '../../shared/contracts.js';

/**
 * Pure display model for the operator overview (6A), shared by the Work
 * page and the Inbox actions tab so both name sections and actions
 * identically. Every label routes to the authoritative issue detail —
 * the overview itself never executes an action.
 */

export function workSectionTitle(section: WorkOverviewSection): string {
  switch (section) {
    case 'needsAttention':
      return 'Needs attention';
    case 'running':
      return 'Running';
    case 'ready':
      return 'Ready for an agent';
    case 'delivered':
      return 'Delivered — waiting on merge';
    case 'recentlyAccepted':
      return 'Recently accepted';
  }
}

export function workSectionEmptyText(section: WorkOverviewSection): string {
  switch (section) {
    case 'needsAttention':
      return 'Nothing needs your decision.';
    case 'running':
      return 'No attempt is running.';
    case 'ready':
      return 'No queued work is ready for an eligible agent.';
    case 'delivered':
      return 'No submission is waiting on a verified merge.';
    case 'recentlyAccepted':
      return 'Nothing accepted recently.';
  }
}

/** The one action label per item; the issue detail owns the surface. */
export function workItemActionLabel(item: WorkOverviewItem): string {
  if (item.attentionKind === 'open_question') return 'Answer question';
  if (isProposalDecision(item)) return 'Review proposal';
  if (
    item.attentionKind === 'failed_evidence' ||
    item.attentionKind === 'owner_review'
  ) {
    return 'Review delivery';
  }
  if (item.section === 'needsAttention') return 'Open issue';
  if (item.section === 'ready') return 'Open issue';
  if (item.section === 'delivered') return 'Open delivery';
  return 'Open issue';
}

/** A refinement is applied or rejected, never accepted like a delivery. */
function isProposalDecision(item: WorkOverviewItem): boolean {
  return item.attentionKind === 'owner_review' && item.order?.kind === 'refine';
}

export function workItemKindLabel(item: WorkOverviewItem): string {
  if (isProposalDecision(item)) return 'Proposal awaiting your decision';
  switch (item.attentionKind) {
    case 'open_question':
      return 'Waiting for your answer';
    case 'held':
      // A quarantined over-budget head (I4) names its remedy, like
      // the still-queued `context_budget_hold` probe label below.
      return item.blocker === 'context_budget_exceeded'
        ? 'Context too large — shorten the issue'
        : 'On hold';
    case 'expired_run':
      return 'Agent stopped responding';
    case 'failed_evidence':
      return 'Evidence needs revision';
    case 'owner_review':
      return 'Awaiting your acceptance';
    case 'scope_changed':
      return 'Scope changed';
    case 'dependency_waiting':
      return 'Waiting on a prerequisite';
    case 'duplicate_of':
      return 'Duplicate';
    case 'missing_repository':
      return 'Repository missing';
    case 'retry_cooldown':
      return 'Retry scheduled';
    case 'context_budget_hold':
      return 'Context too large — shorten the issue';
    case 'model_profile_unavailable':
      return 'Waiting for a matching agent';
    case 'missing_factory_profile':
      return 'Project setup incomplete';
    case null:
      return item.section === 'running'
        ? 'Running'
        : item.section === 'ready'
          ? 'Ready'
          : item.section === 'delivered'
            ? 'Delivered'
            : 'Accepted';
  }
}
