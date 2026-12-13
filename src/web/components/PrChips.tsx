import type { PullRequestResponse, PrState } from '../../shared/contracts.js';

const PR_STATE_LABELS: Record<PrState, string> = {
  open: 'Open',
  merged: 'Merged',
  closed: 'Closed',
};

export default function PrChips({
  pullRequests,
}: {
  pullRequests: readonly PullRequestResponse[];
}) {
  if (pullRequests.length === 0) return null;
  return (
    <ul className="chip-row" aria-label="Pull requests">
      {pullRequests.map((pr) => (
        <li key={pr.id}>
          <a
            className={`chip pr-chip pr-chip--${pr.state}`}
            href={pr.url}
            target="_blank"
            rel="noopener noreferrer"
            title={pr.url}
          >
            {pr.number !== null ? `#${String(pr.number)}` : 'PR'} · {PR_STATE_LABELS[pr.state]}
          </a>
        </li>
      ))}
    </ul>
  );
}
