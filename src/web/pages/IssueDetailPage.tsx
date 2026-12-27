import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import type {
  IssueDecisionResponse,
  AssigneeKind,
  IssueDetailResponse,
  IssueLinkRelation,
  IssueLinkResponse,
  IssueQuestionResponse,
  IssueAttachmentResponse,
  IssueListItemResponse,
  IssueStatus,
  Priority,
  ProjectResponse,
  PullRequestResponse,
  RepositoryResponse,
  UpdateIssueRequest,
  WorkIssueViewResponse,
} from '../../shared/contracts.js';
import { api, errorMessage, jsonInit } from '../api/client.js';
import { dispatchInboxChanged } from '../lib/inboxEvents.js';
import { orderToCancelFor } from '../lib/workLabels.js';
import IssueAttachments from '../components/IssueAttachments.js';
import IssueForm from '../components/IssueForm.js';
import Markdown, { AttachmentIndexProvider } from '../components/Markdown.js';
import MarkdownEditor from '../components/MarkdownEditor.js';
import { ISSUE_ATTACHMENTS_CHANGED_EVENT } from '../lib/attachments.js';
import PrChips from '../components/PrChips.js';
import RepoChips from '../components/RepoChips.js';
import ActionMenu from '../components/ActionMenu.js';
import { PRIORITIES, priorityLabel } from '../components/PriorityPill.js';
import Slip from '../components/Slip.js';
import StatusPill, { ISSUE_STATUSES, statusLabel } from '../components/StatusPill.js';
import Timeline from '../components/Timeline.js';
import WorkControls from '../components/WorkControls.js';
import IssueSteps from '../components/IssueSteps.js';
import ProposalReview from '../components/ProposalReview.js';

