import { Link } from 'react-router-dom';
import type { IssueListItemResponse } from '../../shared/contracts.js';
import StatusPill from './StatusPill.js';
import PriorityPill from './PriorityPill.js';
import RepoChips from './RepoChips.js';

export function subIssueProgressLabel(issue: IssueListItemResponse): string | null {
  const { total, done, cancelled } = issue.subIssueCounts;
  if (total === 0) return null;
  return `${done} done · ${cancelled} cancelled / ${total}`;
}

export default function IssueCard({
  issue,
  isSub = false,
}: {
  issue: IssueListItemResponse;
  isSub?: boolean;
}) {
  const progress = subIssueProgressLabel(issue);
  return (
    <Link
      className={`issue-card${isSub ? ' issue-card--sub' : ''}`}
      to={`/issues/${encodeURIComponent(issue.key)}`}
      aria-label={`${issue.key}: ${issue.title}`}
    >
      <span className="issue-card-top">
        <span className="issue-key">{issue.key}</span>
        {issue.assigneeKind === 'agent' && <span className="agent-badge">Agent</span>}
      </span>
      <span className="issue-card-title">
        {isSub && (
          <span className="sub-issue-marker" aria-hidden="true">
            ↳{' '}
          </span>
        )}
        {issue.title}
      </span>
      <span className="issue-card-meta">
        <StatusPill status={issue.status} />
        {issue.priority !== 'none' && <PriorityPill priority={issue.priority} />}
        {progress !== null && (
          <span className="sub-progress" aria-label={`${progress} sub-issues`}>
            {progress}
          </span>
        )}
        {issue.parentKey !== null && (
          <span className="sub-progress" title={`Sub-issue of ${issue.parentKey}`}>
            of {issue.parentKey}
          </span>
        )}
      </span>
      <RepoChips repositories={issue.repositories} />
    </Link>
  );
}
