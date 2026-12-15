import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError } from '../api/client.js';
import Markdown from './Markdown.js';
import type {
  ApplyWorkProposalResponse,
  RejectWorkProposalResponse,
  WorkProposalContent,
  WorkProposalPreviewResponse,
  WorkProposalResponse,
} from '../../../src/shared/contracts.js';

function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function errorMessage(err: unknown): string {
  return err instanceof ApiError ? err.message : 'Something went wrong. Please try again.';
}

function linesToList(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.replace(/^[-*]\s*/, '').trim())
    .filter((line) => line !== '');
}

function csvToIds(text: string): number[] {
  return text
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
}

function csvToStrings(text: string): string[] {
  return text
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

/**
 * Owner review surface for refinement proposals (7B). A proposal is a
 * suggestion produced by a read-only refine order: it is previewed
 * against the original issue, optionally edited, then applied (which
 * creates non-runnable child drafts — approving each child stays a
 * separate explicit act) or rejected. Nothing here is reachable by an
 * agent; the server requires the session owner for every operation.
 */
export default function ProposalReview({
  issueId,
  onChanged,
}: {
  issueId: number;
  onChanged?: () => void;
}) {
  const [proposals, setProposals] = useState<WorkProposalResponse[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [preview, setPreview] = useState<WorkProposalPreviewResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<WorkProposalContent | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadList = useCallback(async (): Promise<WorkProposalResponse[]> => {
    const rows = await api<WorkProposalResponse[]>(
      `/api/v1/work/issues/${String(issueId)}/proposals`,
    );
    setProposals(rows);
    return rows;
  }, [issueId]);

  const loadPreview = useCallback(async (proposalId: number) => {
    const data = await api<WorkProposalPreviewResponse>(
      `/api/v1/work/proposals/${String(proposalId)}`,
    );
    setPreview(data);
    setDraft(data.proposal.content);
    setEditing(false);
    return data;
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const rows = await loadList();
        if (cancelled) return;
        const preferred =
          rows.find((row) => row.state === 'pending') ?? rows[rows.length - 1] ?? null;
        if (preferred) {
          setSelectedId(preferred.id);
          await loadPreview(preferred.id);
        } else {
          setPreview(null);
        }
      } catch (err) {
        if (!cancelled) setLoadError(errorMessage(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [issueId, loadList, loadPreview]);

  async function refresh(): Promise<void> {
    const rows = await loadList();
    if (selectedId !== null) await loadPreview(selectedId);
    void rows;
  }

  async function act(fn: () => Promise<void>): Promise<boolean> {
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      await fn();
      await refresh();
      onChanged?.();
      return true;
    } catch (err) {
      setActionError(errorMessage(err));
      await refresh().catch(() => undefined);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function onSaveEdit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (preview === null || draft === null) return;
    await act(async () => {
      await api<WorkProposalResponse>(
        `/api/v1/work/proposals/${String(preview.proposal.id)}/edit`,
        jsonInit('POST', {
          requestId: crypto.randomUUID(),
          expectedRevision: preview.proposal.revision,
          content: draft,
        }),
      );
      setNotice('Proposal edits saved.');
    });
  }

  async function onApply(): Promise<void> {
    if (preview === null) return;
    await act(async () => {
      const result = await api<ApplyWorkProposalResponse>(
        `/api/v1/work/proposals/${String(preview.proposal.id)}/apply`,
        jsonInit('POST', {
          requestId: crypto.randomUUID(),
          expectedScopeVersion: preview.sourceIssue.scopeVersion,
          expectedRevision: preview.proposal.revision,
        }),
      );
      setNotice(
        `Proposal applied. Created ${result.childKeys.length} draft(s): ${result.childKeys.join(', ') || 'none'}. Each child still needs its own approval before any agent can run it.`,
      );
    });
  }

  async function onReject(): Promise<void> {
    if (preview === null) return;
    await act(async () => {
      await api<RejectWorkProposalResponse>(
        `/api/v1/work/proposals/${String(preview.proposal.id)}/reject`,
        jsonInit('POST', {
          requestId: crypto.randomUUID(),
          expectedRevision: preview.proposal.revision,
        }),
      );
      setNotice('Proposal rejected. The draft is restored unchanged.');
    });
  }

  function patchChild(
    index: number,
    patch: Partial<WorkProposalContent['children'][number]>,
  ): void {
    setDraft((current) =>
      current === null
        ? current
        : {
            ...current,
            children: current.children.map((child, i) =>
              i === index ? { ...child, ...patch } : child,
            ),
          },
    );
  }

  const proposal = preview?.proposal ?? null;
  const pending = proposal?.state === 'pending';

  return (
    <section className="detail-section" aria-labelledby="proposal-review-title">
      <h2 id="proposal-review-title">Refinement proposals</h2>
      <p className="state-message">
        A read-only refinement run proposes how to sharpen this draft — objective, criteria and up
        to eight child drafts. Proposals create nothing by themselves: applying one creates
        non-runnable drafts (each child still needs its own approval), and rejecting one restores
        this draft unchanged. Neither outcome counts as completed implementation.
      </p>
      {loadError !== null && (
        <p className="inline-error" role="alert">
          {loadError}
        </p>
      )}
      {proposals.length === 0 && loadError === null && (
        <p className="state-message">
          No refinement proposals yet. Approve a <code>refine</code> order above to request one.
        </p>
      )}
      {proposals.length > 1 && (
        <div className="field">
          <label htmlFor="proposal-select">Proposal</label>
          <select
            id="proposal-select"
            value={selectedId ?? ''}
            onChange={(e) => {
              const id = Number(e.target.value);
              setSelectedId(id);
              void loadPreview(id).catch((err: unknown) =>
                setLoadError(errorMessage(err)),
              );
            }}
          >
            {proposals.map((row) => (
              <option key={row.id} value={row.id}>
                #{String(row.id)} — {row.state} (revision {String(row.revision)})
              </option>
            ))}
          </select>
        </div>
      )}

      {preview !== null && proposal !== null && (
        <div>
          <p className="state-message">
            Proposal #{String(proposal.id)} is <strong>{proposal.state}</strong> (decision
            revision {String(proposal.revision)}, submitted against scope v
            {String(proposal.sourceScopeVersion)}).
          </p>
          {notice !== null && (
            <p className="state-message" role="status">
              {notice}
            </p>
          )}
          {actionError !== null && (
            <p className="inline-error" role="alert">
              {actionError}
            </p>
          )}
          {pending && preview.applyBlockers.length > 0 && (
            <div role="alert">
              <p className="inline-error">This proposal cannot be applied yet:</p>
              <ul className="state-message">
                {preview.applyBlockers.map((blocker) => (
                  <li key={blocker}>{blocker}</li>
                ))}
              </ul>
            </div>
          )}

          <h3>Original issue</h3>
          <p>
            <span className="issue-key">{preview.sourceIssue.key}</span>{' '}
            {preview.sourceIssue.title} (scope v{String(preview.sourceIssue.scopeVersion)})
          </p>
          {preview.sourceIssue.descriptionMd.trim() !== '' && (
            <Markdown>{preview.sourceIssue.descriptionMd}</Markdown>
          )}
          {preview.sourceIssue.acceptanceCriteriaMd !== null &&
            preview.sourceIssue.acceptanceCriteriaMd.trim() !== '' && (
              <>
                <h4>Current acceptance criteria</h4>
                <Markdown>{preview.sourceIssue.acceptanceCriteriaMd}</Markdown>
              </>
            )}

          <h3>Proposed refinement</h3>
          <h4>Objective (becomes the description)</h4>
          <Markdown>{preview.diff.descriptionMd.to ?? ''}</Markdown>
          {proposal.content.nonGoals.length > 0 && (
            <>
              <h4>Non-goals</h4>
              <ul>
                {proposal.content.nonGoals.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </>
          )}
          {proposal.content.criteria.length > 0 && (
            <>
              <h4>Proposed criteria (become the acceptance criteria)</h4>
              <ul>
                {proposal.content.criteria.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </>
          )}
          {proposal.content.unresolvedDecisions.length > 0 && (
            <>
              <h4>Unresolved decisions</h4>
              <ul>
                {proposal.content.unresolvedDecisions.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </>
          )}
          {proposal.content.testPlan.trim() !== '' && (
            <>
              <h4>Test plan</h4>
              <Markdown>{proposal.content.testPlan}</Markdown>
            </>
          )}
          {proposal.content.candidateDuplicateKeys.length > 0 && (
            <p className="state-message">
              Candidate duplicates suggested by the agent:{' '}
              {proposal.content.candidateDuplicateKeys.join(', ')} (suggestions only — no links
              are created).
            </p>
          )}

          <h4>Proposed child drafts</h4>
          {preview.diff.children.length === 0 ? (
            <p className="state-message">No child drafts proposed.</p>
          ) : (
            <ul className="sub-issue-list">
              {preview.diff.children.map((child) => (
                <li key={child.localId} className="sub-issue-row">
                  <span>
                    <code>{child.localId}</code> — {child.title}
                    {child.dependsOnLocalIds.length > 0 &&
                      ` (depends on ${child.dependsOnLocalIds.join(', ')})`}
                    {child.repositoryIds.length > 0 &&
                      ` · repositories ${child.repositoryIds.map((id) => `#${String(id)}`).join(', ')}`}
                  </span>
                </li>
              ))}
            </ul>
          )}

          {!pending && proposal.childKeys.length > 0 && (
            <p className="state-message">
              Applied drafts:{' '}
              {proposal.childKeys.map((key) => (
                <span key={key}>
                  <Link to={`/issues/${encodeURIComponent(key)}`}>
                    <span className="issue-key">{key}</span>
                  </Link>{' '}
                </span>
              ))}
            </p>
          )}

          {pending && !editing && (
            <div className="work-actions">
              <button
                type="button"
                className="secondary-button"
                disabled={busy}
                onClick={() => {
                  setDraft(proposal.content);
                  setEditing(true);
                }}
              >
                Edit proposal
              </button>
              <button
                type="button"
                className="secondary-button"
                disabled={busy || preview.applyBlockers.length > 0}
                onClick={() => void onApply()}
              >
                {busy ? 'Applying…' : 'Apply proposal'}
              </button>
              <button
                type="button"
                className="secondary-button"
                disabled={busy}
                onClick={() => void onReject()}
              >
                {busy ? 'Rejecting…' : 'Reject proposal'}
              </button>
            </div>
          )}

          {pending && editing && draft !== null && (
            <form onSubmit={(event) => void onSaveEdit(event)}>
              <div className="field">
                <label htmlFor="proposal-objective">Objective</label>
                <textarea
                  id="proposal-objective"
                  value={draft.objective}
                  rows={3}
                  onChange={(e) => setDraft({ ...draft, objective: e.target.value })}
                />
              </div>
              <div className="field">
                <label htmlFor="proposal-criteria">Criteria (one per line)</label>
                <textarea
                  id="proposal-criteria"
                  value={draft.criteria.join('\n')}
                  rows={3}
                  onChange={(e) => setDraft({ ...draft, criteria: linesToList(e.target.value) })}
                />
              </div>
              <div className="field">
                <label htmlFor="proposal-non-goals">Non-goals (one per line)</label>
                <textarea
                  id="proposal-non-goals"
                  value={draft.nonGoals.join('\n')}
                  rows={2}
                  onChange={(e) => setDraft({ ...draft, nonGoals: linesToList(e.target.value) })}
                />
              </div>
              <div className="field">
                <label htmlFor="proposal-unresolved">Unresolved decisions (one per line)</label>
                <textarea
                  id="proposal-unresolved"
                  value={draft.unresolvedDecisions.join('\n')}
                  rows={2}
                  onChange={(e) =>
                    setDraft({ ...draft, unresolvedDecisions: linesToList(e.target.value) })
                  }
                />
              </div>
              <div className="field">
                <label htmlFor="proposal-test-plan">Test plan</label>
                <textarea
                  id="proposal-test-plan"
                  value={draft.testPlan}
                  rows={3}
                  onChange={(e) => setDraft({ ...draft, testPlan: e.target.value })}
                />
              </div>
              <div className="field-row">
                <div className="field">
                  <label htmlFor="proposal-duplicates">Candidate duplicate keys (comma)</label>
                  <input
                    id="proposal-duplicates"
                    value={draft.candidateDuplicateKeys.join(', ')}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        candidateDuplicateKeys: csvToStrings(e.target.value),
                      })
                    }
                  />
                </div>
                <div className="field">
                  <label htmlFor="proposal-repo-suggestions">
                    Repository suggestions (comma ids)
                  </label>
                  <input
                    id="proposal-repo-suggestions"
                    value={draft.repositorySuggestions.join(', ')}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        repositorySuggestions: csvToIds(e.target.value),
                      })
                    }
                  />
                </div>
              </div>

              {draft.children.map((child, index) => (
                <fieldset key={child.localId}>
                  <legend>
                    Child <code>{child.localId}</code>
                  </legend>
                  <div className="field">
                    <label htmlFor={`proposal-child-title-${String(index)}`}>Title</label>
                    <input
                      id={`proposal-child-title-${String(index)}`}
                      value={child.title}
                      onChange={(e) => patchChild(index, { title: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor={`proposal-child-desc-${String(index)}`}>Description</label>
                    <textarea
                      id={`proposal-child-desc-${String(index)}`}
                      value={child.descriptionMd}
                      rows={2}
                      onChange={(e) => patchChild(index, { descriptionMd: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor={`proposal-child-criteria-${String(index)}`}>
                      Criteria (one per line)
                    </label>
                    <textarea
                      id={`proposal-child-criteria-${String(index)}`}
                      value={child.criteria.join('\n')}
                      rows={2}
                      onChange={(e) => patchChild(index, { criteria: linesToList(e.target.value) })}
                    />
                  </div>
                  <div className="field-row">
                    <div className="field">
                      <label htmlFor={`proposal-child-repos-${String(index)}`}>
                        Repository ids (comma)
                      </label>
                      <input
                        id={`proposal-child-repos-${String(index)}`}
                        value={child.repositoryIds.join(', ')}
                        onChange={(e) =>
                          patchChild(index, { repositoryIds: csvToIds(e.target.value) })
                        }
                      />
                    </div>
                    <div className="field">
                      <label htmlFor={`proposal-child-deps-${String(index)}`}>
                        Depends on local ids (comma)
                      </label>
                      <input
                        id={`proposal-child-deps-${String(index)}`}
                        value={child.dependsOnLocalIds.join(', ')}
                        onChange={(e) =>
                          patchChild(index, { dependsOnLocalIds: csvToStrings(e.target.value) })
                        }
                      />
                    </div>
                  </div>
                </fieldset>
              ))}

              <div className="work-actions">
                <button type="submit" className="secondary-button" disabled={busy}>
                  {busy ? 'Saving…' : 'Save edits'}
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  disabled={busy}
                  onClick={() => {
                    setDraft(proposal.content);
                    setEditing(false);
                  }}
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </div>
      )}
    </section>
  );
}