export default function IssueDetailPage() {
  const { key: keyParam } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const [issue, setIssue] = useState<IssueDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [repositories, setRepositories] = useState<RepositoryResponse[]>([]);
  const [repositoriesError, setRepositoriesError] = useState<string | null>(null);
  const [projectDefaultRepositoryIds, setProjectDefaultRepositoryIds] = useState<number[]>([]);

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
  const [commentUploading, setCommentUploading] = useState(false);
  const commentPosting = useRef(false);
  const [commentError, setCommentError] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<IssueAttachmentResponse[] | null>(null);
  const [attachmentsError, setAttachmentsError] = useState<string | null>(null);

  const [questions, setQuestions] = useState<IssueQuestionResponse[]>([]);
  const [questionsError, setQuestionsError] = useState<string | null>(null);
  const [answerBody, setAnswerBody] = useState('');
  const [answerBusy, setAnswerBusy] = useState(false);
  const answerPosting = useRef(false);
  const [answerError, setAnswerError] = useState<string | null>(null);

  const loadQuestions = useCallback(async (issueId: number) => {
    const rows = await api<IssueQuestionResponse[]>(`/api/v1/issues/${String(issueId)}/questions`);
    setQuestions(rows);
  }, []);
  // Dependency links (5A): scheduling relations kept separate from the
  // sub-issue hierarchy below and from agent questions above.
  const [links, setLinks] = useState<IssueLinkResponse[]>([]);
  const [linksError, setLinksError] = useState<string | null>(null);
  const [linkCandidates, setLinkCandidates] = useState<IssueListItemResponse[]>([]);
  const [linkOtherId, setLinkOtherId] = useState('');
  const [linkRelation, setLinkRelation] = useState<IssueLinkRelation>('blocked_by');
  const [linkBusy, setLinkBusy] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [linkDeleteBusyId, setLinkDeleteBusyId] = useState<number | null>(null);

  const loadLinks = useCallback(async (issueId: number) => {
    const rows = await api<IssueLinkResponse[]>(`/api/v1/work/issues/${String(issueId)}/links`);
    setLinks(rows);
  }, []);

  // Reviewed decisions (5B): concise facts keyed to order/scope, carried
  // into managed run context without re-reading the timeline. A
  // correction supersedes a current decision instead of editing it.
  const [decisions, setDecisions] = useState<IssueDecisionResponse[]>([]);
  const [decisionsError, setDecisionsError] = useState<string | null>(null);
  const [decisionBody, setDecisionBody] = useState('');
  const [decisionSupersedesId, setDecisionSupersedesId] = useState('');
  const [decisionBusy, setDecisionBusy] = useState(false);
  const [decisionError, setDecisionError] = useState<string | null>(null);

  const loadDecisions = useCallback(async (issueId: number) => {
    const rows = await api<IssueDecisionResponse[]>(`/api/v1/work/issues/${String(issueId)}/decisions`);
    setDecisions(rows);
  }, []);
  // Sub-issues (TB-3): create form defaults from the parent, attach picker,
  // detach/delete actions.
  const [subTitle, setSubTitle] = useState('');
  const [subPriority, setSubPriority] = useState<Priority>('none');
  const [subLabelsText, setSubLabelsText] = useState('');
  const [subRepositoryIds, setSubRepositoryIds] = useState<number[]>([]);
  const [subBusy, setSubBusy] = useState(false);
  const [subError, setSubError] = useState<string | null>(null);
  const [attachCandidates, setAttachCandidates] = useState<IssueListItemResponse[]>([]);
  const [attachIssueId, setAttachIssueId] = useState('');
  const [attachBusy, setAttachBusy] = useState(false);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [detachBusyId, setDetachBusyId] = useState<number | null>(null);
  const [detachError, setDetachError] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [slip, setSlip] = useState<'sub' | 'attach' | 'pr' | 'repos' | 'link' | 'decision' | null>(null);
  const [propertyBusy, setPropertyBusy] = useState(false);
  const [propertyError, setPropertyError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [priorityDraft, setPriorityDraft] = useState<Priority | null>(null);
  const [assigneeDraft, setAssigneeDraft] = useState<AssigneeKind | null>(null);
  const subFormIssueRef = useRef<number | null>(null);
  const statusMenuRef = useRef<HTMLDetailsElement>(null);
  const [workState, setWorkState] = useState('');
  // Step actions can change the source work view without changing issue
  // status, sub-issues, links, or assignee. Bumping this reloads WorkControls
  // while keeping it mounted, so an open Revise form is not discarded.
  const [stepActionRevision, setStepActionRevision] = useState(0);

  const refetch = useCallback(async () => {
    if (keyParam === undefined) return;
    const fresh = await api<IssueDetailResponse>(
      `/api/v1/issues/key/${encodeURIComponent(keyParam)}`,
    );
    setIssue(fresh);
  }, [keyParam]);

  const attachmentIssueIdRef = useRef<number | null>(null);
  const loadAttachments = useCallback(async (issueId: number) => {
    const rows = await api<IssueAttachmentResponse[]>(
      `/api/v1/issues/${String(issueId)}/attachments`,
    );
    if (attachmentIssueIdRef.current !== issueId) return;
    setAttachments(rows);
    setAttachmentsError(null);
  }, []);

  // The write already landed. A failed reload must stay visible after the
  // slip closes, and the form must clear so the same submit is not sent twice.
  async function closeSlipAfterSave(refresh: () => Promise<void>, clear: () => void) {
    try {
      await refresh();
      setRefreshError(null);
    } catch (err) {
      setRefreshError(`${errorMessage(err)} The change was saved; reload to see it.`);
    }
    clear();
    setSlip(null);
  }

  function discardRepositoryEdits() {
    if (repoBusy || issue === null) return;
    setRepoSelectionDirty(false);
    setSelectedRepositoryIds(issue.repositories.map((repository) => repository.id));
    setRepoError(null);
    setSlip(null);
  }

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    refetch()
      .then(() => undefined)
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
    if (issue === null) return;
    if (issue.kind !== 'task' && issue.sourceKey !== null) {
      navigate(`/issues/${encodeURIComponent(issue.sourceKey)}`, { replace: true });
    }
  }, [issue, navigate]);

  // Opening an issue marks its inbox items read (TB-2). This is an explicit
  // owner-UI action against the inbox endpoint — never folded into the
  // issue fetch itself, which MCP agents share. Fire-and-forget: a failed
  // mark only leaves the badge stale until the next navigation refetch.
  const markedReadForKey = useRef<string | null>(null);
  const issueKey = issue?.key ?? null;
  const attachmentIssueId = issue?.id ?? null;
  attachmentIssueIdRef.current = attachmentIssueId;
  useEffect(() => {
    if (attachmentIssueId === null) return;
    let cancelled = false;
    setAttachments(null);
    loadAttachments(attachmentIssueId).catch((err: unknown) => {
      if (!cancelled && attachmentIssueIdRef.current === attachmentIssueId) {
        setAttachmentsError(errorMessage(err));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [attachmentIssueId, loadAttachments]);

  useEffect(() => {
    if (attachmentIssueId === null) return;
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ issueId?: number }>).detail;
      if (detail?.issueId !== attachmentIssueId) return;
      void loadAttachments(attachmentIssueId).catch((err: unknown) => {
        setAttachmentsError(errorMessage(err));
      });
    };
    window.addEventListener(ISSUE_ATTACHMENTS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(ISSUE_ATTACHMENTS_CHANGED_EVENT, onChanged);
  }, [attachmentIssueId, loadAttachments]);
  useEffect(() => {
    if (issueKey === null || markedReadForKey.current === issueKey) return;
    markedReadForKey.current = issueKey;
    api(`/api/v1/inbox/issue/${encodeURIComponent(issueKey)}/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
      .then(() => dispatchInboxChanged())
      .catch(() => undefined);
  }, [issueKey]);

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

  useEffect(() => {
    if (issue === null) return;
    let cancelled = false;
    api<ProjectResponse[]>('/api/v1/projects')
      .then((rows) => {
        if (cancelled) return;
        const project = rows.find((row) => row.id === issue.projectId);
        setProjectDefaultRepositoryIds(project?.defaultRepositoryIds ?? []);
      })
      .catch(() => {
        if (!cancelled) setProjectDefaultRepositoryIds([]);
      });
    return () => {
      cancelled = true;
    };
  }, [issue?.projectId]);

  const issueId = issue?.id;
  useEffect(() => {
    setEditing(false);
    setSlip(null);
    setRefreshError(null);
    setPriorityDraft(null);
    setAssigneeDraft(null);
    setRepoSelectionDirty(false);
  }, [issueId]);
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

  useEffect(() => {
    if (issueId === undefined) return;
    let cancelled = false;
    loadLinks(issueId).catch((err: unknown) => {
      if (!cancelled) setLinksError(errorMessage(err));
    });
    return () => {
      cancelled = true;
    };
  }, [issueId, loadLinks]);

  useEffect(() => {
    if (issueId === undefined) return;
    let cancelled = false;
    loadDecisions(issueId).catch((err: unknown) => {
      if (!cancelled) setDecisionsError(errorMessage(err));
    });
    return () => {
      cancelled = true;
    };
  }, [issueId, loadDecisions]);

  // Link picker candidates: every other issue in this project (sub-issues
  // can be dependency endpoints; only planning containers are refused,
  // by the server, with the reason shown).
  useEffect(() => {
    if (issue === null) return;
    let cancelled = false;
    api<IssueListItemResponse[]>(`/api/v1/issues?projectId=${String(issue.projectId)}`)
      .then((rows) => {
        if (!cancelled) setLinkCandidates(rows.filter((row) => row.id !== issue.id));
      })
      .catch(() => {
        if (!cancelled) setLinkCandidates([]);
      });
    return () => {
      cancelled = true;
    };
  }, [issue?.id, issue?.projectId]);
  // Seed the "add sub-issue" defaults (parent priority/labels/repositories)
  // once when a new issue loads; later refetches keep the user's edits.
  useEffect(() => {
    if (issue === null || subFormIssueRef.current === issue.id) return;
    subFormIssueRef.current = issue.id;
    setSubPriority(issue.priority);
    setSubLabelsText(issue.labels.join(', '));
    setSubRepositoryIds(issue.repositories.map((r) => r.id));
  }, [issue]);

  // Attach candidates: top-level issues in this project with no subs of
  // their own (anything else would nest deeper than one level).
  useEffect(() => {
    if (issue === null || issue.parentId !== null) return;
    let cancelled = false;
    api<IssueListItemResponse[]>(`/api/v1/issues?projectId=${String(issue.projectId)}`)
      .then((rows) => {
        if (!cancelled) {
          setAttachCandidates(
            rows.filter(
              (row) =>
                row.id !== issue.id &&
                row.parentId === null &&
                row.subIssueCounts.total === 0,
            ),
          );
        }
      })
      .catch(() => {
        if (!cancelled) setAttachCandidates([]);
      });
    return () => {
      cancelled = true;
    };
  }, [issue?.id, issue?.parentId, issue?.projectId, issue?.subIssues.length]);

  const workPageRevision = `${issue?.subIssues.map((sub) => sub.id).join(',') ?? ''}|${links.map((link) => link.id).join(',')}|${issue?.assigneeKind ?? ''}|${String(stepActionRevision)}`;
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
      const orderId =
        status === 'cancelled'
          ? orderToCancelFor(status, await api<WorkIssueViewResponse>(`/api/v1/work/issues/${String(issue.id)}`))
          : null;
      if (orderId === null) {
        await api<IssueDetailResponse>(`/api/v1/issues/${String(issue.id)}`, jsonInit('PATCH', { status }));
      } else {
        if (!window.confirm(`Cancel ${issue.key}? Its agent work (work order #${String(orderId)}) is cancelled too.`)) {
          return;
        }
        await api(
          `/api/v1/work/orders/${String(orderId)}/cancel`,
          jsonInit('POST', { requestId: crypto.randomUUID() }),
        );
        dispatchInboxChanged();
      }
      await refetch();
      if (statusMenuRef.current) statusMenuRef.current.open = false;
    } catch (err) {
      setStatusError(errorMessage(err));
    } finally {
      setStatusBusy(null);
    }
  }

  async function patchProperty(patch: UpdateIssueRequest) {
    if (issue === null || propertyBusy) return;
    setPropertyBusy(true);
    setPropertyError(null);
    try {
      await saveIssue(patch);
    } catch (err) {
      setPropertyError(errorMessage(err));
    } finally {
      setPropertyBusy(false);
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
      await closeSlipAfterSave(
        () => refetch(),
        () => setRepoSelectionDirty(false),
      );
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
      await closeSlipAfterSave(
        () => refetch(),
        () => {
          setPrUrl('');
          setPrRepositoryId('');
        },
      );
    } catch (err) {
      setPrError(errorMessage(err));
    } finally {
      setPrBusy(false);
    }
  }

  async function onPostComment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (issue === null || commentPosting.current || commentUploading) return;
    commentPosting.current = true;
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
      commentPosting.current = false;
      setCommentBusy(false);
    }
  }

  async function onAnswerQuestion(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (issue === null || answerPosting.current) return;
    const pending = questions.find((q) => q.status === 'open');
    if (!pending) return;
    answerPosting.current = true;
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
      // Answering resolves the operator attention item (6A): refresh
      // the shell badge and any inbox/work lists from the same fetch.
      dispatchInboxChanged();
    } catch (err) {
      setAnswerError(errorMessage(err));
    } finally {
      answerPosting.current = false;
      setAnswerBusy(false);
    }
  }

  async function onCreateSubIssue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (issue === null) return;
    setSubBusy(true);
    setSubError(null);
    try {
      // Always send the chosen ids (seeded from the parent above): an
      // explicit [] is a deliberate clear, distinct from omitting the field.
      await api<IssueDetailResponse>(
        '/api/v1/issues',
        jsonInit('POST', {
          projectId: issue.projectId,
          parentId: issue.id,
          title: subTitle.trim(),
          priority: subPriority,
          labels: subLabelsText
            .split(',')
            .map((label) => label.trim())
            .filter((label) => label !== ''),
          repositoryIds: subRepositoryIds,
        }),
      );
      await closeSlipAfterSave(
        () => refetch(),
        () => setSubTitle(''),
      );
    } catch (err) {
      setSubError(errorMessage(err));
    } finally {
      setSubBusy(false);
    }
  }

  async function onAttachExisting(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (issue === null || attachIssueId === '') return;
    setAttachBusy(true);
    setAttachError(null);
    try {
      await api<IssueDetailResponse>(
        `/api/v1/issues/${attachIssueId}`,
        jsonInit('PATCH', { parentId: issue.id }),
      );
      await closeSlipAfterSave(
        () => refetch(),
        () => setAttachIssueId(''),
      );
    } catch (err) {
      setAttachError(errorMessage(err));
    } finally {
      setAttachBusy(false);
    }
  }

  async function onDetach(subIssueId: number) {
    if (detachBusyId !== null) return;
    setDetachBusyId(subIssueId);
    setDetachError(null);
    try {
      await api<IssueDetailResponse>(
        `/api/v1/issues/${String(subIssueId)}`,
        jsonInit('PATCH', { parentId: null }),
      );
      await refetch();
    } catch (err) {
      setDetachError(errorMessage(err));
    } finally {
      setDetachBusyId(null);
    }
  }

  async function onCreateLink(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (issue === null || linkOtherId === '') return;
    setLinkBusy(true);
    setLinkError(null);
    try {
      await api<IssueLinkResponse>(`/api/v1/work/issues/${String(issue.id)}/links`, {
        ...jsonInit('POST', {
          requestId: crypto.randomUUID(),
          otherIssueId: Number(linkOtherId),
          relation: linkRelation,
        }),
      });
      await closeSlipAfterSave(
        async () => {
          await loadLinks(issue.id);
          await refetch();
        },
        () => setLinkOtherId(''),
      );
    } catch (err) {
      setLinkError(errorMessage(err));
    } finally {
      setLinkBusy(false);
    }
  }

  async function onDeleteLink(link: IssueLinkResponse) {
    if (issue === null || linkDeleteBusyId !== null) return;
    // An unresolved scheduling requirement cannot be erased silently:
    // the confirm dialog is the explicit act the server requires.
    const unresolved =
      (link.kind === 'blocks' && link.targetId === issue.id && link.sourceStatus !== 'done') ||
      link.kind === 'duplicate_of';
    const message = unresolved
      ? 'Delete this link? It is an unresolved dependency requirement; deleting it erases that requirement explicitly.'
      : 'Delete this link?';
    if (!window.confirm(message)) return;
    setLinkDeleteBusyId(link.id);
    setLinkError(null);
    try {
      await api(`/api/v1/work/issues/${String(issue.id)}/links/${String(link.id)}`, {
        ...jsonInit('DELETE', {
          requestId: crypto.randomUUID(),
          confirmUnresolved: unresolved,
        }),
      });
      await loadLinks(issue.id);
      await refetch();
    } catch (err) {
      setLinkError(errorMessage(err));
    } finally {
      setLinkDeleteBusyId(null);
    }
  }

  async function onCreateDecision(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (issue === null || decisionBody.trim() === '' || decisionBusy) return;
    setDecisionBusy(true);
    setDecisionError(null);
    try {
      await api<IssueDecisionResponse>(
        `/api/v1/work/issues/${String(issue.id)}/decisions`,
        jsonInit('POST', {
          requestId: crypto.randomUUID(),
          bodyMd: decisionBody.trim(),
          ...(decisionSupersedesId !== ''
            ? { supersedesId: Number(decisionSupersedesId) }
            : {}),
        }),
      );
      await closeSlipAfterSave(
        async () => {
          await loadDecisions(issue.id);
          await refetch();
        },
        () => {
          setDecisionBody('');
          setDecisionSupersedesId('');
        },
      );
    } catch (err) {
      setDecisionError(errorMessage(err));
    } finally {
      setDecisionBusy(false);
    }
  }

  async function onDeleteIssue() {
    if (issue === null) return;
    const subCount = issue.subIssues.length;
    const message =
      subCount > 0
        ? `Delete ${issue.key} and its ${subCount} sub-issue${subCount === 1 ? '' : 's'}? The sub-issues will be deleted too. This cannot be undone.`
        : `Delete ${issue.key}? This cannot be undone.`;
    if (!window.confirm(message)) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await api(`/api/v1/issues/${String(issue.id)}`, { method: 'DELETE' });
      await navigate('/issues');
    } catch (err) {
      setDeleteError(errorMessage(err));
      setDeleteBusy(false);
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

  if (issue.kind !== 'task' && issue.sourceKey !== null) {
    return (
      <main className="page">
        <p className="state-message" aria-busy="true">
          Opening {issue.sourceKey}…
        </p>
      </main>
    );
  }

  const pendingQuestion = questions.find((q) => q.status === 'open') ?? null;
  // Mirrors the server reclaim predicate: only an accepted agent claim
  // (agent assignment + both lease stamps) can be stale. Legacy rows
  // without claim stamps are unknown provenance, not stale claims.
  const isStaleClaim =
    issue.status === 'in_progress' &&
    issue.assigneeKind === 'agent' &&
    issue.claimedAt !== null &&
    issue.heartbeatAt !== null &&
    Date.now() - new Date(issue.heartbeatAt).getTime() > 15 * 60 * 1000;
  const answeredQuestions = questions.filter((q) => q.status === 'answered');
  const withdrawnQuestions = questions.filter((q) => q.status === 'withdrawn');
  const hasDescription = issue.descriptionMd.trim() !== '';
  const hasAcceptance =
    issue.acceptanceCriteriaMd !== null && issue.acceptanceCriteriaMd.trim() !== '';
  const linkedRepositoryIds = new Set(issue.repositories.map((repository) => repository.id));
  const visibleRepositories = repositories.filter(
    (repository) =>
      projectDefaultRepositoryIds.includes(repository.id) || linkedRepositoryIds.has(repository.id),
  );
  const knownAttachmentIds = attachments === null ? null : attachments.map((file) => file.id);
  return (
    <main className="page">
      <Link className="back-link" to="/issues">
        ← All issues
      </Link>

      <header className="issue-detail-header">
        <div className="issue-card-top">
          <span className="issue-key">{issue.key}</span>
          {issue.assigneeKind === 'agent' && <span className="agent-badge">Agent</span>}
          {isStaleClaim && <span className="agent-badge">Agent not responding</span>}
        </div>
        {!editing && <h1>{issue.title}</h1>}
        <div className="issue-controls">
          <div className="property-row">
            <div className="field">
              <details ref={statusMenuRef} className="status-menu">
                <summary>
                  <span className="property-label">Status</span>
                  <span className={`status-option status-option--${issue.status} current`}>
                    <span aria-hidden="true" className="status-option-dot" />
                    <span>{statusLabel(issue.status)}</span>
                  </span>
                </summary>
                {statusError !== null && (
                  <p className="inline-error" role="alert">
                    {statusError}
                  </p>
                )}
                <div className="status-changer" role="group" aria-label="Set status">
                  {ISSUE_STATUSES.map((status) => {
                    const isCurrent = status === issue.status;
                    return (
                      <button
                        key={status}
                        type="button"
                        className={`status-option status-option--${status}${isCurrent ? ' current' : ''}`}
                        aria-current={isCurrent ? 'true' : undefined}
                        disabled={isCurrent || statusBusy !== null || propertyBusy}
                        onClick={() => void changeStatus(status)}
                      >
                        <span aria-hidden="true" className="status-option-dot" />
                        <span>{statusBusy === status ? 'Saving…' : statusLabel(status)}</span>
                      </button>
                    );
                  })}
                </div>
              </details>
            </div>
            <div className="field">
              <label htmlFor="issue-property-priority">Priority</label>
              <select
                id="issue-property-priority"
                value={priorityDraft ?? issue.priority}
                disabled={propertyBusy || statusBusy !== null}
                onChange={(event) => {
                  const priority = event.target.value as Priority;
                  setPriorityDraft(priority);
                  void patchProperty({ priority }).finally(() => setPriorityDraft(null));
                }}
              >
                {PRIORITIES.map((option) => (
                  <option key={option} value={option}>
                    {priorityLabel(option)}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="issue-property-assignee">Assignee</label>
              <select
                id="issue-property-assignee"
                value={assigneeDraft ?? issue.assigneeKind}
                disabled={propertyBusy || statusBusy !== null}
                onChange={(event) => {
                  const assigneeKind = event.target.value as AssigneeKind;
                  setAssigneeDraft(assigneeKind);
                  void patchProperty({ assigneeKind }).finally(() => setAssigneeDraft(null));
                }}
              >
                <option value="unassigned">Unassigned</option>
                <option value="user">User</option>
                <option value="agent">Agent</option>
              </select>
            </div>
          </div>
          <div className="record-actions">
            {!editing && (
              <button type="button" className="secondary-button" onClick={() => setEditing(true)}>
                Edit details
              </button>
            )}
            <ActionMenu
              label={deleteBusy ? 'Deleting…' : detachBusyId === issue.id ? 'Detaching…' : 'More'}
              disabled={deleteBusy || detachBusyId !== null}
            >
              {issue.parentKey !== null && (
                <button type="button" onClick={() => void onDetach(issue.id)}>
                  Detach from parent
                </button>
              )}
              <button
                type="button"
                className="delete-issue-button"
                onClick={() => void onDeleteIssue()}
              >
                Delete issue
              </button>
            </ActionMenu>
          </div>
        </div>
        {propertyError !== null && (
          <p className="inline-error" role="alert">
            {propertyError}
          </p>
        )}
        <div className="issue-card-meta">
          {issue.subIssueCounts.total > 0 && (
            <span className="sub-progress">
              {issue.subIssueCounts.done} done · {issue.subIssueCounts.cancelled} cancelled /{' '}
              {issue.subIssueCounts.total}
            </span>
          )}
          {issue.parentKey !== null && (
            <span className="sub-progress">
              Sub-issue of{' '}
              <Link to={`/issues/${encodeURIComponent(issue.parentKey)}`}>{issue.parentKey}</Link>
            </span>
          )}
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
        {issue.parentKey !== null && detachError !== null && (
          <p className="inline-error" role="alert">
            {detachError}
          </p>
        )}
        {deleteError !== null && (
          <p className="inline-error" role="alert">
            {deleteError}
          </p>
        )}
      </header>

      {refreshError !== null && (
        <p className="inline-error" role="alert">
          {refreshError}
        </p>
      )}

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
                <div className="question-recommended">
                  <p>Agent's recommended default:</p>
                  <Markdown>{pendingQuestion.recommendedDefaultMd}</Markdown>
                </div>
              )}
              <p className="question-recommended">
                {pendingQuestion.runId !== null
                  ? 'Answering lets the agent continue. A comment alone does not.'
                  : 'Answering a question that blocked this issue moves it back to To do. Comments alone do not resume it.'}
              </p>
              {answerError !== null && (
                <p className="inline-error" role="alert">
                  {answerError}
                </p>
              )}
              <form className="auth-form" onSubmit={onAnswerQuestion}>
                <div className="field">
                  <label htmlFor="issue-answer-body">Your answer</label>
                  <MarkdownEditor
                    id="issue-answer-body"
                    rows={3}
                    placeholder="Answer the agent's question…"
                    value={answerBody}
                    onChange={setAnswerBody}
                    required
                  />
                </div>
                <button type="submit" className="primary-button" disabled={answerBusy}>
                  {answerBusy ? 'Answering…' : 'Answer question'}
                </button>
              </form>
            </div>
          )}
          {pendingQuestion === null && issue.status === 'blocked' && (
            <p className="state-message">
              This issue is blocked and has no open question. Move it to To do when it should
              be picked up again. Comments alone do not resume it.
            </p>
          )}
          {answeredQuestions.map((question) => (
            <div key={question.id} className="question-card question-answered">
              <Markdown>{question.questionMd}</Markdown>
              <p className="question-recommended">Answer:</p>
              <Markdown>{question.answerMd ?? ''}</Markdown>
            </div>
          ))}
          {withdrawnQuestions.map((question) => (
            <div key={question.id} className="question-card">
              <Markdown>{question.questionMd}</Markdown>
              <p className="state-message">
                Withdrawn — the issue moved on before this question was answered.
              </p>
            </div>
          ))}
        </section>
      )}

      <AttachmentIndexProvider ids={knownAttachmentIds}>
      {editing ? (
        <div className="issue-document-form">
          <IssueForm
            key={issue.id}
            issue={issue}
            attachmentIds={knownAttachmentIds}
            onSave={async (patch) => {
              await saveIssue(patch);
              setEditing(false);
            }}
            onCancel={() => setEditing(false)}
          />
        </div>
      ) : (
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
          {!hasDescription && !hasAcceptance && (
            <p className="state-message">No description yet.</p>
          )}
        </>
      )}

      <IssueAttachments
        files={attachments}
        error={attachmentsError}
        onRemoved={async () => {
          await loadAttachments(issue.id);
        }}
      />

      <WorkControls
        issueId={issue.id}
        issueStatus={issue.status}
        pageRevision={workPageRevision}
        issueDescription={issue.descriptionMd}
        onChanged={() => void refetch().catch(() => undefined)}
        onWorkState={setWorkState}
      />

      <IssueSteps
        issueId={issue.id}
        issueStatus={issue.status}
        workState={workState}
        onChanged={() => {
          setStepActionRevision((revision) => revision + 1);
          void refetch().catch(() => undefined);
        }}
      />

      <ProposalReview
        issueId={issue.id}
        workState={workState}
        onChanged={() => void refetch().catch(() => undefined)}
      />

      <section className="detail-section" aria-labelledby="issue-timeline-title">
        <h2 id="issue-timeline-title">Timeline</h2>
        <Timeline key={issue.id} items={issue.timeline} hash={location.hash} />

        {commentError !== null && (
          <p className="inline-error" role="alert">
            {commentError}
          </p>
        )}
        <form className="auth-form comment-composer" onSubmit={onPostComment}>
          <div className="field">
            <label htmlFor="issue-comment-body">Add a comment</label>
            <MarkdownEditor
              id="issue-comment-body"
              rows={4}
              placeholder="Write a comment (Markdown supported)…"
              value={commentBody}
              onChange={setCommentBody}
              required
              upload={{ kind: 'issue', issueId: issue.id }}
              attachmentIds={knownAttachmentIds}
              onUploadingChange={setCommentUploading}
            />
          </div>
          <button type="submit" className="primary-button" disabled={commentBusy || commentUploading}>
            {commentBusy ? 'Posting…' : 'Post comment'}
          </button>
        </form>
      </section>
      </AttachmentIndexProvider>

      {issue.parentId === null && (
        <section className="detail-section" aria-labelledby="issue-subs-title">
          <h2 id="issue-subs-title">Sub-issues</h2>
          <div className="list-actions">
            <button
              type="button"
              className="secondary-button"
              onClick={() => {
                if (subTitle.trim() === '') {
                  setSubPriority(issue.priority);
                  setSubLabelsText(issue.labels.join(', '));
                  setSubRepositoryIds(issue.repositories.map((repository) => repository.id));
                }
                setSlip('sub');
              }}
            >
              Add sub-issue
            </button>
            <button type="button" className="secondary-button" onClick={() => setSlip('attach')}>
              Attach existing
            </button>
          </div>
          {issue.subIssueCounts.total > 0 ? (
            <p className="sub-progress-line" aria-label="Sub-issue progress">
              {issue.subIssueCounts.done} done · {issue.subIssueCounts.cancelled} cancelled /{' '}
              {issue.subIssueCounts.total} total
            </p>
          ) : (
            <p className="state-message">No sub-issues yet.</p>
          )}
          {detachError !== null && (
            <p className="inline-error" role="alert">
              {detachError}
            </p>
          )}
          {issue.subIssues.length > 0 && (
            <ul className="sub-issue-list">
              {issue.subIssues.map((sub) => (
                <li key={sub.id} className="sub-issue-row">
                  <Link
                    className="sub-issue-link"
                    to={`/issues/${encodeURIComponent(sub.key)}`}
                  >
                    <span className="issue-key">{sub.key}</span>
                    <span className="sub-issue-marker" aria-hidden="true">
                      ↳
                    </span>
                    <span>{sub.title}</span>
                  </Link>
                  <StatusPill status={sub.status} />
                  <button
                    type="button"
                    className="secondary-button sub-issue-detach"
                    disabled={detachBusyId !== null}
                    onClick={() => void onDetach(sub.id)}
                  >
                    {detachBusyId === sub.id ? 'Detaching…' : 'Detach'}
                  </button>
                </li>
              ))}
            </ul>
          )}

        </section>
      )}

      <section className="detail-section" aria-labelledby="issue-pr-title">
        <h2 id="issue-pr-title">Pull requests</h2>
        <div className="list-actions">
          <button type="button" className="secondary-button" onClick={() => setSlip('pr')}>
            Link pull request
          </button>
        </div>
        {issue.pullRequests.length > 0 ? (
          <PrChips pullRequests={issue.pullRequests} />
        ) : (
          <p className="state-message">No pull requests linked yet.</p>
        )}
      </section>

      <section className="detail-section" aria-labelledby="issue-repos-title">
        <h2 id="issue-repos-title">Repositories</h2>
        <div className="list-actions">
          <button type="button" className="secondary-button" onClick={() => setSlip('repos')}>
            Edit repositories
          </button>
        </div>
        {issue.repositories.length > 0 ? (
          <RepoChips repositories={issue.repositories} />
        ) : (
          <p className="state-message">No repositories linked.</p>
        )}
        {repositoriesError !== null && (
          <p className="inline-error" role="alert">
            {repositoriesError}
          </p>
        )}
      </section>

      <section className="detail-section" aria-labelledby="issue-links-title">
        <h2 id="issue-links-title">Dependencies</h2>
        <p className="state-message">
          {links.length === 0
            ? 'None yet. Add a link when this issue should wait for another.'
            : 'These links decide whether this issue can start.'}
        </p>
        <details className="detail-help">
          <summary>How dependencies work</summary>
          <p className="state-message">
            A blocked issue stays in Backlog until the other issue is done. Cancelling the other
            issue does not unblock it; delete the link instead. Sub-issues and agent questions are
            separate: they group work or wait for your answer.
          </p>
        </details>
        {linkCandidates.length > 0 && (
          <div className="list-actions">
            <button type="button" className="secondary-button" onClick={() => setSlip('link')}>
              Add link
            </button>
          </div>
        )}
        {linksError !== null && (
          <p className="inline-error" role="alert">
            {linksError}
          </p>
        )}
        {links.length > 0 && (
          <ul className="sub-issue-list">
            {links.map((link) => {
              const isSource = link.sourceId === issue.id;
              const otherKey = isSource ? link.targetKey : link.sourceKey;
              const otherStatus = statusLabel(isSource ? link.targetStatus : link.sourceStatus);
              const unmet =
                link.kind === 'blocks' && !isSource && link.sourceStatus !== 'done';
              return (
                <li key={link.id} className="sub-issue-row">
                  <span>
                    <Link
                      className="sub-issue-link"
                      to={`/issues/${encodeURIComponent(otherKey)}`}
                    >
                      <span className="issue-key">{otherKey}</span>
                    </Link>{' '}
                    {link.kind === 'blocks' &&
                      (isSource
                        ? `is blocked by this issue (${otherStatus}).`
                        : `blocks this issue (${otherStatus}).`)}
                    {link.kind === 'related_to' && `is related (${otherStatus}).`}
                    {link.kind === 'duplicate_of' &&
                      (isSource
                        ? `is the original issue. This one is a duplicate, so agents will not pick it until the link is removed (${otherStatus}).`
                        : `is a duplicate of this issue (${otherStatus}). Agents will not pick the duplicate until the link is removed.`)}
                    {unmet &&
                      (link.sourceStatus === 'cancelled'
                        ? ' Cancelling it does not unblock this issue. Delete the link to unblock.'
                        : ' This issue waits until that one is done.')}
                  </span>
                  <button
                    type="button"
                    className="secondary-button sub-issue-detach"
                    disabled={linkDeleteBusyId !== null}
                    onClick={() => void onDeleteLink(link)}
                  >
                    {linkDeleteBusyId === link.id ? 'Deleting…' : 'Delete'}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {linkError !== null && slip !== 'link' && (
          <p className="inline-error" role="alert">
            {linkError}
          </p>
        )}
      </section>

      <section className="detail-section" aria-labelledby="issue-decisions-title">
        <h2 id="issue-decisions-title">Decisions</h2>
        <p className="state-message">
          {decisions.length === 0
            ? 'None yet. Record a decision the next agent run should follow.'
            : 'Facts the next agent run should follow.'}
        </p>
        <details className="detail-help">
          <summary>How decisions work</summary>
          <p className="state-message">
            A recorded decision is reused by later agent runs. To correct one, record a new
            decision that replaces it. The earlier text stays visible.
          </p>
        </details>
        <div className="list-actions">
          <button type="button" className="secondary-button" onClick={() => setSlip('decision')}>
            Record decision
          </button>
        </div>
        {decisionsError !== null && (
          <p className="inline-error" role="alert">
            {decisionsError}
          </p>
        )}
        {decisions.length > 0 && (
          <ul className="sub-issue-list">
            {decisions.map((decision) => {
              const supersededBy = decisions.find((d) => d.supersedesId === decision.id);
              return (
                <li key={decision.id} className="sub-issue-row">
                  <span>
                    <span className="issue-key">#{decision.id}</span>{' '}
                    {decision.sourceKind === 'question'
                      ? `from question #${decision.questionId ?? '?'}`
                      : 'your decision'}{' '}
                    · plan v{decision.scopeVersion}
                    {supersededBy !== undefined &&
                      ` · replaced by #${supersededBy.id}`}
                    <Markdown>{decision.bodyMd}</Markdown>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {slip === 'sub' && (
        <Slip title="Add sub-issue" busy={subBusy} onClose={() => { if (!subBusy) setSlip(null); }}>
          <form className="auth-form" onSubmit={onCreateSubIssue}>
            {subError !== null && (
              <p className="inline-error" role="alert">
                {subError}
              </p>
            )}
            <div className="field">
              <label htmlFor="sub-issue-title">Title</label>
              <input
                id="sub-issue-title"
                type="text"
                value={subTitle}
                autoFocus
                onChange={(event) => setSubTitle(event.target.value)}
                placeholder="Sub-issue title"
                required
              />
            </div>
            <div className="field-row">
              <div className="field">
                <label htmlFor="sub-issue-priority">Priority</label>
                <select
                  id="sub-issue-priority"
                  value={subPriority}
                  onChange={(event) => setSubPriority(event.target.value as Priority)}
                >
                  {PRIORITIES.map((option) => (
                    <option key={option} value={option}>
                      {priorityLabel(option)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="sub-issue-labels">Labels</label>
                <input
                  id="sub-issue-labels"
                  type="text"
                  value={subLabelsText}
                  placeholder="bug, backend"
                  onChange={(event) => setSubLabelsText(event.target.value)}
                />
              </div>
            </div>
            {visibleRepositories.length > 0 && (
              <div className="repo-check-list" aria-label="Sub-issue repositories">
                {visibleRepositories.map((repository) => (
                  <label
                    key={repository.id}
                    className="repo-check"
                    htmlFor={`sub-repo-${String(repository.id)}`}
                  >
                    <input
                      id={`sub-repo-${String(repository.id)}`}
                      type="checkbox"
                      checked={subRepositoryIds.includes(repository.id)}
                      onChange={(event) =>
                        setSubRepositoryIds((current) =>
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
            <div className="quick-create-actions">
              <button type="button" className="secondary-button" disabled={subBusy} onClick={() => setSlip(null)}>
                Cancel
              </button>
              <button type="submit" className="primary-button" disabled={subBusy}>
                {subBusy ? 'Adding…' : 'Add sub-issue'}
              </button>
            </div>
          </form>
        </Slip>
      )}

      {slip === 'attach' && (
        <Slip title="Attach existing issue" busy={attachBusy} onClose={() => { if (!attachBusy) setSlip(null); }}>
          <form className="auth-form" onSubmit={onAttachExisting}>
            {attachError !== null && (
              <p className="inline-error" role="alert">
                {attachError}
              </p>
            )}
            <div className="field">
              <label htmlFor="attach-existing-sub">Issue</label>
              <select
                id="attach-existing-sub"
                value={attachIssueId}
                autoFocus
                onChange={(event) => setAttachIssueId(event.target.value)}
                required
              >
                <option value="">Select a top-level issue…</option>
                {attachCandidates.map((candidate) => (
                  <option key={candidate.id} value={candidate.id}>
                    {candidate.key}: {candidate.title}
                  </option>
                ))}
              </select>
              <span className="field-hint">
                Top-level issues in this project without sub-issues of their own.
              </span>
            </div>
            <div className="quick-create-actions">
              <button type="button" className="secondary-button" disabled={attachBusy} onClick={() => setSlip(null)}>
                Cancel
              </button>
              <button type="submit" className="secondary-button" disabled={attachBusy}>
                {attachBusy ? 'Attaching…' : 'Attach as sub-issue'}
              </button>
            </div>
          </form>
        </Slip>
      )}

      {slip === 'pr' && (
        <Slip title="Link pull request" busy={prBusy} onClose={() => { if (!prBusy) setSlip(null); }}>
          <form className="auth-form" onSubmit={onLinkPullRequest}>
            {prError !== null && (
              <p className="inline-error" role="alert">
                {prError}
              </p>
            )}
            <div className="field">
              <label htmlFor="issue-pr-url">Pull request URL</label>
              <input
                id="issue-pr-url"
                type="url"
                inputMode="url"
                placeholder="https://github.com/owner/repo/pull/1"
                value={prUrl}
                autoFocus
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
                {visibleRepositories.map((repository) => (
                  <option key={repository.id} value={repository.id}>
                    {repository.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="quick-create-actions">
              <button type="button" className="secondary-button" disabled={prBusy} onClick={() => setSlip(null)}>
                Cancel
              </button>
              <button type="submit" className="primary-button" disabled={prBusy}>
                {prBusy ? 'Linking…' : 'Link pull request'}
              </button>
            </div>
          </form>
        </Slip>
      )}

      {slip === 'repos' && (
        <Slip title="Repositories" busy={repoBusy} onClose={discardRepositoryEdits}>
          {repoError !== null && (
            <p className="inline-error" role="alert">
              {repoError}
            </p>
          )}
          {repositoriesError !== null ? (
            <p className="inline-error" role="alert">
              {repositoriesError}
            </p>
          ) : visibleRepositories.length === 0 ? (
            <p className="state-message">No repositories registered yet.</p>
          ) : (
            <form className="auth-form" onSubmit={onSaveRepositories}>
              <div className="repo-check-list">
                {visibleRepositories.map((repository) => (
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
              <div className="quick-create-actions">
                <button type="button" className="secondary-button" disabled={repoBusy} onClick={discardRepositoryEdits}>
                  Cancel
                </button>
                <button type="submit" className="primary-button" disabled={repoBusy}>
                  {repoBusy ? 'Saving…' : 'Save repositories'}
                </button>
              </div>
            </form>
          )}
        </Slip>
      )}
      {slip === 'link' && (
        <Slip title="Add dependency" busy={linkBusy} onClose={() => { if (!linkBusy) setSlip(null); }}>
          <form className="auth-form" onSubmit={onCreateLink}>
            {linkError !== null && (
              <p className="inline-error" role="alert">
                {linkError}
              </p>
            )}
            <div className="field-row">
              <div className="field">
                <label htmlFor="link-other-issue">Issue</label>
                <select
                  id="link-other-issue"
                  value={linkOtherId}
                  autoFocus
                  onChange={(event) => setLinkOtherId(event.target.value)}
                  required
                >
                  <option value="">Select an issue…</option>
                  {linkCandidates.map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>
                      {candidate.key}: {candidate.title}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="link-relation">Relation</label>
                <select
                  id="link-relation"
                  value={linkRelation}
                  onChange={(event) => setLinkRelation(event.target.value as IssueLinkRelation)}
                >
                  <option value="blocked_by">Is blocked by</option>
                  <option value="blocks">Blocks</option>
                  <option value="related_to">Related to</option>
                  <option value="duplicate_of">Is a duplicate of</option>
                  <option value="has_duplicate">Has duplicate</option>
                </select>
              </div>
            </div>
            <div className="quick-create-actions">
              <button type="button" className="secondary-button" disabled={linkBusy} onClick={() => setSlip(null)}>
                Cancel
              </button>
              <button type="submit" className="primary-button" disabled={linkBusy}>
                {linkBusy ? 'Adding…' : 'Add link'}
              </button>
            </div>
          </form>
        </Slip>
      )}

      {slip === 'decision' && (
        <Slip title="Record decision" busy={decisionBusy} onClose={() => { if (!decisionBusy) setSlip(null); }}>
          <form className="auth-form" onSubmit={onCreateDecision}>
            {decisionError !== null && (
              <p className="inline-error" role="alert">
                {decisionError}
              </p>
            )}
            <div className="field">
              <label htmlFor="decision-body">Decision</label>
              <MarkdownEditor
                id="decision-body"
                rows={3}
                autoFocus
                value={decisionBody}
                onChange={setDecisionBody}
                placeholder="The fact the next agent run should follow…"
              />
            </div>
            <div className="field">
              <label htmlFor="decision-supersedes">Supersedes (optional)</label>
              <select
                id="decision-supersedes"
                value={decisionSupersedesId}
                onChange={(event) => setDecisionSupersedesId(event.target.value)}
              >
                <option value="">A new decision</option>
                {decisions
                  .filter((d) => !decisions.some((other) => other.supersedesId === d.id))
                  .map((decision) => (
                    <option key={decision.id} value={decision.id}>
                      #{decision.id}: {decision.bodyMd.slice(0, 60)}
                    </option>
                  ))}
              </select>
            </div>
            <div className="quick-create-actions">
              <button type="button" className="secondary-button" disabled={decisionBusy} onClick={() => setSlip(null)}>
                Cancel
              </button>
              <button
                type="submit"
                className="primary-button"
                disabled={decisionBusy || decisionBody.trim() === ''}
              >
                {decisionBusy ? 'Recording…' : 'Record decision'}
              </button>
            </div>
          </form>
        </Slip>
      )}

    </main>
  );
}
