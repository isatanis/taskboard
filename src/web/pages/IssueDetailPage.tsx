import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import type {
  IssueDetailResponse,
  IssueQuestionResponse,
  IssueStatus,
  PullRequestResponse,
  RepositoryResponse,
  UpdateIssueRequest,
} from '../../shared/contracts.js';
import { api, ApiError } from '../api/client.js';
import IssueForm from '../components/IssueForm.js';
import Markdown from '../components/Markdown.js';
import PrChips from '../components/PrChips.js';
import RepoChips from '../components/RepoChips.js';
import PriorityPill from '../components/PriorityPill.js';
import StatusPill, { ISSUE_STATUSES, statusLabel } from '../components/StatusPill.js';
import Timeline from '../components/Timeline.js';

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

export default function IssueDetailPage() {
  const { key: keyParam } = useParams();
  const [issue, setIssue] = useState<IssueDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [repositories, setRepositories] = useState<RepositoryResponse[]>([]);
  const [repositoriesError, setRepositoriesError] = useState<string | null>(null);

  const [statusBusy, setStatusBusy] = useState<IssueStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);

  const [selectedRepositoryIds, setSelectedRepositoryIds] = useState<number[]>([]);
  const [repoSelectionDirty, setRepoSelectionDirty] = useState(false);
  const [repoBusy, setRepoBusy] = useState(false);
  const [repoError, setRepoError] = useState<string | null>(null);

  const [prUrl, setPrUrl] = useState('');
  const [prRepositoryId, setPrRepositoryId] = useState('');
  const [prBusy, setPrBusy] = useState(false);
  const [prError, setPrError] = useState<string | null>(null);

  const [commentBody, setCommentBody] = useState('');
  const [commentBusy, setCommentBusy] = useState(false);
  const [commentError, setCommentError] = useState<string | null>(null);

  const [questions, setQuestions] = useState<IssueQuestionResponse[]>([]);
  const [questionsError, setQuestionsError] = useState<string | null>(null);
  const [answerBody, setAnswerBody] = useState('');
  const [answerBusy, setAnswerBusy] = useState(false);
  const [answerError, setAnswerError] = useState<string | null>(null);

  const loadQuestions = useCallback(async (issueId: number) => {
    const rows = await api<IssueQuestionResponse[]>(`/api/v1/issues/${String(issueId)}/questions`);
    setQuestions(rows);
  }, []);

  const refetch = useCallback(async () => {
    if (keyParam === undefined) return;
    const fresh = await api<IssueDetailResponse>(
      `/api/v1/issues/key/${encodeURIComponent(keyParam)}`,
    );
    setIssue(fresh);
  }, [keyParam]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    refetch()
      .catch((err: unknown) => {
        if (!cancelled) setLoadError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [refetch]);

  useEffect(() => {
    let cancelled = false;
    api<RepositoryResponse[]>('/api/v1/repositories')
      .then((rows) => {
        if (!cancelled) setRepositories(rows);
      })
      .catch((err: unknown) => {
        if (!cancelled) setRepositoriesError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const issueId = issue?.id;
  useEffect(() => {
    if (issueId === undefined) return;
    let cancelled = false;
    loadQuestions(issueId).catch((err: unknown) => {
      if (!cancelled) setQuestionsError(errorMessage(err));
    });
    return () => {
      cancelled = true;
    };
  }, [issueId, loadQuestions]);

  const linkedIdsKey = issue?.repositories.map((repository) => repository.id).join(',') ?? '';
  useEffect(() => {
    if (repoSelectionDirty) return;
    setSelectedRepositoryIds(
      linkedIdsKey === '' ? [] : linkedIdsKey.split(',').map((id) => Number(id)),
    );
  }, [linkedIdsKey, repoSelectionDirty]);

  async function changeStatus(status: IssueStatus) {
    if (issue === null || statusBusy !== null) return;
    setStatusBusy(status);
    setStatusError(null);
    try {
      await api<IssueDetailResponse>(`/api/v1/issues/${String(issue.id)}`, jsonInit('PATCH', { status }));
      await refetch();
    } catch (err) {
      setStatusError(errorMessage(err));
    } finally {
      setStatusBusy(null);
    }
  }

  async function saveIssue(patch: UpdateIssueRequest) {
    if (issue === null) return;
    await api<IssueDetailResponse>(
      `/api/v1/issues/${String(issue.id)}`,
      jsonInit('PATCH', patch),
    );
    await refetch();
  }

  async function onSaveRepositories(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (issue === null) return;
    setRepoBusy(true);
    setRepoError(null);
    try {
      await api<IssueDetailResponse>(
        `/api/v1/issues/${String(issue.id)}/repositories`,
        jsonInit('PUT', { repositoryIds: selectedRepositoryIds }),
      );
      setRepoSelectionDirty(false);
      await refetch();
    } catch (err) {
      setRepoError(errorMessage(err));
    } finally {
      setRepoBusy(false);
    }
  }

  async function onLinkPullRequest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (issue === null) return;
    setPrBusy(true);
    setPrError(null);
    try {
      await api<PullRequestResponse>(
        `/api/v1/issues/${String(issue.id)}/pull-requests`,
        jsonInit('POST', {
          url: prUrl.trim(),
          ...(prRepositoryId !== '' ? { repositoryId: Number(prRepositoryId) } : {}),
        }),
      );
      setPrUrl('');
      setPrRepositoryId('');
      await refetch();
    } catch (err) {
      setPrError(errorMessage(err));
    } finally {
      setPrBusy(false);
    }
  }

  async function onPostComment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (issue === null) return;
    setCommentBusy(true);
    setCommentError(null);
    try {
      await api(`/api/v1/issues/${String(issue.id)}/comments`, {
        ...jsonInit('POST', { authorKind: 'user', bodyMd: commentBody.trim() }),
      });
      setCommentBody('');
      await refetch();
    } catch (err) {
      setCommentError(errorMessage(err));
    } finally {
      setCommentBusy(false);
    }
  }

  async function onAnswerQuestion(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (issue === null) return;
    const pending = questions.find((q) => q.status === 'open');
    if (!pending) return;
    setAnswerBusy(true);
    setAnswerError(null);
    try {
      await api(
        `/api/v1/issues/${String(issue.id)}/questions/${String(pending.id)}/answer`,
        jsonInit('POST', { answerMd: answerBody.trim() }),
      );
      setAnswerBody('');
      await refetch();
      await loadQuestions(issue.id);
    } catch (err) {
      setAnswerError(errorMessage(err));
    } finally {
      setAnswerBusy(false);
    }
  }

  if (loading) {
    return (
      <main className="page">
        <p className="state-message" aria-busy="true">
          Loading issue…
        </p>
      </main>
    );
  }

  if (loadError !== null || issue === null) {
    return (
      <main className="page">
        <Link className="back-link" to="/issues">
          ← All issues
        </Link>
        <p className="inline-error" role="alert">
          {loadError ?? `Issue ${keyParam ?? ''} not found.`}
        </p>
      </main>
    );
  }

  const pendingQuestion = questions.find((q) => q.status === 'open') ?? null;
  // Same fallback as the server reclaim predicate: legacy rows have no heartbeat.
  const claimSeenAt = issue.heartbeatAt ?? issue.updatedAt;
  const isStaleClaim =
    issue.status === 'in_progress' && Date.now() - new Date(claimSeenAt).getTime() > 15 * 60 * 1000;
  const answeredQuestions = questions.filter((q) => q.status === 'answered');
  const hasDescription = issue.descriptionMd.trim() !== '';
  const hasAcceptance =
    issue.acceptanceCriteriaMd !== null && issue.acceptanceCriteriaMd.trim() !== '';

  return (
    <main className="page">
      <Link className="back-link" to="/issues">
        ← All issues
      </Link>

      <header className="issue-detail-header">
        <div className="issue-card-top">
          <span className="issue-key">{issue.key}</span>
          {issue.assigneeKind === 'agent' && <span className="agent-badge">Agent</span>}
          {isStaleClaim && <span className="agent-badge">Stale claim</span>}
        </div>
        <h1>{issue.title}</h1>
        <div className="issue-card-meta">
          <StatusPill status={issue.status} />
          <PriorityPill priority={issue.priority} />
        </div>
        {issue.labels.length > 0 && (
          <ul className="chip-row" aria-label="Labels">
            {issue.labels.map((label) => (
              <li key={label} className="chip repo-chip">
                {label}
              </li>
            ))}
          </ul>
        )}
      </header>

      <section className="detail-section" aria-labelledby="issue-status-title">
        <h2 id="issue-status-title">Status</h2>
        {statusError !== null && (
          <p className="inline-error" role="alert">
            {statusError}
          </p>
        )}
        <div className="status-changer">
          {ISSUE_STATUSES.map((status) => {
            const isCurrent = status === issue.status;
            return (
              <button
                key={status}
                type="button"
                className={`status-option status-option--${status}${isCurrent ? ' current' : ''}`}
                aria-current={isCurrent ? 'true' : undefined}
                disabled={isCurrent || statusBusy !== null}
                onClick={() => void changeStatus(status)}
              >
                <span aria-hidden="true" className="status-option-dot" />
                <span>{statusBusy === status ? 'Saving…' : statusLabel(status)}</span>
                {isCurrent && <span className="status-current-tag">Current</span>}
              </button>
            );
          })}
        </div>
      </section>

      {(questions.length > 0 || questionsError !== null) && (
        <section className="detail-section" aria-labelledby="issue-question-title">
          <h2 id="issue-question-title">Agent question</h2>
          {questionsError !== null && (
            <p className="inline-error" role="alert">
              {questionsError}
            </p>
          )}
          {pendingQuestion !== null && (
            <div className="question-card">
              <Markdown>{pendingQuestion.questionMd}</Markdown>
              {pendingQuestion.options.length > 0 && (
                <div className="question-options" aria-label="Suggested answers">
                  {pendingQuestion.options.map((option) => (
                    <button
                      key={option}
                      type="button"
                      className="question-option-button"
                      onClick={() => setAnswerBody(option)}
                    >
                      {option}
                    </button>
                  ))}
                </div>
              )}
              {pendingQuestion.recommendedDefaultMd !== null && (
                <p className="question-recommended">
                  Agent's recommended default: {pendingQuestion.recommendedDefaultMd}
                </p>
              )}
              {answerError !== null && (
                <p className="inline-error" role="alert">
                  {answerError}
                </p>
              )}
              <form className="auth-form" onSubmit={onAnswerQuestion}>
                <div className="field">
                  <label htmlFor="issue-answer-body">Your answer</label>
                  <textarea
                    id="issue-answer-body"
                    rows={3}
                    placeholder="Answer the agent's question…"
                    value={answerBody}
                    onChange={(event) => setAnswerBody(event.target.value)}
                    required
                  />
                </div>
                <button type="submit" className="primary-button" disabled={answerBusy}>
                  {answerBusy ? 'Answering…' : 'Answer question'}
                </button>
              </form>
            </div>
          )}
          {answeredQuestions.map((question) => (
            <div key={question.id} className="question-card question-answered">
              <Markdown>{question.questionMd}</Markdown>
              <p className="question-recommended">Answer:</p>
              <Markdown>{question.answerMd ?? ''}</Markdown>
            </div>
          ))}
        </section>
      )}

      {(hasDescription || hasAcceptance) && (
        <>
          {hasDescription && (
            <section className="detail-section" aria-labelledby="issue-description-title">
              <h2 id="issue-description-title">Description</h2>
              <Markdown>{issue.descriptionMd}</Markdown>
            </section>
          )}
          {hasAcceptance && (
            <section className="detail-section" aria-labelledby="issue-acceptance-title">
              <h2 id="issue-acceptance-title">Acceptance criteria</h2>
              <Markdown>{issue.acceptanceCriteriaMd ?? ''}</Markdown>
            </section>
          )}
        </>
      )}

      <section className="detail-section" aria-labelledby="issue-pr-title">
        <h2 id="issue-pr-title">Pull requests</h2>
        {issue.pullRequests.length > 0 ? (
          <PrChips pullRequests={issue.pullRequests} />
        ) : (
          <p className="state-message">No pull requests linked yet.</p>
        )}
        {prError !== null && (
          <p className="inline-error" role="alert">
            {prError}
          </p>
        )}
        <form className="auth-form pr-link-form" onSubmit={onLinkPullRequest}>
          <div className="field">
            <label htmlFor="issue-pr-url">Pull request URL</label>
            <input
              id="issue-pr-url"
              type="url"
              inputMode="url"
              placeholder="https://github.com/owner/repo/pull/1"
              value={prUrl}
              onChange={(event) => setPrUrl(event.target.value)}
              required
            />
          </div>
          <div className="field">
            <label htmlFor="issue-pr-repository">Repository (optional)</label>
            <select
              id="issue-pr-repository"
              value={prRepositoryId}
              onChange={(event) => setPrRepositoryId(event.target.value)}
            >
              <option value="">Auto-detect from URL</option>
              {repositories.map((repository) => (
                <option key={repository.id} value={repository.id}>
                  {repository.name}
                </option>
              ))}
            </select>
          </div>
          <button type="submit" className="primary-button" disabled={prBusy}>
            {prBusy ? 'Linking…' : 'Link pull request'}
          </button>
        </form>
      </section>

      <section className="detail-section" aria-labelledby="issue-repos-title">
        <h2 id="issue-repos-title">Repositories</h2>
        <RepoChips repositories={issue.repositories} />
        {repoError !== null && (
          <p className="inline-error" role="alert">
            {repoError}
          </p>
        )}
        {repositoriesError !== null ? (
          <p className="inline-error" role="alert">
            {repositoriesError}
          </p>
        ) : repositories.length === 0 ? (
          <p className="state-message">No repositories registered yet.</p>
        ) : (
          <form className="auth-form" onSubmit={onSaveRepositories}>
            <div className="repo-check-list">
              {repositories.map((repository) => (
                <label key={repository.id} className="repo-check" htmlFor={`repo-${String(repository.id)}`}>
                  <input
                    id={`repo-${String(repository.id)}`}
                    type="checkbox"
                    checked={selectedRepositoryIds.includes(repository.id)}
                    onChange={(event) => {
                      setRepoSelectionDirty(true);
                      setSelectedRepositoryIds((current) =>
                        event.target.checked
                          ? [...current, repository.id]
                          : current.filter((id) => id !== repository.id),
                      );
                    }}
                  />
                  <span>{repository.name}</span>
                </label>
              ))}
            </div>
            <button type="submit" className="primary-button" disabled={repoBusy}>
              {repoBusy ? 'Saving…' : 'Save repositories'}
            </button>
          </form>
        )}
      </section>

      <section className="detail-section" aria-labelledby="issue-edit-title">
        <h2 id="issue-edit-title">Details</h2>
        <IssueForm issue={issue} onSave={saveIssue} />
      </section>

      <section className="detail-section" aria-labelledby="issue-timeline-title">
        <h2 id="issue-timeline-title">Timeline</h2>
        <Timeline items={issue.timeline} />

        {commentError !== null && (
          <p className="inline-error" role="alert">
            {commentError}
          </p>
        )}
        <form className="auth-form comment-composer" onSubmit={onPostComment}>
          <div className="field">
            <label htmlFor="issue-comment-body">Add a comment</label>
            <textarea
              id="issue-comment-body"
              rows={4}
              placeholder="Write a comment (Markdown supported)…"
              value={commentBody}
              onChange={(event) => setCommentBody(event.target.value)}
              required
            />
          </div>
          <button type="submit" className="primary-button" disabled={commentBusy}>
            {commentBusy ? 'Posting…' : 'Post comment'}
          </button>
        </form>
      </section>
    </main>
  );
}
