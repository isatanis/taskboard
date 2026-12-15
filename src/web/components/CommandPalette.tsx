import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import type {
  AssigneeKind,
  CreateIssueRequest,
  IssueListItemResponse,
  IssueResponse,
  ProjectResponse,
} from '../../shared/contracts.js';
import { api, ApiError } from '../api/client.js';
import {
  COMMAND_PALETTE_EVENT,
  ISSUE_RESULT_LIMIT,
  PALETTE_COMMANDS,
  SHORTCUTS,
  agentPromptForIssue,
  classifyGlobalShortcut,
  filterCommands,
  isEditableTarget,
  moveActiveIndex,
  sortIssueResults,
  type PaletteCommand,
} from './commandPaletteModel.js';

type PaletteView = 'closed' | 'search' | 'create';

type PaletteItem =
  | { kind: 'command'; command: PaletteCommand }
  | { kind: 'issue'; issue: IssueListItemResponse }
  | { kind: 'copy-key'; issue: IssueListItemResponse }
  | { kind: 'copy-prompt'; issue: IssueListItemResponse };

const ASSIGNEE_OPTIONS: { value: AssigneeKind; label: string }[] = [
  { value: 'unassigned', label: 'Unassigned' },
  { value: 'user', label: 'User' },
  { value: 'agent', label: 'Agent' },
];

function errorMessage(err: unknown): string {
  return err instanceof ApiError ? err.message : 'Something went wrong. Please try again.';
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy path (e.g. permissions denied).
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    return copied;
  } catch {
    return false;
  }
}

/**
 * Global command palette (⌘K/Ctrl+K, `C`, `?`) mounted in the
 * authenticated shell. All state lives here; the pure shortcut/search
 * rules live in `commandPaletteModel.ts`. The single window keydown
 * listener below is registered once and reads refs, so it never acts on
 * stale state.
 */
