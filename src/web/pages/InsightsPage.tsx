import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { InsightsRange, InsightsResponse } from '../../shared/contracts.js';
import { api, ApiError } from '../api/client.js';
import PriorityPill from '../components/PriorityPill.js';
import StatusPill, { statusLabel } from '../components/StatusPill.js';

const RANGES: Array<{ value: InsightsRange; label: string }> = [
  { value: '7d', label: '7d' },
  { value: '30d', label: '30d' },
  { value: '90d', label: '90d' },
  { value: 'all', label: 'All time' },
];

function errorMessage(err: unknown): string {
  return err instanceof ApiError ? err.message : 'Something went wrong. Please try again.';
}

/** Human duration from milliseconds; null renders as an em dash, never 0. */
function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return '—';
  const totalMinutes = Math.floor(ms / 60000);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  if (days >= 1) return `${days}d ${hours}h`;
  if (hours >= 1) return `${hours}h ${minutes}m`;
  if (minutes >= 1) return `${minutes}m`;
  return `${Math.floor(ms / 1000)}s`;
}

function weekLabel(iso: string): string {
  return iso.slice(0, 10);
}

const BOTTLENECK_STATUSES = new Set(['in_progress', 'review']);

export default function InsightsPage() {
  const [range, setRange] = useState<InsightsRange>('30d');
  const [data, setData] = useState<InsightsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    api<InsightsResponse>(`/api/v1/insights?range=${range}`)
      .then((rows) => {
        if (!cancelled) setData(rows);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [range, retryNonce]);

  const maxFlow = data?.flow.reduce(
    (max, bucket) => Math.max(max, bucket.created, bucket.completed),
    0,
  ) ?? 0;
  const barWidth = (count: number) =>
    maxFlow > 0 ? `${Math.round((count / maxFlow) * 100)}%` : '0%';
  const isEmpty =
    data !== null && data.createdInRange === 0 && data.completedInRange === 0;

  return (
    <main className="page">
      <h1>Insights</h1>

      <section className="insights-controls" aria-label="Range">
        <div className="project-chips" role="group" aria-label="Select range">
          {RANGES.map((option) => (
            <button
              key={option.value}
              type="button"
              className={`filter-chip${range === option.value ? ' active' : ''}`}
              aria-pressed={range === option.value}
              onClick={() => setRange(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
        <p className="insights-note">
          Counts cover events inside the selected range. Stuck issues and
          open-PR age describe the current moment, independent of range.
        </p>
      </section>

      {error !== null && (
        <div className="inline-error" role="alert">
          <p>{error}</p>
          <button
            type="button"
            className="secondary-button"
            onClick={() => setRetryNonce((n) => n + 1)}
          >
            Retry
          </button>
        </div>
      )}

      {loading && data === null && error === null && (
        <p className="state-message" aria-busy="true">
          Loading insights…
        </p>
      )}
      {loading && data !== null && (
        <p className="state-message" aria-busy="true">
          Updating…
        </p>
      )}

      {data !== null && error === null && (
        <>
          {isEmpty && (
            <div className="hint-card" role="status">
              <p className="hint-card-title">Not enough data yet</p>
              <p>
                No issues were created or completed in this range, so most
                figures below have nothing to measure yet. Try a wider range.
              </p>
            </div>
          )}

          <section aria-labelledby="insights-flow-title">
            <h2 id="insights-flow-title" className="section-heading">
              Created vs completed
            </h2>
            <div className="insights-body">
              {data.flow.length === 0 ? (
                <p className="state-message">
                  Not enough data yet — no created or completed issues in
                  this range.
                </p>
              ) : (
                <>
                  <p className="insights-legend" aria-hidden="true">
                    <span>
                      <span className="insights-legend-swatch insights-bar--created" />{' '}
                      Created
                    </span>
                    <span>
                      <span className="insights-legend-swatch insights-bar--completed" />{' '}
                      Completed
                    </span>
                  </p>
                  {data.flow.map((bucket) => (
                    <div className="insights-flow-row" key={bucket.weekStart}>
                      <span className="insights-flow-label">
                        {weekLabel(bucket.weekStart)}
                      </span>
                      <div className="insights-flow-bars">
                        <div className="insights-bar-line">
                          <span
                            className="insights-bar insights-bar--created"
                            style={{ width: barWidth(bucket.created) }}
                          />
                          <span className="insights-bar-value">
                            {bucket.created} created
                          </span>
                        </div>
                        <div className="insights-bar-line">
                          <span
                            className="insights-bar insights-bar--completed"
                            style={{ width: barWidth(bucket.completed) }}
                          />
                          <span className="insights-bar-value">
                            {bucket.completed} completed
                          </span>
                        </div>
                      </div>
                    </div>
                  ))}
                </>
              )}
            </div>
          </section>

          <section aria-labelledby="insights-lead-title">
            <h2 id="insights-lead-title" className="section-heading">
              Lead time
            </h2>
            <div className="insights-body">
              {data.leadTime.sampleCount === 0 ? (
                <p className="state-message">
                  Not enough data yet — no issues completed in this range.
                </p>
              ) : (
                <>
                  <div className="insights-stat-row">
                    <span>Average created → done</span>
                    <span className="insights-stat-value">
                      {formatDuration(data.leadTime.averageMs)}
                    </span>
                  </div>
                  <div className="insights-stat-row">
                    <span>Median created → done</span>
                    <span className="insights-stat-value">
                      {formatDuration(data.leadTime.medianMs)}
                    </span>
                  </div>
                  <p className="insights-note">
                    Based on {data.leadTime.sampleCount}{' '}
                    {data.leadTime.sampleCount === 1 ? 'issue' : 'issues'}.
                  </p>
                </>
              )}
            </div>
          </section>

          <section aria-labelledby="insights-status-title">
            <h2 id="insights-status-title" className="section-heading">
              Time in status
            </h2>
            <div className="insights-body">
              {data.timeInStatus.map((row) => (
                <div
                  className={`insights-stat-row${
                    BOTTLENECK_STATUSES.has(row.status) ? ' insights-row--highlight' : ''
                  }`}
                  key={row.status}
                >
                  <span className="insights-stat-label">
                    <StatusPill status={row.status} />
                    {BOTTLENECK_STATUSES.has(row.status) && (
                      <span className="insights-tag">Handoff bottleneck</span>
                    )}
                  </span>
                  <span className="insights-stat-value">
                    {row.sampleCount === 0
                      ? 'Not enough data yet'
                      : `${formatDuration(row.averageMs)} average · ${row.sampleCount} ${row.sampleCount === 1 ? 'interval' : 'intervals'}`}
                  </span>
                </div>
              ))}
              <p className="insights-note">
                Average time spent in each status, clipped to the selected
                range. In progress and review are the agent/human handoffs.
              </p>
            </div>
          </section>

          <section aria-labelledby="insights-stuck-title">
            <h2 id="insights-stuck-title" className="section-heading">
              Stuck issues
            </h2>
            <div className="insights-body">
              {data.stuck.length === 0 ? (
                <p className="state-message">
                  Nothing is stuck — no in-progress or review issues older
                  than 3 days.
                </p>
              ) : (
                <>
                  <p className="insights-note">
                    {data.stuckOlderThan3d} older than 3 days ·{' '}
                    {data.stuckOlderThan7d} older than 7 days
                  </p>
                  {data.stuck.map((issue) => (
                    <Link
                      className="insights-stuck-item"
                      key={issue.issueKey}
                      to={`/issues/${issue.issueKey}`}
                    >
                      <span className="issue-key">{issue.issueKey}</span>
                      <span className="insights-stuck-title">{issue.title}</span>
                      <StatusPill status={issue.status} />
                      <span className="insights-stuck-age">
                        in {statusLabel(issue.status).toLowerCase()} for{' '}
                        {formatDuration(issue.ageMs)}
                      </span>
                      {issue.olderThan7d && (
                        <span className="insights-tag">Older than 7 days</span>
                      )}
                    </Link>
                  ))}
                </>
              )}
            </div>
          </section>

          <section aria-labelledby="insights-pr-title">
            <h2 id="insights-pr-title" className="section-heading">
              GitHub handoff
            </h2>
            <div className="insights-body">
              <div className="insights-stat-row">
                <span>Average PR merged → done</span>
                <span className="insights-stat-value">
                  {data.prHandoff.sampleCount === 0
                    ? 'Not enough data yet'
                    : formatDuration(data.prHandoff.averageMergedToDoneMs)}
                </span>
              </div>
              <div className="insights-stat-row">
                <span>Open linked PRs older than 7 days</span>
                <span className="insights-stat-value">
                  {data.prHandoff.openLinkedOlderThan7dCount}
                </span>
              </div>
              <p className="insights-note">
                Merged → done is measured on issues completed in this range.
                Open-PR age counts from when the PR was first linked here.
              </p>
            </div>
          </section>

          <section aria-labelledby="insights-agent-title">
            <h2 id="insights-agent-title" className="section-heading">
              Agent throughput
            </h2>
            <div className="insights-body">
              <div className="insights-stat-row">
                <span>Agent-assigned issues completed</span>
                <span className="insights-stat-value">
                  {data.agentThroughput.completedInRange}
                </span>
              </div>
              <div className="insights-stat-row">
                <span>Average claim → done</span>
                <span className="insights-stat-value">
                  {data.agentThroughput.claimDurationSampleCount === 0
                    ? 'Not enough data yet'
                    : formatDuration(data.agentThroughput.averageClaimToCompletionMs)}
                </span>
              </div>
              <div className="insights-stat-row">
                <span>Agent comments</span>
                <span className="insights-stat-value">
                  {data.agentThroughput.agentCommentsInRange}
                </span>
              </div>
              <p className="insights-note">
                Claim is the first move from backlog/to-do into in progress
                on an agent-assigned issue; the average covers{' '}
                {data.agentThroughput.claimDurationSampleCount}{' '}
                {data.agentThroughput.claimDurationSampleCount === 1
                  ? 'issue with a recorded claim'
                  : 'issues with a recorded claim'}
                .
              </p>
            </div>
          </section>

          <section aria-labelledby="insights-breakdowns-title">
            <h2 id="insights-breakdowns-title" className="section-heading">
              Breakdowns
            </h2>
            <div className="insights-body">
              <h3 className="insights-subheading">By priority</h3>
              {data.byPriority.map((row) => (
                <div className="insights-stat-row" key={row.priority}>
                  <PriorityPill priority={row.priority} />
                  <span className="insights-stat-value">{row.count}</span>
                </div>
              ))}

              <h3 className="insights-subheading">By project</h3>
              {data.byProject.length === 0 ? (
                <p className="state-message">
                  Not enough data yet — no issues created in this range.
                </p>
              ) : (
                data.byProject.map((row) => (
                  <div className="insights-stat-row" key={row.projectId}>
                    <span>
                      {row.projectName}{' '}
                      <span className="issue-key">{row.projectKey}</span>
                    </span>
                    <span className="insights-stat-value">{row.count}</span>
                  </div>
                ))
              )}

              <h3 className="insights-subheading">Top labels</h3>
              {data.topLabels.length === 0 ? (
                <p className="state-message">
                  Not enough data yet — no labels on issues created in this
                  range.
                </p>
              ) : (
                <div className="chip-row">
                  {data.topLabels.map((row) => (
                    <span className="chip" key={row.label}>
                      {row.label} · {row.count}
                    </span>
                  ))}
                </div>
              )}
              <p className="insights-note">
                Breakdowns count issues created in the selected range.
              </p>
            </div>
          </section>
        </>
      )}
    </main>
  );
}
