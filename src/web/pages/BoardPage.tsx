import { useCallback, useEffect, useRef, useState, type DragEvent, type MouseEvent } from 'react';
import { Link } from 'react-router-dom';
import type {
  IssueListItemResponse,
  IssueResponse,
  IssueStatus,
  ProjectResponse,
} from '../../shared/contracts.js';
import { api, errorMessage } from '../api/client.js';
import BoardColumn, { BOARD_STATUSES } from '../components/BoardColumn.js';
import { useLiveRefresh } from '../lib/liveUpdates.js';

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
  const requestSeq = useRef(0);
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;
  const draggingIdRef = useRef(draggingId);
  draggingIdRef.current = draggingId;
  const movesInFlight = useRef(0);
  const pendingLive = useRef(false);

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

  const loadBoard = useCallback(async (mode: 'initial' | 'live') => {
    if (mode === 'live' && (draggingIdRef.current !== null || movesInFlight.current > 0)) {
      pendingLive.current = true;
      return;
    }
    const seq = requestSeq.current + 1;
    requestSeq.current = seq;
    if (mode === 'initial') {
      setLoading(true);
      setError(null);
    }
    const params = new URLSearchParams();
    if (projectIdRef.current !== '') params.set('projectId', String(projectIdRef.current));
    const query = params.toString();
    try {
      const rows = await api<IssueListItemResponse[]>(
        `/api/v1/issues${query !== '' ? `?${query}` : ''}`,
      );
      if (requestSeq.current !== seq) return;
      if (draggingIdRef.current !== null || movesInFlight.current > 0) {
        pendingLive.current = true;
        return;
      }
      setIssues(rows);
      setError(null);
    } catch (err: unknown) {
      if (requestSeq.current !== seq) return;
      setError(errorMessage(err));
    } finally {
      if (requestSeq.current === seq) setLoading(false);
    }
  }, []);

  const flushPendingLive = useCallback(() => {
    if (!pendingLive.current) return;
    if (draggingIdRef.current !== null || movesInFlight.current > 0) return;
    pendingLive.current = false;
    void loadBoard('live');
  }, [loadBoard]);

  useEffect(() => {
    if (!wide) return;
    void loadBoard('initial');
  }, [wide, projectId, retryNonce, loadBoard]);

  useLiveRefresh(() => loadBoard('live'));

  function onCardDragStart(issueId: number, event: DragEvent<HTMLAnchorElement>) {
    draggingIdRef.current = issueId;
    setDraggingId(issueId);
    setMoveError(null);
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', String(issueId));
  }

  function onCardDragEnd() {
    justDraggedAt.current = Date.now();
    draggingIdRef.current = null;
    setDraggingId(null);
    setDropTarget(null);
    flushPendingLive();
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
    draggingIdRef.current = null;
    setDraggingId(null);
    if (issueId === null) return;

    const moving = issues.find((issue) => issue.id === issueId);
    if (!moving || moving.status === status) {
      flushPendingLive();
      return;
    }

    justDraggedAt.current = Date.now();
    movesInFlight.current += 1;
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
      setIssues((current) =>
        current.map((issue) =>
          issue.id === issueId ? { ...issue, status: moving.status } : issue,
        ),
      );
      setMoveError(errorMessage(err));
    } finally {
      movesInFlight.current -= 1;
      flushPendingLive();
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

  // Newest first, like the issues list; the API returns oldest first.
  const visibleIssues = issues
    .filter((issue) => issue.status !== 'cancelled')
    .sort((a, b) => b.id - a.id);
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

      <div
        className="board-columns"
        style={{
          // An empty column stays wide enough to drop a card on.
          gridTemplateColumns: BOARD_STATUSES.map((status) =>
            visibleIssues.some((issue) => issue.status === status)
              ? 'minmax(0, 1fr)'
              : 'minmax(120px, 0.5fr)',
          ).join(' '),
        }}
      >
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
