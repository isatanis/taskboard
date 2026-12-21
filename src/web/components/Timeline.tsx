import type {
  ActivityResponse,
  AuthorKind,
  IssueStatus,
  TimelineItem,
} from '../../shared/contracts.js';
import Markdown from './Markdown.js';
import { ISSUE_STATUSES, statusLabel } from './StatusPill.js';
import { formatDate } from '../lib/workLabels.js';

const AUTHOR_LABELS: Record<AuthorKind, string> = {
  user: 'User',
  agent: 'Agent',
  github: 'GitHub',
  system: 'System',
};

function payloadText(value: unknown): string | null {
  if (typeof value === 'string' && value !== '') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const parts = value
      .map((entry) => payloadText(entry))
      .filter((entry): entry is string => entry !== null);
    return parts.length > 0 ? parts.join(', ') : null;
  }
  return null;
}

function statusText(value: unknown): string | null {
  if (typeof value !== 'string' || !(ISSUE_STATUSES as readonly string[]).includes(value)) return null;
  return statusLabel(value as IssueStatus);
}

function activitySummary(activity: ActivityResponse): string {
  const { kind, payload } = activity;
  switch (kind) {
    case 'created':
      return 'Issue created';
    case 'status_changed': {
      const from = statusText(payload.from);
      const to = statusText(payload.to);
      const suffix = payload.reclaimed === true ? ' (stale claim reclaimed)' : '';
      const base =
        from !== null && to !== null
          ? `Status changed from ${from} to ${to}`
          : to !== null
            ? `Status changed to ${to}`
            : 'Status changed';
      const reasonSuffix =
        payload.reason === 'sub_issues_completed' ? ' (all sub-issues completed)' : '';
      const shippedSuffix =
        payload.markedShipped === true && Array.isArray(payload.pullRequests)
          ? `. Marked as shipped by the owner (${payload.pullRequests.join(', ')})`
          : '';
      return `${base}${suffix}${reasonSuffix}${shippedSuffix}`;
    }
    case 'repo_linked': {
      const ids = Array.isArray(payload.repositoryIds)
        ? payload.repositoryIds.filter((id): id is number => typeof id === 'number')
        : [];
      return ids.length > 0
        ? `Repositories linked: ${ids.map((id) => `#${String(id)}`).join(', ')}`
        : 'Repositories updated: none linked';
    }
    case 'pr_linked':
      return 'Pull request linked';
    case 'pr_merged':
      return 'Pull request merged';
    case 'automation_applied': {
      const name = payloadText(payload.name);
      const automationId = payloadText(payload.automationId);
      if (name !== null) return `Automation "${name}" applied`;
      if (automationId !== null) return `Automation #${automationId} applied`;
      return 'Automation applied';
    }
    case 'agent_completed':
      return 'Agent reported completion';
    default: {
      const parts: string[] = [];
      for (const [key, value] of Object.entries(payload)) {
        const text = payloadText(value);
        if (text !== null) parts.push(`${key}: ${text}`);
      }
      return parts.length > 0 ? `${kind} (${parts.join(', ')})` : kind;
    }
  }
}

function activityUrl(activity: ActivityResponse): string | null {
  if (activity.kind !== 'pr_linked' && activity.kind !== 'pr_merged') return null;
  const url = activity.payload.url;
  return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null;
}

export default function Timeline({ items }: { items: readonly TimelineItem[] }) {
  if (items.length === 0) return <p className="state-message">No activity yet.</p>;
  return (
    <ol className="timeline">
      {items.map((item) => {
        if (item.kind === 'comment') {
          const { comment } = item;
          return (
            <li key={`comment-${String(comment.id)}`} className="timeline-comment">
              <div className="timeline-meta">
                <span className="author-kind">{AUTHOR_LABELS[comment.authorKind]}</span>
                <time dateTime={comment.createdAt}>{formatDate(comment.createdAt)}</time>
              </div>
              <Markdown>{comment.bodyMd}</Markdown>
            </li>
          );
        }
        const { activity } = item;
        const url = activityUrl(activity);
        return (
          <li key={`activity-${String(activity.id)}`} className="timeline-activity">
            <span>
              {activitySummary(activity)}
              {url !== null && (
                <>
                  {' '}
                  <a
                    className="timeline-pr-link"
                    href={url}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    View pull request
                  </a>
                </>
              )}
            </span>
            <time dateTime={activity.createdAt}>{formatDate(activity.createdAt)}</time>
          </li>
        );
      })}
    </ol>
  );
}
