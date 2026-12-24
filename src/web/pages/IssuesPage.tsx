import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  IssueListItemResponse,
  IssueStatus,
  ProjectResponse,
} from '../../shared/contracts.js';
import { api, errorMessage } from '../api/client.js';
import IssueCard from '../components/IssueCard.js';
import { ISSUE_STATUSES, statusLabel } from '../components/StatusPill.js';
import { useLiveRefresh } from '../lib/liveUpdates.js';

/**
 * Orders subs directly beneath their parent when both survive the active
 * filters; a sub whose parent is filtered out keeps its own place so status
 * filters keep working on both levels. Top-level issues run newest first (the
 * API, shared with MCP, returns oldest first); subs keep their plan order.
 */
export function groupedIssues(issues: IssueListItemResponse[]): IssueListItemResponse[] {
  const presentIds = new Set(issues.map((i) => i.id));
  const childrenByParentId = new Map<number, IssueListItemResponse[]>();
  for (const issue of issues) {
    if (issue.parentId !== null && presentIds.has(issue.parentId)) {
      const siblings = childrenByParentId.get(issue.parentId) ?? [];
      siblings.push(issue);
      childrenByParentId.set(issue.parentId, siblings);
    }
  }
  const ordered: IssueListItemResponse[] = [];
  for (const issue of [...issues].sort((a, b) => b.id - a.id)) {
    if (issue.parentId !== null && presentIds.has(issue.parentId)) continue;
    ordered.push(issue);
    for (const child of childrenByParentId.get(issue.id) ?? []) {
      ordered.push(child);
    }
  }
  return ordered;
}

export default function IssuesPage() {
  const [projects, setProjects] = useState<ProjectResponse[]>([]);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [projectId, setProjectId] = useState<number | ''>('');
  const [status, setStatus] = useState<IssueStatus | ''>('');
  const [agentOnly, setAgentOnly] = useState(false);
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [issues, setIssues] = useState<IssueListItemResponse[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const requestSeq = useRef(0);
  const filtersRef = useRef({ projectId, status, agentOnly, debouncedSearch });
  filtersRef.current = { projectId, status, agentOnly, debouncedSearch };

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(searchInput.trim()), 300);
    return () => clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    let cancelled = false;
    api<ProjectResponse[]>('/api/v1/projects')
      .then((rows) => {
        if (!cancelled) setProjects(rows);
      })
      .catch((err: unknown) => {
        if (!cancelled) setProjectsError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const loadIssues = useCallback(async (mode: 'initial' | 'live') => {
    const seq = requestSeq.current + 1;
    requestSeq.current = seq;
    if (mode === 'initial') {
      setLoading(true);
      setError(null);
    }
    const filters = filtersRef.current;
    const params = new URLSearchParams();
    if (filters.projectId !== '') params.set('projectId', String(filters.projectId));
    if (filters.status !== '') params.set('status', filters.status);
    if (filters.agentOnly) params.set('assigneeKind', 'agent');
    if (filters.debouncedSearch !== '') params.set('search', filters.debouncedSearch);
    const query = params.toString();
    try {
      const rows = await api<IssueListItemResponse[]>(
        `/api/v1/issues${query !== '' ? `?${query}` : ''}`,
      );
      if (requestSeq.current !== seq) return;
      setIssues(rows);
      setError(null);
    } catch (err: unknown) {
      if (requestSeq.current !== seq) return;
      // A failed live refresh leaves the current rows on screen.
      setError(errorMessage(err));
    } finally {
      if (requestSeq.current === seq) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadIssues('initial');
  }, [projectId, status, agentOnly, debouncedSearch, retryNonce, loadIssues]);

  useLiveRefresh(() => loadIssues('live'));

  const hasFilters = projectId !== '' || status !== '' || agentOnly || debouncedSearch !== '';

  return (
    <main className="page">
      <h1>
        Issues
        {!loading && !error && <span className="record-count">{issues.length}</span>}
      </h1>

      <section className="filters" aria-label="Filters">
        <div className="project-chips" role="group" aria-label="Filter by project">
          <button
            type="button"
            className={`filter-chip${projectId === '' ? ' active' : ''}`}
            aria-pressed={projectId === ''}
            onClick={() => setProjectId('')}
          >
            All projects
          </button>
          {projects.map((project) => (
            <button
              key={project.id}
              type="button"
              className={`filter-chip${projectId === project.id ? ' active' : ''}`}
              aria-pressed={projectId === project.id}
              onClick={() => setProjectId(project.id)}
            >
              {project.name}
            </button>
          ))}
        </div>
        {projectsError !== null && <p className="filter-note">Could not load projects.</p>}

        <div className="filter-row">
          <div className="field filter-search">
            <label htmlFor="issues-search">Search</label>
            <input
              id="issues-search"
              type="search"
              placeholder="Title, description or key"
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
            />
          </div>

          <div className="field filter-status">
            <label htmlFor="issues-status">Status</label>
            <select
              id="issues-status"
              value={status}
              onChange={(event) => setStatus(event.target.value as IssueStatus | '')}
            >
              <option value="">All statuses</option>
              {ISSUE_STATUSES.map((option) => (
                <option key={option} value={option}>
                  {statusLabel(option)}
                </option>
              ))}
            </select>
          </div>

          <label className="toggle-label" htmlFor="issues-agent-only">
            <input
              id="issues-agent-only"
              type="checkbox"
              checked={agentOnly}
              onChange={(event) => setAgentOnly(event.target.checked)}
            />
            Assigned to agent
          </label>
        </div>
      </section>

      {error !== null && (
        <div className="inline-error" role="alert">
          <p>{error}</p>
          <button type="button" className="secondary-button" onClick={() => setRetryNonce((n) => n + 1)}>
            Retry
          </button>
        </div>
      )}

      {loading && issues.length === 0 && error === null && (
        <p className="state-message" aria-busy="true">
          Loading issues…
        </p>
      )}
      {loading && issues.length > 0 && (
        <p className="state-message" aria-busy="true">
          Updating…
        </p>
      )}

      {!loading && error === null && issues.length === 0 && (
        <p className="state-message">
          {hasFilters ? 'No issues match these filters.' : 'No issues yet.'}
        </p>
      )}

      {issues.length > 0 && (
        <div className="issue-list">
          <div className="ledger-columns" aria-hidden="true">
            <span>Key</span>
            <span>Issue / Repository</span>
            <span>Status</span>
            <span>Priority</span>
          </div>
          {groupedIssues(issues).map((issue) => (
            <IssueCard
              key={issue.id}
              issue={issue}
              isSub={issue.parentId !== null && issues.some((i) => i.id === issue.parentId)}
            />
          ))}
        </div>
      )}
    </main>
  );
}