export default function CommandPalette() {
  const navigate = useNavigate();
  const [view, setView] = useState<PaletteView>('closed');
  const [helpOpen, setHelpOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<IssueListItemResponse[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [feedback, setFeedback] = useState<string | null>(null);

  const [projects, setProjects] = useState<ProjectResponse[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [projectId, setProjectId] = useState<number | ''>('');
  const [title, setTitle] = useState('');
  const [assigneeKind, setAssigneeKind] = useState<AssigneeKind>('unassigned');
  const [createError, setCreateError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const restoreRef = useRef<HTMLElement | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const helpCloseRef = useRef<HTMLButtonElement>(null);
  const submittingRef = useRef(false);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // Latest-value refs for the once-registered window listener.
  const viewRef = useRef(view);
  viewRef.current = view;
  const helpOpenRef = useRef(helpOpen);
  helpOpenRef.current = helpOpen;
  const queryRef = useRef(query);
  queryRef.current = query;
  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;

  const commands = filterCommands(PALETTE_COMMANDS, query);
  const visibleIssues = query.trim() === '' ? [] : results;
  const bestIssue = visibleIssues[0];
  const items: PaletteItem[] = [
    ...commands.map((command): PaletteItem => ({ kind: 'command', command })),
    ...visibleIssues.map((issue): PaletteItem => ({ kind: 'issue', issue })),
    ...(bestIssue
      ? [
          { kind: 'copy-key', issue: bestIssue } as PaletteItem,
          { kind: 'copy-prompt', issue: bestIssue } as PaletteItem,
        ]
      : []),
  ];
  const itemsRef = useRef(items);
  itemsRef.current = items;

  // Keep the active row in range when the list shrinks (e.g. results land).
  useEffect(() => {
    setActiveIndex((current) => (current >= items.length ? 0 : current));
  }, [items.length]);

  // Debounced issue search via the shared list endpoint (key/title/…).
  useEffect(() => {
    if (view !== 'search') return;
    const term = query.trim();
    if (term === '') {
      setResults([]);
      setSearchLoading(false);
      setSearchError(null);
      return;
    }
    let cancelled = false;
    setSearchLoading(true);
    const timer = setTimeout(() => {
      api<IssueListItemResponse[]>(`/api/v1/issues?search=${encodeURIComponent(term)}`)
        .then((rows) => {
          if (!cancelled) {
            setResults(sortIssueResults(rows, term).slice(0, ISSUE_RESULT_LIMIT));
            setSearchError(null);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setResults([]);
            setSearchError('Could not search issues.');
          }
        })
        .finally(() => {
          if (!cancelled) setSearchLoading(false);
        });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, view]);

  // Load projects when the create form opens (same pattern as QuickCreate).
  useEffect(() => {
    if (view !== 'create') return;
    let cancelled = false;
    setProjectsLoading(true);
    setProjectsError(null);
    api<ProjectResponse[]>('/api/v1/projects')
      .then((rows) => {
        if (cancelled) return;
        setProjects(rows);
        setProjectId((current) =>
          current !== '' && rows.some((project) => project.id === current)
            ? current
            : (rows[0]?.id ?? ''),
        );
      })
      .catch((err: unknown) => {
        if (!cancelled) setProjectsError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setProjectsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [view]);

  useEffect(() => {
    if (view === 'search') inputRef.current?.focus();
  }, [view]);

  useEffect(() => {
    if (view === 'create') titleRef.current?.focus();
  }, [view]);

  useEffect(() => {
    if (helpOpen) helpCloseRef.current?.focus();
  }, [helpOpen]);

  useEffect(
    () => () => {
      if (feedbackTimerRef.current !== undefined) clearTimeout(feedbackTimerRef.current);
    },
    [],
  );

  function captureRestoreTarget(): void {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement)) return;
    // Already inside the palette/help backdrop: keep the original target
    // captured when the palette first opened.
    if (active.closest('.command-palette-backdrop')) return;
    restoreRef.current = active;
  }

  function restoreFocus(): void {
    const target = restoreRef.current;
    restoreRef.current = null;
    if (!target) return;
    // Defer until after React unmounts the palette, otherwise removing
    // the focused input would reset focus back to <body>.
    requestAnimationFrame(() => {
      if (!document.contains(target)) return;
      try {
        target.focus({ preventScroll: true });
      } catch {
        // Target detached between the check and the focus call.
      }
    });
  }

  function showFeedback(message: string): void {
    setFeedback(message);
    if (feedbackTimerRef.current !== undefined) clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = setTimeout(() => setFeedback(null), 2000);
  }

  function resetSearch(): void {
    setQuery('');
    setResults([]);
    setSearchLoading(false);
    setSearchError(null);
    setActiveIndex(0);
    setFeedback(null);
  }

  function openPaletteSearch(): void {
    captureRestoreTarget();
    resetSearch();
    setView('search');
  }

  function openCreate(seedTitle: string, agent: boolean): void {
    captureRestoreTarget();
    setTitle(seedTitle);
    setAssigneeKind(agent ? 'agent' : 'unassigned');
    setCreateError(null);
    setFeedback(null);
    setView('create');
  }

  function closePalette(restore: boolean): void {
    if (feedbackTimerRef.current !== undefined) clearTimeout(feedbackTimerRef.current);
    resetSearch();
    setView('closed');
    if (restore) restoreFocus();
  }

  function openHelp(): void {
    captureRestoreTarget();
    setHelpOpen(true);
  }

  function closeHelp(): void {
    setHelpOpen(false);
    restoreFocus();
  }

  function handleEscape(): void {
    if (viewRef.current === 'create') {
      if (submittingRef.current) return;
      setCreateError(null);
      setView('search');
      return;
    }
    if (queryRef.current.trim() !== '') {
      resetSearch();
      return;
    }
    closePalette(true);
  }

  async function copyAndFeedback(text: string, successMessage: string): Promise<void> {
    const copied = await copyText(text);
    showFeedback(copied ? successMessage : 'Copy failed — please copy it manually.');
  }

  function runItem(item: PaletteItem): void {
    if (item.kind === 'issue') {
      closePalette(true);
      navigate(`/issues/${encodeURIComponent(item.issue.key)}`);
      return;
    }
    if (item.kind === 'copy-key') {
      void copyAndFeedback(item.issue.key, `Copied ${item.issue.key}`);
      return;
    }
    if (item.kind === 'copy-prompt') {
      void copyAndFeedback(
        agentPromptForIssue(item.issue),
        `Copied agent prompt for ${item.issue.key}`,
      );
      return;
    }
    const { command } = item;
    if (command.path) {
      closePalette(true);
      navigate(command.path);
      return;
    }
    if (command.id === 'create-issue') {
      openCreate(queryRef.current.trim(), false);
      return;
    }
    if (command.id === 'create-issue-agent') {
      openCreate(queryRef.current.trim(), true);
      return;
    }
    if (command.id === 'shortcuts-help') {
      // Keep restoreRef pointing at the element focused before the
      // palette opened; closing help returns focus there.
      closePalette(false);
      openHelp();
    }
  }
  const runItemRef = useRef(runItem);
  runItemRef.current = runItem;

  // Single global listener: ⌘K toggle, `C`/`?` openers, Esc staging,
  // and ↑/↓/Enter while the palette search view is open.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const modalOpen = document.querySelector('.quick-create-backdrop') !== null;
      const action = classifyGlobalShortcut({
        event,
        editable: isEditableTarget(event.target),
        paletteOpen: viewRef.current !== 'closed',
        helpOpen: helpOpenRef.current,
        modalOpen,
      });

      if (action === 'toggle-palette') {
        event.preventDefault();
        if (helpOpenRef.current) {
          setHelpOpen(false);
          openPaletteSearch();
        } else if (viewRef.current !== 'closed') {
          closePalette(true);
        } else {
          openPaletteSearch();
        }
        return;
      }

      if (helpOpenRef.current) {
        if (event.key === 'Escape') {
          event.preventDefault();
          setHelpOpen(false);
          restoreFocus();
        }
        return;
      }

      if (viewRef.current !== 'closed') {
        if (event.key === 'Escape') {
          event.preventDefault();
          handleEscape();
          return;
        }
        if (viewRef.current === 'search') {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            setActiveIndex((current) => moveActiveIndex(current, 1, itemsRef.current.length));
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            setActiveIndex((current) => moveActiveIndex(current, -1, itemsRef.current.length));
          } else if (event.key === 'Enter') {
            const target = event.target;
            // A focused row button handles Enter natively via click.
            if (
              target !== null &&
              typeof target === 'object' &&
              'tagName' in target &&
              (target as { tagName?: unknown }).tagName === 'BUTTON'
            ) {
              return;
            }
            event.preventDefault();
            const item = itemsRef.current[activeIndexRef.current];
            if (item) runItemRef.current(item);
          }
        }
        return;
      }

      if (action === 'open-palette-create') {
        event.preventDefault();
        openCreate('', false);
      } else if (action === 'open-help') {
        event.preventDefault();
        openHelp();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // Helpers above only touch refs/setState/navigate, which are stable,
    // so registering once is safe.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Topbar trigger dispatches this event (see App.tsx).
  useEffect(() => {
    const onOpen = (event: Event) => {
      if (viewRef.current !== 'closed' || helpOpenRef.current) return;
      const detail = (event as CustomEvent<{ view?: string }>).detail;
      if (detail?.view === 'create') openCreate('', false);
      else openPaletteSearch();
    };
    window.addEventListener(COMMAND_PALETTE_EVENT, onOpen);
    return () => window.removeEventListener(COMMAND_PALETTE_EVENT, onOpen);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function onCreateSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submittingRef.current) return;
    if (projectId === '') {
      setCreateError('Choose a project');
      return;
    }
    if (title.trim() === '') {
      setCreateError('Title is required');
      return;
    }
    // Omit repositoryIds on purpose: the server inherits the project's
    // default repositories when the field is absent (an explicit [] would
    // mean "link none").
    const payload: CreateIssueRequest = {
      projectId,
      title: title.trim(),
      assigneeKind,
    };
    submittingRef.current = true;
    setBusy(true);
    setCreateError(null);
    try {
      const created = await api<IssueResponse>('/api/v1/issues', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      closePalette(true);
      navigate(`/issues/${encodeURIComponent(created.key)}`);
    } catch (err) {
      setCreateError(errorMessage(err));
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  }

  if (view === 'closed' && !helpOpen) return null;

  const noProjects = !projectsLoading && projectsError === null && projects.length === 0;
  const selectedProject =
    projectId === '' ? undefined : projects.find((project) => project.id === projectId);
  const defaultRepositoryCount = selectedProject?.defaultRepositoryIds.length ?? 0;
  const issueStart = commands.length;
  const copyStart = issueStart + visibleIssues.length;

  function commandRow(item: PaletteItem, command: PaletteCommand, index: number) {
    const active = index === activeIndex;
    return (
      <div
        key={command.id}
        id={`palette-item-${index}`}
        role="option"
        aria-selected={active}
        className={`palette-row${active ? ' active' : ''}`}
        onMouseDown={(event) => event.preventDefault()}
        onMouseEnter={() => setActiveIndex(index)}
        onClick={() => runItem(item)}
      >
        <span className="palette-row-label">{command.label}</span>
        {command.hint && (
          <span className="palette-row-hint">
            <kbd>{command.hint}</kbd>
          </span>
        )}
      </div>
    );
  }

  function issueRow(item: PaletteItem, issue: IssueListItemResponse, index: number) {
    const active = index === activeIndex;
    return (
      <div
        key={issue.key}
        id={`palette-item-${index}`}
        role="option"
        aria-selected={active}
        className={`palette-row${active ? ' active' : ''}`}
        onMouseDown={(event) => event.preventDefault()}
        onMouseEnter={() => setActiveIndex(index)}
        onClick={() => runItem(item)}
      >
        <span className="palette-row-key">{issue.key}</span>
        <span className="palette-row-title">{issue.title}</span>
        <span className="palette-row-actions">
          <button
            type="button"
            className="palette-copy-button"
            aria-label={`Copy key ${issue.key}`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation();
              void copyAndFeedback(issue.key, `Copied ${issue.key}`);
            }}
          >
            Copy key
          </button>
          <button
            type="button"
            className="palette-copy-button"
            aria-label={`Copy agent prompt for ${issue.key}`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation();
              void copyAndFeedback(
                agentPromptForIssue(issue),
                `Copied agent prompt for ${issue.key}`,
              );
            }}
          >
            Copy prompt
          </button>
        </span>
      </div>
    );
  }

  return (
    <>
      {view !== 'closed' && (
        <div
          className="command-palette-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closePalette(true);
          }}
        >
          <div
            className="command-palette-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={view === 'create' ? 'Create issue' : 'Command palette'}
          >
            {view === 'search' ? (
              <>
                <input
                  ref={inputRef}
                  className="command-palette-input"
                  type="text"
                  value={query}
                  placeholder="Search issues or commands…"
                  aria-label="Search commands and issues"
                  aria-activedescendant={
                    items.length > 0 ? `palette-item-${activeIndex}` : undefined
                  }
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setActiveIndex(0);
                  }}
                />
                {feedback !== null && (
                  <p className="palette-feedback" role="status">
                    {feedback}
                  </p>
                )}
                <div className="palette-list" role="listbox" aria-label="Commands and issues">
                  {commands.length > 0 && (
                    <>
                      <p className="palette-section-label">Commands</p>
                      {commands.map((command, offset) =>
                        commandRow({ kind: 'command', command }, command, offset),
                      )}
                    </>
                  )}
                  {visibleIssues.length > 0 && (
                    <>
                      <p className="palette-section-label">Issues</p>
                      {visibleIssues.map((issue, offset) =>
                        issueRow({ kind: 'issue', issue }, issue, issueStart + offset),
                      )}
                    </>
                  )}
                  {bestIssue && (
                    <>
                      <p className="palette-section-label">For {bestIssue.key}</p>
                      {commandRow(
                        { kind: 'copy-key', issue: bestIssue },
                        {
                          id: 'copy-key',
                          label: `Copy issue key ${bestIssue.key}`,
                          keywords: 'copy key clipboard',
                        },
                        copyStart,
                      )}
                      {commandRow(
                        { kind: 'copy-prompt', issue: bestIssue },
                        {
                          id: 'copy-prompt',
                          label: `Copy agent prompt for ${bestIssue.key}`,
                          keywords: 'copy agent prompt handoff work_on_issue get_issue_context',
                        },
                        copyStart + 1,
                      )}
                    </>
                  )}
                  {query.trim() === '' && (
                    <p className="palette-empty">Type a key or title to search issues.</p>
                  )}
                  {searchLoading && <p className="palette-empty">Searching…</p>}
                  {!searchLoading &&
                    searchError === null &&
                    query.trim() !== '' &&
                    visibleIssues.length === 0 && (
                      <p className="palette-empty">No issues match “{query.trim()}”.</p>
                    )}
                  {searchError !== null && (
                    <p className="palette-empty" role="alert">
                      {searchError}
                    </p>
                  )}
                </div>
                <p className="palette-footer-hints">
                  <span>
                    <kbd>↑</kbd>
                    <kbd>↓</kbd> navigate
                  </span>
                  <span>
                    <kbd>Enter</kbd> open
                  </span>
                  <span>
                    <kbd>Esc</kbd> close
                  </span>
                </p>
              </>
            ) : (
              <form className="auth-form" onSubmit={onCreateSubmit}>
                <h2 className="command-palette-title">Create issue</h2>
                {createError !== null && (
                  <p className="inline-error" role="alert">
                    {createError}
                  </p>
                )}
                {projectsError !== null && (
                  <p className="inline-error" role="alert">
                    {projectsError}
                  </p>
                )}

                <div className="field">
                  <label htmlFor="palette-create-project">Project</label>
                  <select
                    id="palette-create-project"
                    value={projectId}
                    disabled={busy || projectsLoading}
                    required
                    onChange={(event) => setProjectId(Number(event.target.value))}
                  >
                    {projectsLoading && <option value="">Loading projects…</option>}
                    {!projectsLoading &&
                      projects.map((project) => (
                        <option key={project.id} value={project.id}>
                          {project.name}
                        </option>
                      ))}
                  </select>
                  {defaultRepositoryCount > 0 && (
                    <span className="field-hint">
                      Will link {defaultRepositoryCount} default{' '}
                      {defaultRepositoryCount === 1 ? 'repository' : 'repositories'} from this
                      project.
                    </span>
                  )}
                  {noProjects && (
                    <span className="field-hint">
                      No projects yet. Create a project first, then add issues here.
                    </span>
                  )}
                </div>

                <div className="field">
                  <label htmlFor="palette-create-title">Title</label>
                  <input
                    ref={titleRef}
                    id="palette-create-title"
                    type="text"
                    value={title}
                    disabled={busy}
                    required
                    onChange={(event) => setTitle(event.target.value)}
                  />
                </div>

                <div className="field">
                  <label htmlFor="palette-create-assignee">Assignee</label>
                  <select
                    id="palette-create-assignee"
                    value={assigneeKind}
                    disabled={busy}
                    onChange={(event) =>
                      setAssigneeKind(event.target.value as AssigneeKind)
                    }
                  >
                    {ASSIGNEE_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="command-palette-actions">
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => {
                      setCreateError(null);
                      setView('search');
                    }}
                    disabled={busy}
                  >
                    Back
                  </button>
                  <button
                    type="submit"
                    className="primary-button"
                    disabled={busy || projectsLoading || projectId === ''}
                  >
                    {busy ? 'Creating…' : 'Create issue'}
                  </button>
                </div>
                <p className="palette-footer-hints">
                  <span>
                    <kbd>Esc</kbd> back to search
                  </span>
                </p>
              </form>
            )}
          </div>
        </div>
      )}

      {helpOpen && (
        <div
          className="command-palette-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeHelp();
          }}
        >
          <div
            className="command-palette-dialog shortcuts-help-dialog"
            role="dialog"
            aria-modal="true"
            aria-label="Keyboard shortcuts"
          >
            <h2 className="command-palette-title">Keyboard shortcuts</h2>
            <ul className="shortcut-list">
              {SHORTCUTS.map((shortcut) => (
                <li key={shortcut.keys} className="shortcut-row">
                  <span className="shortcut-keys">
                    <kbd>{shortcut.keys}</kbd>
                  </span>
                  <span className="shortcut-description">{shortcut.description}</span>
                </li>
              ))}
            </ul>
            <div className="command-palette-actions">
              <button
                ref={helpCloseRef}
                type="button"
                className="secondary-button"
                onClick={closeHelp}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
