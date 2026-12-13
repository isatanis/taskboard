import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type {
  CreateProjectRequest,
  OnPrMerged,
  ProjectResponse,
  RepositoryResponse,
  UpdateProjectRequest,
} from '../../shared/contracts.js';
import { api, ApiError } from '../api/client.js';
import Markdown from '../components/Markdown.js';

function errorMessage(err: unknown): string {
  return err instanceof ApiError ? err.message : 'Something went wrong. Please try again.';
}

function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

const ON_PR_MERGED_OPTIONS: { value: OnPrMerged; label: string }[] = [
  { value: 'none', label: 'Do nothing' },
  { value: 'review', label: 'Move to review' },
  { value: 'done', label: 'Mark done' },
];

function onPrMergedLabel(value: OnPrMerged): string {
  return ON_PR_MERGED_OPTIONS.find((option) => option.value === value)?.label ?? value;
}

interface ProjectFormProps {
  project: ProjectResponse | null;
  repositories: RepositoryResponse[];
  repositoriesError: string | null;
  onSave: (payload: CreateProjectRequest | UpdateProjectRequest) => Promise<void>;
  onCancel?: () => void;
}

function ProjectForm({ project, repositories, repositoriesError, onSave, onCancel }: ProjectFormProps) {
  const isEdit = project !== null;
  const submitting = useRef(false);
  const [name, setName] = useState(project?.name ?? '');
  const [slug, setSlug] = useState(project?.slug ?? '');
  const [keyPrefix, setKeyPrefix] = useState(project?.keyPrefix ?? '');
  const [descriptionMd, setDescriptionMd] = useState(project?.descriptionMd ?? '');
  const [onPrMerged, setOnPrMerged] = useState<OnPrMerged>(project?.onPrMerged ?? 'review');
  const [defaultRepositoryIds, setDefaultRepositoryIds] = useState<number[]>(
    project?.defaultRepositoryIds ?? [],
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    if (name.trim() === '') {
      setError('Name is required');
      return;
    }
    if (slug.trim() === '') {
      setError('Slug is required');
      return;
    }
    if (!isEdit && !/^[A-Z]{2,5}$/.test(keyPrefix.trim())) {
      setError('Key prefix must be 2-5 uppercase letters');
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      if (project === null) {
        await onSave({
          name: name.trim(),
          slug: slug.trim(),
          keyPrefix: keyPrefix.trim(),
          descriptionMd,
          onPrMerged,
          defaultRepositoryIds,
        });
        setName('');
        setSlug('');
        setKeyPrefix('');
        setDescriptionMd('');
        setOnPrMerged('review');
        setDefaultRepositoryIds([]);
      } else {
        await onSave({
          name: name.trim(),
          slug: slug.trim(),
          descriptionMd,
          onPrMerged,
          defaultRepositoryIds,
        });
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  const idPrefix = isEdit ? `project-edit-${project.id}` : 'project-create';

  return (
    <form className="auth-form" onSubmit={onSubmit} noValidate>
      {error !== null && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}

      <div className="field-row">
        <div className="field">
          <label htmlFor={`${idPrefix}-name`}>Name</label>
          <input
            id={`${idPrefix}-name`}
            type="text"
            value={name}
            onChange={(event) => setName(event.target.value)}
            required
          />
        </div>

        <div className="field">
          <label htmlFor={`${idPrefix}-slug`}>Slug</label>
          <input
            id={`${idPrefix}-slug`}
            type="text"
            value={slug}
            onChange={(event) => setSlug(event.target.value)}
            required
          />
        </div>
      </div>

      <div className="field">
        <label htmlFor={`${idPrefix}-key-prefix`}>Key prefix</label>
        <input
          id={`${idPrefix}-key-prefix`}
          type="text"
          className="mono-input"
          value={keyPrefix}
          disabled={isEdit}
          onChange={(event) => setKeyPrefix(event.target.value)}
          required={!isEdit}
          aria-describedby={`${idPrefix}-key-prefix-hint`}
        />
        <span className="field-hint" id={`${idPrefix}-key-prefix-hint`}>
          {isEdit
            ? "Can't be changed — issued keys embed prefix."
            : '2-5 uppercase letters, e.g. TB. Issue keys look like TB-1.'}
        </span>
      </div>

      <div className="field">
        <label htmlFor={`${idPrefix}-description`}>Description (Markdown)</label>
        <textarea
          id={`${idPrefix}-description`}
          rows={4}
          value={descriptionMd}
          onChange={(event) => setDescriptionMd(event.target.value)}
        />
      </div>

      <div className="field">
        <label htmlFor={`${idPrefix}-on-pr-merged`}>When a pull request is merged</label>
        <select
          id={`${idPrefix}-on-pr-merged`}
          value={onPrMerged}
          onChange={(event) => setOnPrMerged(event.target.value as OnPrMerged)}
        >
          {ON_PR_MERGED_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>

      <fieldset className="check-fieldset">
        <legend>Default repositories</legend>
        {repositoriesError !== null ? (
          <p className="inline-error" role="alert">
            {repositoriesError}
          </p>
        ) : repositories.length === 0 ? (
          <p className="state-message">No repositories yet — add one on the Repositories page.</p>
        ) : (
          <div className="repo-check-list">
            {repositories.map((repository) => (
              <label
                key={repository.id}
                className="repo-check"
                htmlFor={`${idPrefix}-repo-${repository.id}`}
              >
                <input
                  id={`${idPrefix}-repo-${repository.id}`}
                  type="checkbox"
                  checked={defaultRepositoryIds.includes(repository.id)}
                  onChange={(event) =>
                    setDefaultRepositoryIds((current) =>
                      event.target.checked
                        ? [...current, repository.id]
                        : current.filter((id) => id !== repository.id),
                    )
                  }
                />
                <span>{repository.name}</span>
              </label>
            ))}
          </div>
        )}
      </fieldset>

      <div className="form-actions">
        <button type="submit" className="primary-button" disabled={busy}>
          {busy ? 'Saving…' : isEdit ? 'Save changes' : 'Create project'}
        </button>
        {onCancel !== undefined && (
          <button
            type="button"
            className="secondary-button"
            disabled={busy}
            onClick={onCancel}
          >
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

export default function ProjectsPage() {
  const [projects, setProjects] = useState<ProjectResponse[]>([]);
  const [repositories, setRepositories] = useState<RepositoryResponse[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [repositoriesError, setRepositoriesError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [editingId, setEditingId] = useState<number | null>(null);

  const loadRepositories = useCallback(async () => {
    try {
      setRepositories(await api<RepositoryResponse[]>('/api/v1/repositories'));
      setRepositoriesError(null);
    } catch (err) {
      setRepositoriesError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    api<ProjectResponse[]>('/api/v1/projects')
      .then((rows) => {
        if (!cancelled) setProjects(rows);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    void loadRepositories();
    return () => {
      cancelled = true;
    };
  }, [retryNonce, loadRepositories]);

  const refetch = useCallback(async () => {
    try {
      setProjects(await api<ProjectResponse[]>('/api/v1/projects'));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
    await loadRepositories();
  }, [loadRepositories]);

  async function createProject(payload: CreateProjectRequest | UpdateProjectRequest) {
    await api<ProjectResponse>('/api/v1/projects', jsonInit('POST', payload));
    await refetch();
  }

  async function updateProject(id: number, payload: UpdateProjectRequest) {
    await api<ProjectResponse>(`/api/v1/projects/${String(id)}`, jsonInit('PATCH', payload));
    setEditingId(null);
    await refetch();
  }

  function defaultRepositoryNames(project: ProjectResponse): string {
    if (project.defaultRepositoryIds.length === 0) return '';
    return project.defaultRepositoryIds
      .map((id) => repositories.find((repository) => repository.id === id)?.name ?? `#${String(id)}`)
      .join(', ');
  }

  return (
    <main className="page">
      <h1>Projects</h1>

      <section className="detail-section" aria-labelledby="project-create-title">
        <h2 id="project-create-title">New project</h2>
        <ProjectForm
          project={null}
          repositories={repositories}
          repositoriesError={repositoriesError}
          onSave={createProject}
        />
      </section>

      <section aria-labelledby="project-list-title">
        <h2 id="project-list-title" className="section-heading">
          Projects
        </h2>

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

        {loading && projects.length === 0 && error === null && (
          <p className="state-message" aria-busy="true">
            Loading projects…
          </p>
        )}
        {loading && projects.length > 0 && (
          <p className="state-message" aria-busy="true">
            Updating…
          </p>
        )}

        {!loading && error === null && projects.length === 0 && (
          <p className="state-message">No projects yet — create your first one above.</p>
        )}

        <div className="entity-list">
          {projects.map((project) => {
            const isEditing = editingId === project.id;
            const repoNames = defaultRepositoryNames(project);
            return (
              <article key={project.id} className="entity-card">
                <div className="entity-top">
                  <span className="entity-title">{project.name}</span>
                  <span className="chip key-prefix-chip">{project.keyPrefix}</span>
                </div>
                <p className="entity-slug">/{project.slug}</p>

                <div className="entity-meta">
                  <span className="chip">
                    On PR merge: {onPrMergedLabel(project.onPrMerged)}
                  </span>
                  <span className="chip">
                    {project.defaultRepositoryIds.length === 0
                      ? 'No default repositories'
                      : `${String(project.defaultRepositoryIds.length)} default ${
                          project.defaultRepositoryIds.length === 1 ? 'repository' : 'repositories'
                        }${repoNames !== '' ? `: ${repoNames}` : ''}`}
                  </span>
                </div>

                {project.descriptionMd.trim() !== '' && (
                  <div className="entity-description">
                    <Markdown>{project.descriptionMd}</Markdown>
                  </div>
                )}

                {isEditing ? (
                  <div className="entity-edit-form">
                    <ProjectForm
                      key={project.id}
                      project={project}
                      repositories={repositories}
                      repositoriesError={repositoriesError}
                      onSave={(payload) =>
                        updateProject(project.id, payload as UpdateProjectRequest)
                      }
                      onCancel={() => setEditingId(null)}
                    />
                  </div>
                ) : (
                  <div className="entity-actions">
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => setEditingId(project.id)}
                    >
                      Edit
                    </button>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      </section>
    </main>
  );
}
