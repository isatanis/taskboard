import { useEffect, useRef, useState, type DragEvent, type MouseEvent } from 'react';
import { Link } from 'react-router-dom';
import type {
  IssueListItemResponse,
  IssueResponse,
  IssueStatus,
  ProjectResponse,
} from '../../shared/contracts.js';
import { api, ApiError } from '../api/client.js';
import BoardColumn, { BOARD_STATUSES } from '../components/BoardColumn.js';

function errorMessage(err: unknown): string {
  return err instanceof ApiError ? err.message : 'Something went wrong. Please try again.';
}

/**
 * Wide-viewport gate: below 1024px the board is not rendered (and its data
 * is not fetched); the page links back to /issues instead. The CSS layer
 * (.board-mobile-note / .board-columns) mirrors this breakpoint so the
 * layout never flashes columns on a narrow screen.
 */
function useWideBoard(): boolean {
  const [wide, setWide] = useState<boolean>(() =>
    typeof window === 'undefined'
      ? true
      : window.matchMedia('(min-width: 1024px)').matches,
  );

  useEffect(() => {
    const query = window.matchMedia('(min-width: 1024px)');
    const onChange = () => setWide(query.matches);
    onChange();
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);

  return wide;
}

export default function BoardPage() {
  const wide = useWideBoard();
  const [projects, setProjects] = useState<ProjectResponse[]>([]);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [projectId, setProjectId] = useState<number | ''>('');
  const [issues, setIssues] = useState<IssueListItemResponse[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [draggingId, setDraggingId] = useState<number | null>(null);
  const [dropTarget, setDropTarget] = useState<IssueStatus | null>(null);
  const justDraggedAt = useRef(0);

  useEffect(() => {
    if (!wide) return;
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
  }, [wide]);

  useEffect(() => {
    if (!wide) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    const params = new URLSearchParams();
    if (projectId !== '') params.set('projectId', String(projectId));
    const query = params.toString();
    api<IssueListItemResponse[]>(`/api/v1/issues${query !== '' ? `?${query}` : ''}`)
      .then((rows) => {
        if (!cancelled) setIssues(rows);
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
  }, [wide, projectId, retryNonce]);

  function onCardDragStart(issueId: number, event: DragEvent<HTMLAnchorElement>) {
    setDraggingId(issueId);
    setMoveError(null);
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', String(issueId));
  }

  function onCardDragEnd() {
    justDraggedAt.current = Date.now();
    setDraggingId(null);
    setDropTarget(null);
  }

  // A click that follows a drag (some browsers fire one after drop near the
  // origin) must not navigate; a plain click without dragging still does.
  function onCardClick(event: MouseEvent<HTMLAnchorElement>) {
    if (Date.now() - justDraggedAt.current < 300) {
      event.preventDefault();
    }
  }

  function onDragOverColumn(status: IssueStatus, event: DragEvent<HTMLElement>) {
    if (draggingId === null) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    setDropTarget(status);
  }

  function onDragLeaveColumn(status: IssueStatus) {
    setDropTarget((current) => (current === status ? null : current));
  }

  async function onDropColumn(status: IssueStatus, event: DragEvent<HTMLElement>) {
    event.preventDefault();
    setDropTarget(null);
    const issueId = draggingId;
    setDraggingId(null);
    if (issueId === null) return;

    const previous = issues;
    const moving = issues.find((issue) => issue.id === issueId);
    if (!moving || moving.status === status) return;

    justDraggedAt.current = Date.now();
    setIssues((current) =>
      current.map((issue) =>
        issue.id === issueId ? { ...issue, status } : issue,
      ),
    );

    try {
      const updated = await api<IssueResponse>(`/api/v1/issues/${issueId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      setIssues((current) =>
        current.map((issue) =>
          issue.id === updated.id ? { ...issue, ...updated } : issue,
        ),
      );
    } catch (err) {
      setIssues(previous);
      setMoveError(errorMessage(err));
    }
  }

  if (!wide) {
    return (
      <main className="page">
        <h1>Board</h1>
        <div className="board-mobile-note">
          <p>
            The kanban board needs a wider screen (at least 1024px). Use the
            issues list on this device instead.
          </p>
          <Link className="primary-button board-mobile-link" to="/issues">
            Open issues list
          </Link>
        </div>
      </main>
    );
  }

  const visibleIssues = issues.filter((issue) => issue.status !== 'cancelled');
  const hasActiveFilter = projectId !== '';

  return (
    <main className="page board-page">
      <h1>
        Board
        {!loading && !error && <span className="record-count">{visibleIssues.length}</span>}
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
      </section>

      {moveError !== null && (
        <div className="inline-error" role="alert">
          <p>{moveError}</p>
          <button
            type="button"
            className="secondary-button"
            onClick={() => setMoveError(null)}
          >
            Dismiss
          </button>
        </div>
      )}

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

      {loading && <p className="state-message" aria-busy="true">Loading board…</p>}

      {!loading && error === null && visibleIssues.length === 0 && (
        <p className="state-message">
          {hasActiveFilter ? 'No issues match this project filter.' : 'No issues yet.'}
        </p>
      )}

      <div className="board-columns">
        {BOARD_STATUSES.map((status) => (
          <BoardColumn
            key={status}
            status={status}
            issues={visibleIssues.filter((issue) => issue.status === status)}
            draggingId={draggingId}
            isDropTarget={dropTarget === status && draggingId !== null}
            onCardDragStart={onCardDragStart}
            onCardDragEnd={onCardDragEnd}
            onCardClick={onCardClick}
            onDragOverColumn={onDragOverColumn}
            onDragLeaveColumn={onDragLeaveColumn}
            onDropColumn={(columnStatus, event) => void onDropColumn(columnStatus, event)}
          />
        ))}
      </div>
    </main>
  );
}
