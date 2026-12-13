import type { PullRequestResponse, PrState } from '../../shared/contracts.js';

const PR_STATE_LABELS: Record<PrState, string> = {
  open: 'Open',
  merged: 'Merged',
  closed: 'Closed',
};

function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

export default function PrChips({
  pullRequests,
}: {
  pullRequests: readonly PullRequestResponse[];
}) {
  if (pullRequests.length === 0) return null;
  return (
    <ul className="chip-row" aria-label="Pull requests">
      {pullRequests.map((pr) => {
        const label = `${pr.number !== null ? `#${String(pr.number)}` : 'PR'} · ${PR_STATE_LABELS[pr.state]}`;
        const className = `chip pr-chip pr-chip--${pr.state}`;
        if (!isHttpUrl(pr.url)) {
          return (
            <li key={pr.id}>
              <span className={className}>{label}</span>
            </li>
          );
        }
        return (
          <li key={pr.id}>
            <a
              className={className}
              href={pr.url}
              target="_blank"
              rel="noopener noreferrer"
              title={pr.url}
            >
              {label}
            </a>
          </li>
        );
      })}
    </ul>
  );
}
