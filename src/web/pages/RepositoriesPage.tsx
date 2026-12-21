import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import type {
  CreateRepositoryRequest,
  GitHubInstallationRepositoryResponse,
  GitHubStatusResponse,
  ImportRepositoriesResponse,
  RepositoryResponse,
  UpdateRepositoryRequest,
} from '../../shared/contracts.js';
import { api, ApiError } from '../api/client.js';
import Markdown from '../components/Markdown.js';
import MarkdownEditor from '../components/MarkdownEditor.js';
import Slip from '../components/Slip.js';
import { githubInstallationLabel } from '../lib/githubInstallationLabel.js';
import { replaceById, repositoryPath } from '../lib/recordPages.js';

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

const FOLDER_HINT_TEXT =
  'Where agents should look for this repository on their machine (e.g. ~/Projects/web-app). Agents use this local-folder mapping to work in the right checkout.';

interface RepositoryFormProps {
  repository: RepositoryResponse | null;
  onSave: (payload: CreateRepositoryRequest | UpdateRepositoryRequest) => Promise<void>;
  onCancel: () => void;
  onBusyChange: (busy: boolean) => void;
}

function RepositoryForm({ repository, onSave, onCancel, onBusyChange }: RepositoryFormProps) {
  const isEdit = repository !== null;
  const submitting = useRef(false);
  const [name, setName] = useState(repository?.name ?? '');
  const [slug, setSlug] = useState(repository?.slug ?? '');
  const [gitUrl, setGitUrl] = useState(repository?.gitUrl ?? '');
  const [folderHint, setFolderHint] = useState(repository?.folderHint ?? '');
  const [defaultBranch, setDefaultBranch] = useState(repository?.defaultBranch ?? 'main');
  const [descriptionMd, setDescriptionMd] = useState(repository?.descriptionMd ?? '');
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
    if (defaultBranch.trim() === '') {
      setError('Default branch is required');
      return;
    }
    submitting.current = true;
    setBusy(true);
    onBusyChange(true);
    setError(null);
    try {
      const payload: CreateRepositoryRequest = {
        name: name.trim(),
        slug: slug.trim(),
        gitUrl: gitUrl.trim() === '' ? null : gitUrl.trim(),
        folderHint: folderHint.trim() === '' ? null : folderHint.trim(),
        defaultBranch: defaultBranch.trim(),
        descriptionMd,
      };
      await onSave(payload);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      submitting.current = false;
      setBusy(false);
      onBusyChange(false);
    }
  }

  const idPrefix = isEdit ? `repository-edit-${repository.id}` : 'repository-create';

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
            autoFocus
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
        <label htmlFor={`${idPrefix}-git-url`}>Git URL (optional)</label>
        <input
          id={`${idPrefix}-git-url`}
          type="url"
          inputMode="url"
          placeholder="https://github.com/owner/repo.git"
          value={gitUrl}
          onChange={(event) => setGitUrl(event.target.value)}
        />
      </div>

      <div className="field">
        <label htmlFor={`${idPrefix}-folder-hint`}>Folder hint</label>
        <input
          id={`${idPrefix}-folder-hint`}
          type="text"
          placeholder="~/Projects/my-repo"
          value={folderHint}
          onChange={(event) => setFolderHint(event.target.value)}
          aria-describedby={`${idPrefix}-folder-hint-hint`}
        />
        <span className="field-hint" id={`${idPrefix}-folder-hint-hint`}>
          {FOLDER_HINT_TEXT}
        </span>
      </div>

      <div className="field">
        <label htmlFor={`${idPrefix}-default-branch`}>Default branch</label>
        <input
          id={`${idPrefix}-default-branch`}
          type="text"
          placeholder="main"
          value={defaultBranch}
          onChange={(event) => setDefaultBranch(event.target.value)}
          required
        />
      </div>

      <div className="field">
        <label htmlFor={`${idPrefix}-description`}>Description (Markdown)</label>
        <MarkdownEditor
          id={`${idPrefix}-description`}
          rows={4}
          value={descriptionMd}
          onChange={setDescriptionMd}
        />
      </div>

      <div className="form-actions">
        <button type="submit" className="primary-button" disabled={busy}>
          {busy ? 'Saving…' : isEdit ? 'Save changes' : 'Add repository'}
        </button>
        <button type="button" className="secondary-button" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function githubFullNameUrl(fullName: string): string | null {
  return /^[\w.-]+\/[\w.-]+$/.test(fullName) ? `https://github.com/${fullName}` : null;
}

