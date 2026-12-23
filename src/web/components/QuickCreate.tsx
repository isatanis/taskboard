import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import type {
  AssigneeKind,
  CreateIssueRequest,
  IssueResponse,
  Priority,
  ProjectResponse,
} from '../../shared/contracts.js';
import { api, errorMessage } from '../api/client.js';
import MarkdownEditor from './MarkdownEditor.js';
import { PRIORITIES, priorityLabel } from './PriorityPill.js';

/**
 * Dispatched on `window` by the shell (the `+` buttons) to open this
 * dialog. ⌘K/Ctrl+K belongs to the command palette instead (see
 * CommandPalette), so the `+` buttons keep opening quick-create directly.
 */
export const QUICK_CREATE_EVENT = 'taskboard:quick-create';

export default function QuickCreate() {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [projects, setProjects] = useState<ProjectResponse[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [projectId, setProjectId] = useState<number | ''>('');
  const [title, setTitle] = useState('');
  const [descriptionMd, setDescriptionMd] = useState('');
  const [draftAttachmentIds, setDraftAttachmentIds] = useState<number[]>([]);
  const [priority, setPriority] = useState<Priority>('none');
  // Capture (unassigned) vs assign (agent) are distinct acts chosen by
  // the caller — the `+` menu and this select agree on the seed value.
  const [assigneeKind, setAssigneeKind] = useState<AssigneeKind>('unassigned');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const submitting = useRef(false);
  const titleRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<{ assigneeKind?: string }>).detail;
      setTitle('');
      setDescriptionMd('');
      setDraftAttachmentIds([]);
      setPriority('none');
      setAssigneeKind(
        detail?.assigneeKind === 'agent' || detail?.assigneeKind === 'user'
          ? detail.assigneeKind
          : 'unassigned',
      );
      setError(null);
      setOpen(true);
    };
    window.addEventListener(QUICK_CREATE_EVENT, onOpen);
    return () => window.removeEventListener(QUICK_CREATE_EVENT, onOpen);
  }, []);

  // Fetch projects when the dialog opens; default the select to the first
  // project (keeping a still-valid previous selection when reopening).
  useEffect(() => {
    if (!open) return;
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
  }, [open]);

  useEffect(() => {
    if (open) titleRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || submitting.current) return;
      event.preventDefault();
      setOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);

  function close() {
    if (submitting.current) return;
    setOpen(false);
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current || uploading) return;
    if (projectId === '') {
      setError('Choose a project');
      return;
    }
    if (title.trim() === '') {
      setError('Title is required');
      return;
    }
    // Omit repositoryIds on purpose: the server inherits the project's
    // default repositories when the field is absent (an explicit [] would
    // mean "link none").
    const payload: CreateIssueRequest = {
      projectId,
      title: title.trim(),
      ...(descriptionMd.trim() !== '' ? { descriptionMd } : {}),
      ...(draftAttachmentIds.length > 0 ? { attachmentIds: draftAttachmentIds } : {}),
      priority,
      assigneeKind,
    };
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      const created = await api<IssueResponse>('/api/v1/issues', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      setOpen(false);
      navigate(`/issues/${encodeURIComponent(created.key)}`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  if (!open) return null;

  const noProjects = !projectsLoading && projectsError === null && projects.length === 0;
  const selectedProject =
    projectId === '' ? undefined : projects.find((project) => project.id === projectId);
  const defaultRepositoryCount = selectedProject?.defaultRepositoryIds.length ?? 0;

  return (
    <div
      className="quick-create-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        className="quick-create-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Quick create issue"
      >
        <h2 className="quick-create-title">New issue</h2>
        <form className="auth-form" onSubmit={onSubmit}>
          {error !== null && (
            <p className="inline-error" role="alert">
              {error}
            </p>
          )}
          {projectsError !== null && (
            <p className="inline-error" role="alert">
              {projectsError}
            </p>
          )}

          <div className="field">
            <label htmlFor="quick-create-project">Project</label>
            <select
              id="quick-create-project"
              value={projectId}
              disabled={busy || projectsLoading}
              required
              onChange={(event) => {
                setProjectId(Number(event.target.value));
              }}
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
                {defaultRepositoryCount === 1 ? 'repository' : 'repositories'} from this project.
              </span>
            )}
            {noProjects && (
              <span className="field-hint">
                No projects yet. Create a project first, then add issues here.
              </span>
            )}
          </div>

          <div className="field">
            <label htmlFor="quick-create-title">Title</label>
            <input
              ref={titleRef}
              id="quick-create-title"
              type="text"
              value={title}
              disabled={busy}
              required
              onChange={(event) => setTitle(event.target.value)}
            />
          </div>

          <div className="field">
            <label htmlFor="quick-create-description">Description (Markdown)</label>
            <MarkdownEditor
              id="quick-create-description"
              rows={4}
              value={descriptionMd}
              disabled={busy}
              upload={{
                kind: 'draft',
                onUploaded: (file) =>
                  setDraftAttachmentIds((ids) => (ids.includes(file.id) ? ids : [...ids, file.id])),
              }}
              attachmentIds={draftAttachmentIds}
              onUploadingChange={setUploading}
              onChange={setDescriptionMd}
            />
          </div>

          <div className="field">
            <label htmlFor="quick-create-assignee">Assignee</label>
            <select
              id="quick-create-assignee"
              value={assigneeKind}
              disabled={busy}
              onChange={(event) => setAssigneeKind(event.target.value as AssigneeKind)}
            >
              <option value="unassigned">Unassigned (capture)</option>
              <option value="user">User</option>
              <option value="agent">Agent (assign)</option>
            </select>
            <span className="field-hint">
              Eligible issues are queued for an agent automatically, regardless of this label.
            </span>
          </div>

          <div className="field">
            <label htmlFor="quick-create-priority">Priority</label>
            <select
              id="quick-create-priority"
              value={priority}
              disabled={busy}
              onChange={(event) => setPriority(event.target.value as Priority)}
            >
              {PRIORITIES.map((option) => (
                <option key={option} value={option}>
                  {priorityLabel(option)}
                </option>
              ))}
            </select>
          </div>

          <div className="quick-create-actions">
            <button
              type="button"
              className="secondary-button"
              onClick={close}
              disabled={busy}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="primary-button"
              disabled={busy || uploading || projectsLoading || projectId === ''}
            >
              {busy ? 'Creating…' : 'Create issue'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
