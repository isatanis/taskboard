import type {
  WorkOverviewItem,
  WorkOverviewResponse,
  WorkOverviewSection,
} from '../../shared/contracts.js';
import { api } from '../api/client.js';

export const WORK_OVERVIEW_SECTIONS: readonly WorkOverviewSection[] = [
  'needsAttention',
  'running',
  'ready',
  'delivered',
  'recentlyAccepted',
];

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

type OverviewPage = WorkOverviewResponse['sections'][WorkOverviewSection];

/**
 * Reloads the overview while keeping at least `keep` rows in each named
 * section, so a live refresh does not drop rows the owner loaded with
 * Show more. The overview endpoint still pages at 25.
 */
export async function loadWorkOverviewKeeping(
  keep: Partial<Record<WorkOverviewSection, number>>,
): Promise<WorkOverviewResponse> {
  const first = await api<WorkOverviewResponse>('/api/v1/work/overview');
  const sections = { ...first.sections };
  for (const section of WORK_OVERVIEW_SECTIONS) {
    const want = keep[section] ?? 0;
    let page: OverviewPage = sections[section];
    while (page.items.length < want && page.nextOffset !== null) {
      const more = await api<WorkOverviewResponse>(
        `/api/v1/work/overview?${section}Offset=${String(page.nextOffset)}`,
      );
      const next = more.sections[section];
      const seen = new Set(page.items.map((item) => item.issueId));
      page = {
        items: [...page.items, ...next.items.filter((item) => !seen.has(item.issueId))],
        total: next.total,
        nextOffset: next.nextOffset,
      };
    }
    sections[section] = page;
  }
  return { ...first, sections };
}