function gitUrlHref(url: string): string | null {
  return /^https?:\/\//i.test(url) ? url : null;
}

function GithubPicker({
  onImported,
  onBusyChange,
}: {
  onImported: () => Promise<void>;
  onBusyChange: (busy: boolean) => void;
}) {
  const [status, setStatus] = useState<GitHubStatusResponse | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusRetry, setStatusRetry] = useState(0);

  const [installationId, setInstallationId] = useState<number | ''>('');
  const [pickerRepos, setPickerRepos] = useState<GitHubInstallationRepositoryResponse[]>([]);
  const [hasListed, setHasListed] = useState(false);
  const [selectedRepoIds, setSelectedRepoIds] = useState<number[]>([]);
  const [listing, setListing] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [summary, setSummary] = useState<ImportRepositoriesResponse | null>(null);
  const listingRef = useRef(false);
  const importingRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    setStatusLoading(true);
    setStatusError(null);
    api<GitHubStatusResponse>('/api/v1/github/status')
      .then((fresh) => {
        if (cancelled) return;
        setStatus(fresh);
        setInstallationId((current) =>
          current !== '' && fresh.installations.some((inst) => inst.id === current)
            ? current
            : (fresh.installations[0]?.id ?? ''),
        );
      })
      .catch((err: unknown) => {
        if (!cancelled) setStatusError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setStatusLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [statusRetry]);

  useEffect(() => {
    onBusyChange(listing || importing);
  }, [listing, importing, onBusyChange]);

  async function onListRepositories() {
    if (installationId === '' || listingRef.current) return;
    listingRef.current = true;
    setListing(true);
    setListError(null);
    setSummary(null);
    setImportError(null);
    try {
      const rows = await api<GitHubInstallationRepositoryResponse[]>(
        `/api/v1/github/installations/${String(installationId)}/repositories`,
      );
      setPickerRepos(rows);
      setHasListed(true);
      setSelectedRepoIds((current) =>
        current.filter((id) => rows.some((repo) => repo.githubRepoId === id)),
      );
    } catch (err) {
      setListError(errorMessage(err));
      setPickerRepos([]);
      setHasListed(false);
      setSelectedRepoIds([]);
    } finally {
      listingRef.current = false;
      setListing(false);
    }
  }

  async function onImport() {
    if (installationId === '' || selectedRepoIds.length === 0 || importingRef.current) return;
    importingRef.current = true;
    setImporting(true);
    setImportError(null);
    setSummary(null);
    try {
      const result = await api<ImportRepositoriesResponse>(
        '/api/v1/github/import-repositories',
        jsonInit('POST', { installationId, githubRepoIds: selectedRepoIds }),
      );
      setSummary(result);
      setSelectedRepoIds([]);
      await onImported();
    } catch (err) {
      setImportError(errorMessage(err));
    } finally {
      importingRef.current = false;
      setImporting(false);
    }
  }

  if (statusLoading) {
    return (
      <p className="state-message" aria-busy="true">
        Checking GitHub connection…
      </p>
    );
  }

  if (statusError !== null) {
    return (
      <div className="inline-error" role="alert">
        <p>{statusError}</p>
        <button
          type="button"
          className="secondary-button"
          onClick={() => setStatusRetry((n) => n + 1)}
        >
          Retry
        </button>
      </div>
    );
  }

  if (status === null || !status.configured) {
    return (
      <div className="hint-card" role="note">
        <p className="hint-card-title">GitHub App isn&apos;t configured yet</p>
        <p>
          To import repositories from GitHub, set <code>GITHUB_APP_ID</code>,{' '}
          <code>GITHUB_APP_PRIVATE_KEY</code> and <code>GITHUB_WEBHOOK_SECRET</code> in the Coolify
          environment for this app, then reload this page. You can still add a repository manually.
        </p>
      </div>
    );
  }

  const fullNameFor = (githubRepoId: number): string | null =>
    pickerRepos.find((repo) => repo.githubRepoId === githubRepoId)?.fullName ?? null;

  return (
    <div className="github-picker">
      {status.installations.length === 0 ? (
        <p className="state-message">
          No GitHub App installations found. Install the GitHub App on an account, then reload this
          page.
        </p>
      ) : (
        <>
          <div className="field-row picker-controls">
            <div className="field">
              <label htmlFor="github-installation">GitHub installation</label>
              <select
                id="github-installation"
                value={installationId}
                disabled={listing || importing}
                onChange={(event) => {
                  setInstallationId(Number(event.target.value));
                  setPickerRepos([]);
                  setHasListed(false);
                  setSelectedRepoIds([]);
                  setListError(null);
                  setImportError(null);
                  setSummary(null);
                }}
              >
                {status.installations.map((installation) => (
                  <option key={installation.id} value={installation.id}>
                    {githubInstallationLabel(installation)}
                  </option>
                ))}
              </select>
            </div>
            <div className="picker-list-action">
              <button
                type="button"
                className="secondary-button"
                disabled={listing || importing || installationId === ''}
                onClick={() => void onListRepositories()}
              >
                {listing ? 'Listing…' : 'List repositories'}
              </button>
            </div>
          </div>

          {listError !== null && (
            <p className="inline-error" role="alert">
              {listError}
            </p>
          )}

          {pickerRepos.length > 0 && (
            <>
              <div className="repo-check-list" role="group" aria-label="GitHub repositories">
                {pickerRepos.map((repo) => (
                  <label
                    key={repo.githubRepoId}
                    className="repo-check picker-repo-check"
                    htmlFor={`github-repo-${String(repo.githubRepoId)}`}
                  >
                    <input
                      id={`github-repo-${String(repo.githubRepoId)}`}
                      type="checkbox"
                      checked={selectedRepoIds.includes(repo.githubRepoId)}
                      disabled={importing}
                      onChange={(event) =>
                        setSelectedRepoIds((current) =>
                          event.target.checked
                            ? [...current, repo.githubRepoId]
                            : current.filter((id) => id !== repo.githubRepoId),
                        )
                      }
                    />
                    <span className="picker-repo-text">
                      <span className="picker-repo-name">{repo.fullName}</span>
                      <span className="picker-repo-meta">
                        Default branch: {repo.defaultBranch}
                        {repo.description !== null && repo.description.trim() !== ''
                          ? ` · ${repo.description}`
                          : ''}
                      </span>
                    </span>
                  </label>
                ))}
              </div>

              <div className="form-actions">
                <button
                  type="button"
                  className="primary-button"
                  disabled={importing || selectedRepoIds.length === 0}
                  onClick={() => void onImport()}
                >
                  {importing
                    ? 'Importing…'
                    : `Import ${String(selectedRepoIds.length)} ${
                        selectedRepoIds.length === 1 ? 'repository' : 'repositories'
                      }`}
                </button>
              </div>
            </>
          )}

          {pickerRepos.length === 0 && listError === null && !listing && !hasListed && (
            <p className="state-message">
              Choose an account (organization or user) and list its repositories.
            </p>
          )}
          {pickerRepos.length === 0 && listError === null && !listing && hasListed && (
            <p className="state-message">No repositories found for this account.</p>
          )}

          {importError !== null && (
            <p className="inline-error" role="alert">
              {importError}
            </p>
          )}

          {summary !== null && (
            <div className="import-summary" role="status">
              <p>
                Import finished: {String(summary.created)} created, {String(summary.updated)}{' '}
                updated, {String(summary.failed.length)} failed.
              </p>
              {summary.failed.length > 0 && (
                <ul className="import-failed-list">
                  {summary.failed.map((failure) => (
                    <li key={failure.githubRepoId}>
                      {fullNameFor(failure.githubRepoId) ?? `Repository ${String(failure.githubRepoId)}`}
                      : {failure.error}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export default function RepositoriesPage() {
  const [repositories, setRepositories] = useState<RepositoryResponse[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [slip, setSlip] = useState<'create' | 'import' | null>(null);
  const [createBusy, setCreateBusy] = useState(false);
  const [importBusy, setImportBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    api<RepositoryResponse[]>('/api/v1/repositories')
      .then((rows) => {
        if (!cancelled) setRepositories(rows);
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
  }, [retryNonce]);

  const refetch = useCallback(async () => {
    try {
      setRepositories(await api<RepositoryResponse[]>('/api/v1/repositories'));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  async function createRepository(payload: CreateRepositoryRequest | UpdateRepositoryRequest) {
    await api<RepositoryResponse>('/api/v1/repositories', jsonInit('POST', payload));
    await refetch();
    setSlip(null);
  }

  function closeSlip() {
    if (!createBusy && !importBusy) setSlip(null);
  }

  return (
    <main className="page">
      <h1>Repositories</h1>
      <div className="list-actions">
        <button type="button" className="secondary-button" onClick={() => setSlip('create')}>
          Add repository
        </button>
        <button type="button" className="secondary-button" onClick={() => setSlip('import')}>
          Add from GitHub
        </button>
      </div>

      <section className="record-list" aria-labelledby="repository-list-title">
        <h2 id="repository-list-title" className="sr-only">
          Repositories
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

        {loading && repositories.length === 0 && error === null && (
          <p className="state-message" aria-busy="true">
            Loading repositories…
          </p>
        )}
        {loading && repositories.length > 0 && (
          <p className="state-message" aria-busy="true">
            Updating…
          </p>
        )}

        {!loading && error === null && repositories.length === 0 && (
          <p className="state-message">No repositories yet — add one manually or import from GitHub.</p>
        )}

        <div className="entity-list">
          {repositories.map((repository) => (
            <article key={repository.id} className="entity-card">
              <div className="entity-top">
                <Link className="entity-title" to={repositoryPath(repository.slug)}>
                  {repository.name}
                </Link>
                <GithubChip fullName={repository.githubFullName} />
              </div>
              <p className="entity-slug">/{repository.slug}</p>
              <div className="entity-meta">
                <span className="chip mono-chip">Branch: {repository.defaultBranch}</span>
              </div>
            </article>
          ))}
        </div>
      </section>

      {slip === 'create' && (
        <Slip title="Add a repository manually" busy={createBusy} onClose={closeSlip}>
          <RepositoryForm
            repository={null}
            onSave={createRepository}
            onCancel={closeSlip}
            onBusyChange={setCreateBusy}
          />
        </Slip>
      )}

      {slip === 'import' && (
        <Slip title="Add from GitHub" busy={importBusy} onClose={closeSlip}>
          <GithubPicker onImported={refetch} onBusyChange={setImportBusy} />
          <div className="quick-create-actions">
            <button
              type="button"
              className="secondary-button"
              disabled={importBusy}
              onClick={closeSlip}
            >
              Close
            </button>
          </div>
        </Slip>
      )}
    </main>
  );
}

function GithubChip({ fullName }: { fullName: string | null }) {
  if (fullName === null) return null;
  const url = githubFullNameUrl(fullName);
  return url !== null ? (
    <a className="chip github-link-chip" href={url} target="_blank" rel="noopener noreferrer">
      {fullName}
    </a>
  ) : (
    <span className="chip">{fullName}</span>
  );
}

export function RepositoryDetailPage() {
  const { slug = '' } = useParams();
  // Keyed so another record, or a renamed slug, never inherits this one's state.
  return <RepositoryRecord key={slug} slug={slug} />;
}

function RepositoryRecord({ slug }: { slug: string }) {
  const navigate = useNavigate();
  const [repositories, setRepositories] = useState<RepositoryResponse[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [editBusy, setEditBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setRepositories(await api<RepositoryResponse[]>('/api/v1/repositories'));
      setError(null);
      return true;
    } catch (err) {
      setError(errorMessage(err));
      return false;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const repository = repositories.find((row) => row.slug === slug) ?? null;

  if (repository === null) {
    return (
      <main className="page">
        <Link className="back-link" to="/repositories">
          ← All repositories
        </Link>
        {loading ? (
          <p className="state-message" aria-busy="true">
            Loading repository…
          </p>
        ) : error !== null ? (
          <div className="inline-error" role="alert">
            <p>{error}</p>
            <button type="button" className="secondary-button" onClick={() => void load()}>
              Retry
            </button>
          </div>
        ) : (
          <p className="state-message" role="alert">
            Repository “{slug}” was not found.
          </p>
        )}
      </main>
    );
  }

  async function updateRepository(id: number, payload: UpdateRepositoryRequest) {
    const saved = await api<RepositoryResponse>(
      `/api/v1/repositories/${String(id)}`,
      jsonInit('PATCH', payload),
    );
    if (saved.slug !== slug) {
      navigate(repositoryPath(saved.slug), { replace: true });
      return;
    }
    // The write landed: show it even if the reload below fails.
    setRepositories((rows) => replaceById(rows, saved));
    if (!(await load())) {
      setError((message) => `${message ?? ''} The change was saved; retry to reload.`);
    }
    setEditing(false);
  }

  function closeEdit() {
    if (!editBusy) setEditing(false);
  }

  const gitHref = repository.gitUrl !== null ? gitUrlHref(repository.gitUrl) : null;

  return (
    <main className="page">
      <Link className="back-link" to="/repositories">
        ← All repositories
      </Link>
      <header className="issue-detail-header">
        <h1>{repository.name}</h1>
        <div className="entity-meta">
          <span className="chip">/{repository.slug}</span>
          <GithubChip fullName={repository.githubFullName} />
          <span className="chip mono-chip">Branch: {repository.defaultBranch}</span>
          {repository.gitUrl !== null &&
            (gitHref !== null ? (
              <a
                className="chip repo-chip github-git-link"
                href={gitHref}
                target="_blank"
                rel="noopener noreferrer"
              >
                {repository.gitUrl}
              </a>
            ) : (
              <span className="chip repo-chip">{repository.gitUrl}</span>
            ))}
        </div>
        <div className="record-actions">
          <button type="button" className="secondary-button" onClick={() => setEditing(true)}>
            Edit
          </button>
        </div>
      </header>

      {error !== null && (
        <div className="inline-error" role="alert">
          <p>{error}</p>
          <button type="button" className="secondary-button" onClick={() => void load()}>
            Retry
          </button>
        </div>
      )}

      {repository.folderHint !== null && repository.folderHint.trim() !== '' ? (
        <p className="folder-hint-line">
          <span className="folder-hint-label">Local folder:</span>{' '}
          <code>{repository.folderHint}</code>
        </p>
      ) : (
        <p className="state-message folder-hint-missing">
          No folder hint — agents won&apos;t know the local checkout for this repository.
        </p>
      )}

      {repository.descriptionMd.trim() !== '' && (
        <div className="entity-description">
          <Markdown>{repository.descriptionMd}</Markdown>
        </div>
      )}

      {editing && (
        <Slip title="Edit repository" busy={editBusy} onClose={closeEdit}>
          <RepositoryForm
            repository={repository}
            onSave={(payload) => updateRepository(repository.id, payload as UpdateRepositoryRequest)}
            onCancel={closeEdit}
            onBusyChange={setEditBusy}
          />
        </Slip>
      )}
    </main>
  );
}
