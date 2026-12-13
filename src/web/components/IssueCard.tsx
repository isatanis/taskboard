import { Link } from 'react-router-dom';
import type { IssueListItemResponse } from '../../shared/contracts.js';
import StatusPill from './StatusPill.js';
import PriorityPill from './PriorityPill.js';
import RepoChips from './RepoChips.js';

export default function IssueCard({ issue }: { issue: IssueListItemResponse }) {
  return (
    <Link
      className="issue-card"
      to={`/issues/${encodeURIComponent(issue.key)}`}
      aria-label={`${issue.key}: ${issue.title}`}
    >
      <span className="issue-card-top">
        <span className="issue-key">{issue.key}</span>
        {issue.assigneeKind === 'agent' && <span className="agent-badge">Agent</span>}
      </span>
      <span className="issue-card-title">{issue.title}</span>
      <span className="issue-card-meta">
        <StatusPill status={issue.status} />
        <PriorityPill priority={issue.priority} />
      </span>
      <RepoChips repositories={issue.repositories} />
    </Link>
  );
}
