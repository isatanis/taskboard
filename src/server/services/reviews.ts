import { createHash } from 'node:crypto';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  agentRuns,
  agents,
  apiTokens,
  comments,
  deliveries,
  deliveryArtifacts,
  issues,
  projectFactoryProfiles,
  pullRequests,
  repositories,
  reviewRequests,
  workOrders,
} from '../db/schema.js';
import { ApiError, firstIssueMessage, invalidResult } from '../lib/errors.js';
import { factoryRoleAllowsKind } from '../lib/factoryRole.js';
import { isStepKind } from '../lib/issueSteps.js';
import { listItem, quoteBlock } from '../lib/markdownBlocks.js';
import { agentMatchesModelPolicy } from '../lib/modelPolicy.js';
import { insertIssueTx } from './issues.js';
import { allocateStepKeyTx } from './issueSteps.js';
import { insertIssueLinkTx } from './issueLinks.js';
import { bumpContext, lockIssueRow, transitionIssue } from './issueTransitions.js';
import { insertWorkEvent } from './workEvents.js';
import { loadLatestGuidance } from './projects.js';
import { renderReviewSummaryComment } from './reviewPublishing.js';
import { withReceipt, type ReceiptExecutor } from './workReceipts.js';
import {
  assertSnapshotFitsBudget,
  endLiveWorkTx,
  lockWorkOrderContext,
  repositoryLinesBytes,
  resolveModelPolicyForApproval,
} from './workOrders.js';
import {
  modelPolicySchema,
  ownerKeySchema,
  reviewVerdictDocumentSchema,
  type ModelPolicy,
  type ReviewFinding,
  type ReviewVerdictDocument,
  type WorkOrderSnapshot,
} from '../../shared/contracts.js';

export type ReviewRequestRow = typeof reviewRequests.$inferSelect;
type Executor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

/** The one artifact role a review order may require (enforced at creation). */
export const REVIEW_VERDICT_ARTIFACT_ROLE = 'verdict';

/** Gate reasons shared with the 4B/4C acceptance evaluation. */
export const INDEPENDENT_REVIEW_REQUIRED = 'independent_review_required';
export const INDEPENDENT_REVIEW_STALE = 'independent_review_stale';

const HEAD_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const MAX_EVIDENCE_CHARS = 8000;

export interface ReviewRecord extends ReviewRequestRow {
  sourceKey: string;
  reviewKey: string;
}

export interface RequestReviewInput {
  modelPolicy?: ModelPolicy;
}

export interface ReviewsServiceDeps {
  now?: () => Date;
}

export interface ReviewsService {
  /**
   * Owner authorization at submission review (or the snapshotted
   * preapproval): create the distinct review issue + review order
   * bound to the exact revision digest of this delivery. Receipted;
   * a second live request for the same revision conflicts.
   */
  requestReview(
    deliveryId: number,
    ownerKey: string,
    requestId: string,
    input?: RequestReviewInput,
  ): Promise<ReviewRecord>;
  /**
   * Owner cancellation of a pending (or decided non-pass / derived-
   * stale) review: ends the review order and cancels the review
   * issue. A snapshot-preapproved requirement remains gated.
   */
  cancelReview(
    reviewRequestId: number,
    ownerKey: string,
    requestId: string,
  ): Promise<ReviewRecord>;
  /** Newest-first review requests recorded against one source issue. */
  listForIssue(issueId: number, ownerKey: string): Promise<ReviewRecord[]>;
  /**
   * Best-effort creation for a preapproved delivery (called after the
   * submission commit). Returns the record, or null when a live
   * request already exists. Throws ApiError when no strict profile can
   * be snapshotted — callers log it and the gate stays manual.
   */
  createForPreapprovedDelivery(deliveryId: number): Promise<ReviewRecord | null>;
}

/** Full-tuple equality for strict policies (Fix D I5): mode, profile
 * identity, and every resolved tuple field must match — an explicit
 * policy that names the same profile with a different tuple is a
 * different policy and must never silently substitute. */
function modelPoliciesEqual(a: ModelPolicy, b: ModelPolicy): boolean {
  if (a.mode !== b.mode) return false;
  const idOf = (p: ModelPolicy): string =>
    p.mode === 'exact' ? p.profileId : p.mode === 'inherit' ? p.parent : p.profileIds.join(',');
  if (idOf(a) !== idOf(b)) return false;
  const tupleOf = (p: ModelPolicy) =>
    p.mode === 'allowed'
      ? null
      : {
          provider: p.provider ?? null,
          model: p.model ?? null,
          reasoningEffort: p.reasoningEffort ?? null,
          pricingSupported: p.pricingSupported ?? null,
        };
  return JSON.stringify(tupleOf(a)) === JSON.stringify(tupleOf(b));
}

function assertHumanOwner(ownerKey: string): void {
  const parsed = ownerKeySchema.safeParse(ownerKey);
  if (!parsed.success) throw new ApiError(400, 'Owner key must be user:<id> or token:<id>');
  if (!parsed.data.startsWith('user:')) {
    throw new ApiError(
      403,
      'Independent review requests are owner-only human operations; an agent may never request a review of any delivery',
    );
  }
}

type DeliveryRow = typeof deliveries.$inferSelect;
type ArtifactRow = typeof deliveryArtifacts.$inferSelect;
type RunRow = typeof agentRuns.$inferSelect;

/**
 * The immutable revision digest binding a review to one exact
 * delivered revision: delivery identity and scope version, the
 * implementer run/agent/token, every check, and every artifact
 * (role, kind, value, repository, bound PR and claimed head SHA with
 * case normalized). Any changed head, edited evidence, or replacement
 * delivery produces a different digest and can never reuse the
 * recorded verdict.
 */
export function computeRevisionDigest(args: {
  delivery: Pick<DeliveryRow, 'id' | 'orderId' | 'runId' | 'scopeVersion' | 'summary' | 'checks'>;
  run: Pick<RunRow, 'id' | 'agentId' | 'ownerTokenId'>;
  artifacts: Array<
    Pick<ArtifactRow, 'role' | 'kind' | 'value' | 'repositoryId' | 'pullRequestId' | 'headSha'>
  >;
}): string {
  const checks = [...args.delivery.checks]
    .map((check) => ({
      criterionId: check.criterionId,
      result: check.result,
      evidence: check.evidence,
    }))
    .sort((a, b) => a.criterionId.localeCompare(b.criterionId));
  const artifacts = [...args.artifacts]
    .map((artifact) => ({
      role: artifact.role,
      kind: artifact.kind,
      value: artifact.value,
      repositoryId: artifact.repositoryId,
      pullRequestId: artifact.pullRequestId,
      headSha: artifact.headSha?.trim().toLowerCase() ?? null,
    }))
    .sort((a, b) => a.role.localeCompare(b.role));
  const canonical = JSON.stringify({
    deliveryId: args.delivery.id,
    orderId: args.delivery.orderId,
    runId: args.run.id,
    implementerAgentId: args.run.agentId,
    implementerTokenId: args.run.ownerTokenId,
    scopeVersion: args.delivery.scopeVersion,
    summary: args.delivery.summary,
    checks,
    artifacts,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Parse and validate the JSON value of a review delivery's `verdict`
 * artifact. Any failure is `INVALID_RESULT`: the run stays live, no
 * delivery is recorded, and the reviewer may correct and resubmit.
 * Findings must reference criteria of the reviewed scope.
 */
export function parseReviewVerdictArtifactValue(
  value: string,
  criteriaIds: ReadonlySet<string>,
): ReviewVerdictDocument {
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    throw invalidResult(
      'Verdict artifact value is not valid JSON; a review delivery must carry one JSON verdict document',
    );
  }
  const parsed = reviewVerdictDocumentSchema.safeParse(raw);
  if (!parsed.success) throw invalidResult(firstIssueMessage(parsed.error));
  for (const finding of parsed.data.findings) {
    if (finding.criterionId !== undefined && !criteriaIds.has(finding.criterionId)) {
      throw invalidResult(
        `Finding references unknown criterion "${finding.criterionId}" outside the reviewed scope`,
      );
    }
  }
  return parsed.data;
}

export interface ReviewGateState {
  blockedReason: string | null;
  record: ReviewRequestRow | null;
  currentDigest: string | null;
  validPass: boolean;
}

/**
 * The independent-review gate for one submitted delivery, evaluated
 * from the stored request rows against the CURRENT revision digest
 * (recomputed from the delivery, its run and its artifacts every
 * time, so a changed head invalidates derivedly even before any row
 * is rewritten). A valid pass requires a decided pass verdict by a
 * different agent and token than the implementer on a fresh run.
 * Returns null reason only on a valid pass (or when no review is
 * required/requested for a manual-only delivery).
 */
export async function loadReviewGateState(
  executor: Executor,
  args: {
    order: Pick<typeof workOrders.$inferSelect, 'id' | 'kind' | 'snapshot'>;
    delivery:
      | (Pick<DeliveryRow, 'id' | 'orderId' | 'runId' | 'scopeVersion' | 'summary' | 'checks'> & {
          artifacts?: ArtifactRow[];
        })
      | null;
    artifacts?: ArtifactRow[];
  },
): Promise<ReviewGateState> {
  const snapshotRequires = args.order.snapshot.requiresIndependentReview === true;
  const delivery = args.delivery;
  if (delivery === null || args.order.kind === 'review') {
    return {
      blockedReason: snapshotRequires && delivery !== null ? INDEPENDENT_REVIEW_REQUIRED : null,
      record: null,
      currentDigest: null,
      validPass: false,
    };
  }
  const artifacts =
    args.artifacts ??
    delivery.artifacts ??
    (await executor
      .select()
      .from(deliveryArtifacts)
      .where(eq(deliveryArtifacts.deliveryId, delivery.id))
      .orderBy(asc(deliveryArtifacts.id)));
  const rows = await executor
    .select()
    .from(reviewRequests)
    .where(eq(reviewRequests.deliveryId, delivery.id))
    .orderBy(desc(reviewRequests.id));
  const [run] = await executor
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, delivery.runId))
    .limit(1);
  if (!run) {
    return {
      blockedReason: snapshotRequires ? INDEPENDENT_REVIEW_REQUIRED : null,
      record: rows[0] ?? null,
      currentDigest: null,
      validPass: false,
    };
  }
  const currentDigest = computeRevisionDigest({ delivery, run, artifacts });
  const current = rows.find((row) => row.revisionDigest === currentDigest) ?? null;
  const validPass =
    current !== null &&
    current.state === 'decided' &&
    current.verdict === 'pass' &&
    current.reviewerAgentId !== null &&
    current.reviewerAgentId !== run.agentId &&
    current.reviewerTokenId !== null &&
    current.reviewerTokenId !== run.ownerTokenId &&
    current.reviewerRunId !== null &&
    current.reviewerRunId !== run.id;
  if (validPass) {
    return { blockedReason: null, record: current, currentDigest, validPass: true };
  }
  const stalePass = rows.some(
    (row) =>
      row.id !== current?.id &&
      row.state === 'decided' &&
      row.verdict === 'pass' &&
      row.revisionDigest !== currentDigest,
  );
  if (stalePass) {
    return {
      blockedReason: INDEPENDENT_REVIEW_STALE,
      record: current ?? rows[0] ?? null,
      currentDigest,
      validPass: false,
    };
  }
  if (current?.state === 'invalidated') {
    return {
      blockedReason: INDEPENDENT_REVIEW_STALE,
      record: current,
      currentDigest,
      validPass: false,
    };
  }
  if (snapshotRequires) {
    return {
      blockedReason: INDEPENDENT_REVIEW_REQUIRED,
      record: current ?? rows[0] ?? null,
      currentDigest,
      validPass: false,
    };
  }
  if (current !== null && (current.state === 'pending' || current.state === 'decided')) {
    return {
      blockedReason: INDEPENDENT_REVIEW_REQUIRED,
      record: current,
      currentDigest,
      validPass: false,
    };
  }
  return {
    blockedReason: null,
    record: current ?? rows[0] ?? null,
    currentDigest,
    validPass: false,
  };
}

/**
 * Whether any currently registered, enabled, token-live agent could
 * acquire the review order: different agent and token than the
 * implementer, project/repository allowlists covering the review,
 * a factory role that can take `review` work, and a strict profile
 * match including the `review` allowed kind (read-only review
 * capability). Never lowers policy to answer.
 */
export async function hasEligibleReviewer(
  executor: Executor,
  args: {
    projectId: number;
    allowedRepositoryIds: readonly number[];
    modelPolicy: ModelPolicy | undefined;
    implementerAgentId: number;
    implementerTokenId: number;
  },
): Promise<boolean> {
  const rows = await executor
    .select({ agent: agents, revokedAt: apiTokens.revokedAt })
    .from(agents)
    .innerJoin(apiTokens, eq(apiTokens.id, agents.tokenId));
  return rows.some(({ agent, revokedAt }) => {
    if (!agent.enabled || revokedAt !== null) return false;
    if (agent.id === args.implementerAgentId || agent.tokenId === args.implementerTokenId) {
      return false;
    }
    if (!agent.allowedProjectIds.includes(args.projectId)) return false;
    if (!args.allowedRepositoryIds.every((id) => agent.allowedRepositoryIds.includes(id))) {
      return false;
    }
    if (!factoryRoleAllowsKind(agent.factoryRole, 'review')) return false;
    return agentMatchesModelPolicy(args.modelPolicy, agent.modelProfile, 'review');
  });
}

function truncate(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`;
}

/**
 * The bounded evidence handed to the reviewer (5B context): approved
 * scope and criteria, the delivery summary and checks, exact
 * repository/commit references and artifact values (each bounded),
 * and the revision digest. Never the implementer's private session —
 * handoffs, progress notes and transcripts are not read here.
 */
export function buildEvidenceDescription(args: {
  sourceIssue: typeof issues.$inferSelect;
  snapshot: WorkOrderSnapshot;
  delivery: DeliveryRow;
  run: RunRow;
  artifacts: ArtifactRow[];
  digest: string;
}): string {
  const blocks = [
    `Independent review of ${args.sourceIssue.key} (${args.sourceIssue.title}) delivery #${String(args.delivery.id)}.`,
    `Revision digest (sha256): ${args.digest}`,
    `Implementer: agent ${String(args.run.agentId)}, run ${String(args.run.id)}. The implementer's private session is not included; review only the references below.`,
    '## Objective',
    quoteBlock(args.snapshot.objective),
    '## Criteria',
    args.snapshot.criteria.map((c) => listItem(`[${c.id}] ${c.text}`)).join('\n'),
    '## Delivery summary',
    quoteBlock(truncate(args.delivery.summary, 1000)),
    '## Delivery checks',
    args.delivery.checks
      .map((check) => listItem(`${check.criterionId}: ${check.result} — ${truncate(check.evidence, 300)}`))
      .join('\n'),
    '## Delivered artifacts (exact references)',
    args.artifacts
      .map((artifact) =>
        listItem(
          `${artifact.role} (${artifact.kind}) repository: ${artifact.repositoryId ?? 'none'}` +
            `${artifact.headSha ? ` head_sha: ${artifact.headSha}` : ''} value: ${truncate(artifact.value, 800)}`,
        ),
      )
      .join('\n'),
    '## Verdict',
    'Record exactly one verdict (pass | changes_requested | inconclusive) with findings referencing criteria and paths. This review is read-only: do not modify code, the delivery, or the source order.',
  ];
  const joined = blocks.filter((block) => block !== '').join('\n\n');
  return joined.length <= MAX_EVIDENCE_CHARS ? joined : `${joined.slice(0, MAX_EVIDENCE_CHARS)}…`;
}

function baseCommitsFromArtifacts(
  artifacts: ArtifactRow[],
): WorkOrderSnapshot['initialBaseCommits'] {
  const byRepository = new Map<number, string>();
  for (const artifact of artifacts) {
    if (artifact.repositoryId === null || byRepository.has(artifact.repositoryId)) continue;
    const sha =
      artifact.kind === 'pr'
        ? artifact.headSha?.trim() ?? ''
        : artifact.kind === 'commit'
          ? artifact.value.trim()
          : '';
    if (HEAD_SHA_PATTERN.test(sha)) byRepository.set(artifact.repositoryId, sha);
  }
  return [...byRepository.entries()].map(([repositoryId, commitSha]) => ({
    repositoryId,
    commitSha,
  }));
}

export function createReviewsService(
  db: Db,
  deps?: ReviewsServiceDeps,
): ReviewsService {
  const now = deps?.now ?? (() => new Date());

  async function toRecord(
    executor: Pick<Db, 'select'>,
    row: ReviewRequestRow,
  ): Promise<ReviewRecord> {
    const [source] = await executor
      .select({ key: issues.key })
      .from(issues)
      .where(eq(issues.id, row.sourceIssueId))
      .limit(1);
    const [review] = await executor
      .select({ key: issues.key })
      .from(issues)
      .where(eq(issues.id, row.reviewIssueId))
      .limit(1);
    return { ...row, sourceKey: source?.key ?? '', reviewKey: review?.key ?? '' };
  }

  async function loadRecordByRef(
    executor: ReceiptExecutor,
    resultRef: string,
  ): Promise<ReviewRecord> {
    const match = /^review_request:([1-9][0-9]*)$/.exec(resultRef);
    if (!match) {
      throw new ApiError(409, `Recorded result "${resultRef}" is not a review request reference`);
    }
    const [row] = await executor
      .select()
      .from(reviewRequests)
      .where(eq(reviewRequests.id, Number(match[1])))
      .limit(1);
    if (!row) throw new ApiError(409, 'Recorded review request no longer exists');
    return toRecord(executor, row);
  }

  /**
   * Resolve the strict snapshot policy for the new review order.
   * When the source snapshot carries a resolvable exact/inherit
   * policy, that policy is authoritative: an explicitly supplied
   * policy is accepted only when it resolves to the SAME full tuple,
   * otherwise 409 — a review never substitutes a different profile
   * for the source's (Fix D I5). Explicit selection is allowed only
   * when the source has no resolvable strict policy (allowed/none),
   * where it is resolved through the same approval gate as any
   * review approval. Without an explicit policy the project's
   * owner-configured `reviewModelPolicy` (exact only) wins when set: it
   * is resolved through the same approval gate and is NOT compared to
   * the source policy, because the owner chose the reviewer profile
   * explicitly (e.g. Grok implements, Claude reviews) — it is never a
   * silent substitution, and it also lets allowed/none sources be
   * reviewed. With no `reviewModelPolicy` the source tuple is reused
   * verbatim; allowed/none sources refuse as a manual requirement —
   * never lowered.
   */
  async function resolveReviewPolicy(
    tx: Executor,
    args: {
      projectId: number;
      sourceIssueKey: string;
      sourceSnapshot: WorkOrderSnapshot;
      explicit: ModelPolicy | undefined;
    },
  ): Promise<ModelPolicy> {
    const source = args.sourceSnapshot.modelPolicy;
    const sourceParsed =
      source?.mode === 'inherit' || source?.mode === 'exact'
        ? modelPolicySchema.safeParse(source)
        : null;
    const sourceStrict =
      sourceParsed !== null && sourceParsed.success ? sourceParsed.data : undefined;
    if (args.explicit !== undefined) {
      const parsed = modelPolicySchema.safeParse(args.explicit);
      if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
      const stub: WorkOrderSnapshot = {
        ...args.sourceSnapshot,
        modelPolicy: parsed.data,
        cycleLimits: undefined,
      };
      const resolved = await resolveModelPolicyForApproval(tx, {
        issueKey: args.sourceIssueKey,
        parentId: null,
        kind: 'review',
        snapshot: stub,
      });
      if (resolved === undefined) {
        throw new ApiError(409, 'Review order requires an explicit strict model policy');
      }
      if (sourceStrict !== undefined) {
        let sourceResolved: ModelPolicy = sourceStrict;
        try {
          const r = await resolveModelPolicyForApproval(tx, {
            issueKey: args.sourceIssueKey,
            parentId: null,
            kind: 'review',
            snapshot: { ...args.sourceSnapshot, modelPolicy: sourceStrict, cycleLimits: undefined },
          });
          if (r !== undefined) sourceResolved = r;
        } catch {
          // Unresolvable source tuple (no registration defines it):
          // keep the verbatim snapshot policy — the equality check
          // below then refuses any explicit policy that cannot be
          // proven identical to it.
        }
        if (!modelPoliciesEqual(sourceResolved, resolved)) {
          throw new ApiError(
            409,
            `Explicit review model policy does not equal the approved source policy for ${args.sourceIssueKey}: an independent review runs under the same exact profile as its source, and a different profile is never substituted — omit the explicit policy to reuse the source policy`,
          );
        }
        return sourceResolved;
      }
      return resolved;
    }
    const [profile] = await tx
      .select({ reviewModelPolicy: projectFactoryProfiles.reviewModelPolicy })
      .from(projectFactoryProfiles)
      .where(eq(projectFactoryProfiles.projectId, args.projectId))
      .limit(1);
    if (profile?.reviewModelPolicy) {
      const configured = modelPolicySchema.safeParse(profile.reviewModelPolicy);
      if (!configured.success || configured.data.mode !== 'exact') {
        throw new ApiError(
          409,
          `The project's review model policy for ${args.sourceIssueKey} is not a valid exact profile; fix it in the factory settings`,
        );
      }
      const resolved = await resolveModelPolicyForApproval(tx, {
        issueKey: args.sourceIssueKey,
        parentId: null,
        kind: 'review',
        snapshot: {
          ...args.sourceSnapshot,
          modelPolicy: configured.data,
          cycleLimits: undefined,
        },
      });
      if (resolved === undefined) {
        throw new ApiError(409, 'Review order requires an explicit strict model policy');
      }
      return resolved;
    }
    if (sourceStrict !== undefined) return sourceStrict;
    throw new ApiError(
      409,
      `Delivery ${args.sourceIssueKey} requires an independent review but its approved scope carries no exact or inherited model profile to reuse (found ${source?.mode ?? 'no model policy'}): independent review is a manual requirement until an explicit exact/inherit modelPolicy is supplied with the review request — the policy is never lowered to an allowed list or a different profile`,
      'INVALID_RESULT',
    );
  }

  interface LockedDeliveryContext {
    ctx: Awaited<ReturnType<typeof lockWorkOrderContext>>;
    delivery: DeliveryRow;
    run: RunRow;
    artifacts: ArtifactRow[];
    digest: string;
    existing: ReviewRequestRow | null;
  }

  /**
   * Lock project → source issue → source order, then the delivery,
   * and validate everything creation depends on. Shared by the owner
   * request and the preapproved path so both bind identically.
   */
  async function lockDeliveryContext(
    tx: Executor,
    deliveryId: number,
  ): Promise<LockedDeliveryContext> {
    const [peek] = await tx
      .select({ orderId: deliveries.orderId })
      .from(deliveries)
      .where(eq(deliveries.id, deliveryId))
      .limit(1);
    if (!peek) throw new ApiError(404, `Delivery ${deliveryId} not found`);
    const ctx = await lockWorkOrderContext(tx, peek.orderId);
    const { issue, order, project } = ctx;
    if (project.executionMode === 'legacy') {
      throw new ApiError(
        409,
        `Project ${project.keyPrefix} uses legacy execution; independent review requires a managed project`,
      );
    }
    if (order.kind === 'review') {
      throw new ApiError(
        409,
        'Review of a review is forbidden: a review verdict is a fact about the source delivery, never itself independently reviewed',
      );
    }
    if (order.kind === 'refine') {
      throw new ApiError(
        409,
        'A refinement proposal is not implementation evidence and cannot be independently reviewed; preview, apply or reject the proposal instead',
      );
    }
    if (order.kind === 'qa' || isStepKind(issue.kind)) {
      throw new ApiError(
        409,
        `Issue ${issue.key} is a review or QA step; a step delivery cannot be independently reviewed`,
      );
    }
    if (order.state !== 'submitted') {
      throw new ApiError(
        409,
        `Work order ${order.id} is ${order.state}; only a submitted delivery can be independently reviewed (a superseded or cancelled delivery is stale)`,
      );
    }
    if (issue.status !== 'review') {
      throw new ApiError(
        409,
        `Issue ${issue.key} is ${issue.status}, not review; its delivery can no longer be independently reviewed`,
      );
    }
    if (order.scopeVersion !== issue.scopeVersion) {
      throw new ApiError(
        409,
        `Stale scope for ${issue.key}: order approved at ${order.scopeVersion}, current scope is ${issue.scopeVersion}; re-read the issue before requesting a review`,
      );
    }
    // Review-of-review guard, scoped to this order (Fix H): a
    // historical binding for this issue blocks only when it concerns
    // THIS source order, or when its review order is still live. A
    // stale binding from a previous source order whose review order
    // already ended — the issue since reused for replacement work
    // (Fix F) — must not block reviewing the replacement delivery.
    // Actual review orders are already rejected by the kind guard
    // above, so this stays a defense for the binding itself.
    const bindingsForIssue = await tx
      .select({
        sourceOrderId: reviewRequests.sourceOrderId,
        reviewOrderId: reviewRequests.reviewOrderId,
      })
      .from(reviewRequests)
      .where(eq(reviewRequests.reviewIssueId, issue.id));
    let reviewOfThis = bindingsForIssue.some((binding) => binding.sourceOrderId === order.id);
    if (!reviewOfThis) {
      const boundReviewOrderIds = bindingsForIssue.flatMap((binding) =>
        binding.reviewOrderId === null ? [] : [binding.reviewOrderId],
      );
      if (boundReviewOrderIds.length > 0) {
        const boundReviewOrders = await tx
          .select({ state: workOrders.state })
          .from(workOrders)
          .where(inArray(workOrders.id, boundReviewOrderIds));
        reviewOfThis = boundReviewOrders.some(
          (bound) => !['accepted', 'superseded', 'cancelled'].includes(bound.state),
        );
      }
    }
    if (reviewOfThis) {
      throw new ApiError(
        409,
        'Review of a review is forbidden: this issue is itself a distinct review issue for another delivery',
      );
    }

    const [delivery] = await tx
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, deliveryId))
      .for('update')
      .limit(1);
    if (!delivery || delivery.orderId !== order.id) {
      throw new ApiError(
        409,
        `Delivery ${deliveryId} is not the current delivery of work order ${order.id}; re-read the issue before requesting a review`,
      );
    }
    if (delivery.scopeVersion !== order.scopeVersion) {
      throw new ApiError(
        409,
        `Delivery ${deliveryId} was submitted against scope version ${delivery.scopeVersion}, not the approved ${order.scopeVersion}; the revision is stale`,
      );
    }
    const [run] = await tx
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, delivery.runId))
      .limit(1);
    if (!run) throw new ApiError(409, `Delivery ${deliveryId} has no recorded implementer run`);
    const artifacts = await tx
      .select()
      .from(deliveryArtifacts)
      .where(eq(deliveryArtifacts.deliveryId, delivery.id))
      .orderBy(asc(deliveryArtifacts.id));
    const digest = computeRevisionDigest({ delivery, run, artifacts });
    const [existing] = await tx
      .select()
      .from(reviewRequests)
      .where(
        and(
          eq(reviewRequests.deliveryId, delivery.id),
          eq(reviewRequests.revisionDigest, digest),
        ),
      )
      .limit(1);
    return { ctx, delivery, run, artifacts, digest, existing: existing ?? null };
  }

  /**
   * Create (or reopen after cancellation/invalidation) the review
   * issue, its `related_to` link, the review order and the request
   * row, inside the caller transaction whose project/source locks
   * serialize racing requests. The binding columns never change on
   * reopen; only the review issue/order pointers and lifecycle state.
   */
  async function createBindingTx(
    tx: Executor,
    args: LockedDeliveryContext & {
      authorization: ReviewRequestRow['authorization'];
      modelPolicy: ModelPolicy;
      actorKind: 'user' | 'system';
    },
  ): Promise<ReviewRecord> {
    const { ctx, delivery, run, artifacts, digest, existing } = args;
    const { issue, order, project } = ctx;
    if (issue.kind !== 'task') {
      throw new ApiError(
        409,
        `Issue ${issue.key} is not a task; a review step can only be created for a task`,
      );
    }
    const snapshot = order.snapshot;
    const at = now();

    const descriptionMd = buildEvidenceDescription({
      sourceIssue: issue,
      snapshot,
      delivery,
      run,
      artifacts,
      digest,
    });
    const reviewKey = await allocateStepKeyTx(tx, issue, 'review_step');
    const reviewIssue = await insertIssueTx(
      tx,
      {
        projectId: issue.projectId,
        title: truncate(`Independent review of ${issue.key} delivery #${String(delivery.id)}`, 200),
        descriptionMd,
        acceptanceCriteriaMd: snapshot.criteria
          .map((c) => `- [${c.id}] ${c.text}`)
          .join('\n'),
        repositoryIds: [...snapshot.allowedRepositoryIds],
        parent: null,
        // Keep the review issue on the source approval's start mode so a
        // later factory-profile default cannot rewrite it.
        startMode: snapshot.startMode,
        step: { kind: 'review_step', sourceIssueId: issue.id, key: reviewKey },
      },
      undefined,
      args.actorKind,
    );
    const [lowId, highId] = [issue.id, reviewIssue.id].sort((a, b) => a - b);
    await insertIssueLinkTx(tx, { sourceId: lowId, targetId: highId, kind: 'related_to' });

    const pinnedGuidance = await loadLatestGuidance(tx, project.id);
    const reviewSnapshot: WorkOrderSnapshot = {
      objective: `Independently review ${issue.key} delivery #${String(delivery.id)} against its approved criteria`,
      description: `Read-only independent review of ${issue.key} delivery #${String(delivery.id)} (revision ${digest.slice(0, 12)}…). Evidence, exact repository/commit references and the delivery summary are in the issue description; the implementer's private session is not included. Record one verdict document; a pass meets only the independent-review gate and never accepts the source.`,
      criteria: snapshot.criteria.map((c) => ({ ...c })),
      allowedRepositoryIds: [...snapshot.allowedRepositoryIds],
      requiredCapabilities: [],
      requiredArtifactRoles: [{ role: REVIEW_VERDICT_ARTIFACT_ROLE, kind: 'report' }],
      requiresHumanReview: false,
      requiresIndependentReview: false,
      maxAttempts: Math.min(Math.max(snapshot.maxAttempts ?? 3, 1), 3),
      initialBaseCommits: baseCommitsFromArtifacts(artifacts),
      exclusions: [
        'Read-only review: do not modify code, branches, pull requests, the reviewed delivery, or the source order.',
      ],
      modelPolicy: args.modelPolicy,
      onPrMerged: project.onPrMerged,
      projectGuidanceRevision: pinnedGuidance?.revision ?? null,
      projectGuidanceBodyMd: pinnedGuidance?.bodyMd ?? '',
      // Live review work must keep the source approval's factory pin,
      // role skills, start mode, and cycle cap — a later profile edit
      // must not change an in-flight review.
      skillPin: snapshot.skillPin,
      startMode: snapshot.startMode,
      factoryCycleCap: snapshot.factoryCycleCap,
      roleSkillIds: snapshot.roleSkillIds,
      alwaysOnRulePath: snapshot.alwaysOnRulePath,
    };

    const repoRows =
      reviewSnapshot.allowedRepositoryIds.length > 0
        ? await tx
            .select({
              id: repositories.id,
              slug: repositories.slug,
              folderHint: repositories.folderHint,
              defaultBranch: repositories.defaultBranch,
            })
            .from(repositories)
            .where(inArray(repositories.id, reviewSnapshot.allowedRepositoryIds))
        : [];
    const linesBytes = repositoryLinesBytes(repoRows, reviewSnapshot);
    assertSnapshotFitsBudget({
      snapshot: reviewSnapshot,
      issueKey: reviewIssue.key,
      issueTitle: reviewIssue.title,
      repositoryLinesBytes: linesBytes,
      kind: 'review',
    });

    // Inserted unparsed by design: the review snapshot derives from the
    // source order's already-validated snapshot — criteria copied as-is
    // (≤32 by the capped approval schema; a legacy oversized source keeps
    // its count and still fail-closes at submission), artifact roles
    // replaced by the single verdict role, repos ⊆ allowed set — so it
    // satisfies the stored-snapshot invariants without a re-parse.
    const [reviewOrder] = await tx
      .insert(workOrders)
      .values({
        issueId: reviewIssue.id,
        state: 'queued',
        kind: 'review',
        scopeVersion: reviewIssue.scopeVersion,
        snapshot: reviewSnapshot,
        approvedAt: at,
      })
      .returning();
    await insertWorkEvent(tx, {
      issueId: reviewIssue.id,
      orderId: reviewOrder!.id,
      kind: 'review_requested',
      at,
      actorKind: args.actorKind === 'user' ? 'user' : 'system',
      reason: args.authorization,
      toState: 'queued',
    });

    let row: ReviewRequestRow;
    if (existing !== null) {
      const [updated] = await tx
        .update(reviewRequests)
        .set({
          reviewIssueId: reviewIssue.id,
          reviewOrderId: reviewOrder!.id,
          state: 'pending',
          verdict: null,
          summary: null,
          findings: [],
          reviewerAgentId: null,
          reviewerTokenId: null,
          reviewerRunId: null,
          authorization: args.authorization,
          decidedAt: null,
        })
        .where(eq(reviewRequests.id, existing.id))
        .returning();
      row = updated!;
    } else {
      const [inserted] = await tx
        .insert(reviewRequests)
        .values({
          deliveryId: delivery.id,
          revisionDigest: digest,
          sourceIssueId: issue.id,
          sourceOrderId: order.id,
          reviewIssueId: reviewIssue.id,
          reviewOrderId: reviewOrder!.id,
          implementerAgentId: run.agentId,
          implementerTokenId: run.ownerTokenId,
          state: 'pending',
          findings: [],
          authorization: args.authorization,
        })
        .returning();
      row = inserted!;
    }

    await transitionIssue(tx, reviewIssue, {
      actor: { kind: args.actorKind === 'user' ? 'user' : null },
      cause: 'work_order',
      toStatus: 'todo',
      toAssigneeKind: 'agent',
      at,
      statusPayloadExtra: {
        workOrderId: reviewOrder!.id,
        reviewRequestId: row.id,
        independentReviewRequested: true,
      },
    });

    // The request is a context-visible fact on the source timeline.
    await bumpContext(tx, issue.id);
    await tx.insert(comments).values({
      issueId: issue.id,
      authorKind: args.actorKind,
      bodyMd: `Independent review requested for delivery #${String(delivery.id)} (${reviewIssue.key}, revision ${digest.slice(0, 12)}…). The reviewer must be a different agent than the implementer; a verdict records a fact and never accepts this delivery.`,
    });
    return toRecord(tx, row);
  }

  async function requestReview(
    deliveryId: number,
    ownerKey: string,
    requestId: string,
    input: RequestReviewInput = {},
  ): Promise<ReviewRecord> {
    assertHumanOwner(ownerKey);
    if (!Number.isInteger(deliveryId) || deliveryId < 1) {
      throw new ApiError(400, 'Delivery id must be a positive integer', 'INVALID_RESULT');
    }
    let explicitPolicy: ModelPolicy | undefined;
    if (input.modelPolicy !== undefined) {
      const parsed = modelPolicySchema.safeParse(input.modelPolicy);
      if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
      explicitPolicy = parsed.data;
    }

    const outcome = await withReceipt<ReviewRecord>(
      db,
      {
        ownerKey,
        operation: 'request_review',
        requestId,
        input: { deliveryId, modelPolicy: explicitPolicy ?? null },
      },
      async (tx) => {
        const locked = await lockDeliveryContext(tx, deliveryId);
        const { existing, ctx } = locked;
        if (
          existing !== null &&
          (existing.state === 'pending' || existing.state === 'decided')
        ) {
          throw new ApiError(
            409,
            `Delivery ${deliveryId} already has an independent review request (${existing.state}${existing.verdict ? `, verdict ${existing.verdict}` : ''}); a second live review for the same revision is refused`,
          );
        }
        const modelPolicy = await resolveReviewPolicy(tx, {
          projectId: ctx.issue.projectId,
          sourceIssueKey: ctx.issue.key,
          sourceSnapshot: ctx.order.snapshot,
          explicit: explicitPolicy,
        });
        const authorization =
          ctx.order.snapshot.requiresIndependentReview === true
            ? ('preapproved' as const)
            : ('owner_at_review' as const);
        const record = await createBindingTx(tx, {
          ...locked,
          authorization,
          modelPolicy,
          actorKind: 'user',
        });
        return { resultRef: `review_request:${record.id}`, value: record };
      },
      loadRecordByRef,
    );
    return outcome.value;
  }

  async function createForPreapprovedDelivery(
    deliveryId: number,
  ): Promise<ReviewRecord | null> {
    return db.transaction(async (tx) => {
      const locked = await lockDeliveryContext(tx, deliveryId);
      const { existing, ctx } = locked;
      if (existing !== null && (existing.state === 'pending' || existing.state === 'decided')) {
        return toRecord(tx, existing);
      }
      if (ctx.order.snapshot.requiresIndependentReview !== true) return null;
      const modelPolicy = await resolveReviewPolicy(tx, {
        projectId: ctx.issue.projectId,
        sourceIssueKey: ctx.issue.key,
        sourceSnapshot: ctx.order.snapshot,
        explicit: undefined,
      });
      return createBindingTx(tx, {
        ...locked,
        authorization: 'preapproved',
        modelPolicy,
        actorKind: 'system',
      });
    });
  }

  async function cancelReview(
    reviewRequestId: number,
    ownerKey: string,
    requestId: string,
  ): Promise<ReviewRecord> {
    assertHumanOwner(ownerKey);
    if (!Number.isInteger(reviewRequestId) || reviewRequestId < 1) {
      throw new ApiError(400, 'Review request id must be a positive integer', 'INVALID_RESULT');
    }
    const outcome = await withReceipt<ReviewRecord>(
      db,
      {
        ownerKey,
        operation: 'cancel_review',
        requestId,
        input: { reviewRequestId },
      },
      async (tx) => {
        const [peek] = await tx
          .select({ sourceOrderId: reviewRequests.sourceOrderId })
          .from(reviewRequests)
          .where(eq(reviewRequests.id, reviewRequestId))
          .limit(1);
        if (!peek) throw new ApiError(404, `Review request ${reviewRequestId} not found`);
        const ctx = await lockWorkOrderContext(tx, peek.sourceOrderId);
        const [row] = await tx
          .select()
          .from(reviewRequests)
          .where(eq(reviewRequests.id, reviewRequestId))
          .for('update')
          .limit(1);
        if (!row) throw new ApiError(404, `Review request ${reviewRequestId} not found`);
        if (row.state === 'cancelled') {
          throw new ApiError(409, `Review request ${reviewRequestId} is already cancelled`);
        }
        // A passing verdict stands unless it is derived-stale (the
        // reviewed revision digest no longer matches the delivery).
        if (row.state === 'decided' && row.verdict === 'pass') {
          const [delivery] = await tx
            .select()
            .from(deliveries)
            .where(eq(deliveries.id, row.deliveryId))
            .limit(1);
          const [sourceRun] = delivery
            ? await tx.select().from(agentRuns).where(eq(agentRuns.id, delivery.runId)).limit(1)
            : [];
          const artifacts = delivery
            ? await tx
                .select()
                .from(deliveryArtifacts)
                .where(eq(deliveryArtifacts.deliveryId, delivery.id))
                .orderBy(asc(deliveryArtifacts.id))
            : [];
          const derivedStale =
            !delivery ||
            !sourceRun ||
            computeRevisionDigest({ delivery, run: sourceRun, artifacts }) !== row.revisionDigest;
          if (!derivedStale) {
            throw new ApiError(
              409,
              `Review request ${reviewRequestId} already decided pass for the current revision; it cannot be cancelled`,
            );
          }
        }

        const at = now();
        const reviewIssue = await lockIssueRow(tx, row.reviewIssueId);
        // Fix I ownership: this cancellation may move the review
        // issue only when it ends the review order itself below. An
        // already-ended review order relinquished the issue when it
        // ended (repurposed, replaced, or reopened since); the
        // request still cancels, but the issue status is untouched.
        // One-live-order uniqueness subsumes the former live- and
        // accepted-replacement guards (Fixes F and H) here too.
        let endsOrderNow = false;
        if (row.reviewOrderId !== null) {
          const [reviewOrder] = await tx
            .select()
            .from(workOrders)
            .where(eq(workOrders.id, row.reviewOrderId))
            .for('update')
            .limit(1);
          if (reviewOrder && !['accepted', 'superseded', 'cancelled'].includes(reviewOrder.state)) {
            endsOrderNow = true;
            // Shared termination semantics (Fix D I9): running AND
            // waiting_answer runs end, and only OPEN questions
            // withdraw — answered Q&A history is preserved.
            await endLiveWorkTx(
              tx,
              { id: reviewOrder.id, issueId: reviewOrder.issueId },
              at,
              'user',
              'review_cancelled',
            );
            const endState = reviewOrder.state === 'submitted' ? 'superseded' : 'cancelled';
            await tx
              .update(workOrders)
              .set({ state: endState, endedAt: at, retryAt: null, holdReason: null })
              .where(eq(workOrders.id, reviewOrder.id));
            await insertWorkEvent(tx, {
              issueId: reviewIssue.id,
              orderId: reviewOrder.id,
              kind: reviewOrder.state === 'submitted' ? 'order_superseded' : 'order_cancelled',
              at,
              actorKind: 'user',
              reason: 'review_cancelled',
              fromState: reviewOrder.state,
              toState: endState,
            });
          }
        }
        const [cancelled] = await tx
          .update(reviewRequests)
          .set({ state: 'cancelled' })
          .where(eq(reviewRequests.id, reviewRequestId))
          .returning();
        if (endsOrderNow) {
          await transitionIssue(tx, reviewIssue, {
            actor: { kind: 'user' },
            cause: 'work_order',
            toStatus: 'cancelled',
            at,
            statusPayloadExtra: { reviewRequestId, reviewCancelled: true },
          });
        }
        await bumpContext(tx, ctx.issue.id);
        await tx.insert(comments).values({
          issueId: ctx.issue.id,
          authorKind: 'user',
          bodyMd: `Independent review request #${String(reviewRequestId)} (${reviewIssue.key}) was cancelled by the owner. ${ctx.order.snapshot.requiresIndependentReview === true ? 'The snapshotted independent-review requirement remains until a passing verdict on the current revision.' : 'Ordinary acceptance rules apply again.'}`,
        });
        return { resultRef: `review_request:${reviewRequestId}`, value: await toRecord(tx, cancelled!) };
      },
      loadRecordByRef,
    );
    return outcome.value;
  }

  async function listForIssue(
    issueId: number,
    ownerKey: string,
  ): Promise<ReviewRecord[]> {
    assertHumanOwner(ownerKey);
    const [issue] = await db.select({ id: issues.id }).from(issues).where(eq(issues.id, issueId)).limit(1);
    if (!issue) throw new ApiError(404, `Issue ${issueId} not found`);
    const rows = await db
      .select()
      .from(reviewRequests)
      .where(eq(reviewRequests.sourceIssueId, issueId))
      .orderBy(desc(reviewRequests.id));
    const records: ReviewRecord[] = [];
    for (const row of rows) records.push(await toRecord(db, row));
    return records;
  }

  return { requestReview, cancelReview, listForIssue, createForPreapprovedDelivery };
}

interface ReviewBindingContext {
  row: ReviewRequestRow;
  sourceIssue: typeof issues.$inferSelect;
  sourceOrder: typeof workOrders.$inferSelect;
  sourceDelivery: DeliveryRow;
  sourceRun: RunRow;
  sourceArtifacts: ArtifactRow[];
}

async function loadBindingForReviewOrder(
  executor: Executor,
  reviewOrderId: number,
): Promise<ReviewBindingContext> {
  const [row] = await executor
    .select()
    .from(reviewRequests)
    .where(eq(reviewRequests.reviewOrderId, reviewOrderId))
    .for('update')
    .limit(1);
  if (!row) {
    throw new ApiError(
      409,
      `Work order ${reviewOrderId} is not bound to an independent review request; a verdict can only be recorded for a requested review`,
    );
  }
  const [sourceOrder] = await executor
    .select()
    .from(workOrders)
    .where(eq(workOrders.id, row.sourceOrderId))
    .limit(1);
  const [sourceIssue] = await executor
    .select()
    .from(issues)
    .where(eq(issues.id, row.sourceIssueId))
    .limit(1);
  const [sourceDelivery] = await executor
    .select()
    .from(deliveries)
    .where(eq(deliveries.id, row.deliveryId))
    .limit(1);
  if (!sourceOrder || !sourceIssue || !sourceDelivery) {
    throw new ApiError(409, 'The reviewed delivery no longer exists; the review is stale');
  }
  const [sourceRun] = await executor
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, sourceDelivery.runId))
    .limit(1);
  if (!sourceRun) throw new ApiError(409, 'The reviewed delivery has no implementer run; the review is stale');
  const sourceArtifacts = await executor
    .select()
    .from(deliveryArtifacts)
    .where(eq(deliveryArtifacts.deliveryId, sourceDelivery.id))
    .orderBy(asc(deliveryArtifacts.id));
  return { row, sourceIssue, sourceOrder, sourceDelivery, sourceRun, sourceArtifacts };
}

function assertBindingStillReviewable(
  binding: ReviewBindingContext,
  run: Pick<RunRow, 'id' | 'agentId' | 'ownerTokenId'>,
): void {
  const { row, sourceIssue, sourceOrder, sourceDelivery, sourceRun, sourceArtifacts } = binding;
  if (row.state !== 'pending') {
    throw new ApiError(
      409,
      `Review request ${row.id} is ${row.state}; only a pending independent review can record a verdict`,
    );
  }
  if (run.agentId === row.implementerAgentId || run.ownerTokenId === row.implementerTokenId) {
    throw new ApiError(
      403,
      'Same-agent review is forbidden: the reviewer must be a different registered agent (and token) than the implementer — self-review of your own delivery is refused',
      'NOT_OWNER',
    );
  }
  if (run.id === sourceRun.id) {
    throw new ApiError(
      403,
      'The delivery run itself cannot record its own review verdict; a fresh independent run is required',
      'NOT_OWNER',
    );
  }
  if (sourceOrder.state !== 'submitted' || sourceIssue.status !== 'review') {
    throw new ApiError(
      409,
      `The reviewed source ${sourceIssue.key} is no longer awaiting review (order ${sourceOrder.state}, issue ${sourceIssue.status}); the parent work was cancelled, superseded or accepted and this verdict is stale`,
    );
  }
  const digest = computeRevisionDigest({
    delivery: sourceDelivery,
    run: sourceRun,
    artifacts: sourceArtifacts,
  });
  if (digest !== row.revisionDigest) {
    throw new ApiError(
      409,
      'STALE_REVISION: the reviewed revision changed since the review was requested (digest mismatch — changed head or replacement evidence); re-read the delivery and request a fresh independent review',
      'STALE_RUN',
    );
  }
}

/**
 * Pre-insert verdict validation inside the submission transaction
 * (tx form): independence, fresh session, cancelled-parent and
 * revision-digest checks. Throwing here records no delivery.
 */
export async function assertReviewVerdictAllowedTx(
  executor: Executor,
  args: {
    reviewOrderId: number;
    run: Pick<RunRow, 'id' | 'agentId' | 'ownerTokenId'>;
  },
): Promise<void> {
  const binding = await loadBindingForReviewOrder(executor, args.reviewOrderId);
  assertBindingStillReviewable(binding, args.run);
}

/**
 * Record the decided verdict after the review delivery inserts, in
 * the same transaction: the request row becomes the immutable fact
 * (verdict, findings, reviewer identity, decision time), the source
 * timeline gains one short summary comment (findings live on GitHub
 * and in the repair order's context), and the review order gains its
 * `review_decided` fact. Recording the verdict does not accept the
 * source delivery; the factory outcome that follows may revise or
 * hold the source order.
 */
export async function recordReviewVerdictTx(
  executor: Executor,
  args: {
    reviewOrderId: number;
    run: Pick<RunRow, 'id' | 'agentId' | 'ownerTokenId'>;
    verdict: ReviewVerdictDocument;
    at: Date;
  },
): Promise<{
  verdict: ReviewVerdictDocument['verdict'];
  findings: ReviewFinding[];
  sourceOrderId: number;
  deliveryId: number;
  reviewRequestId: number;
}> {
  const binding = await loadBindingForReviewOrder(executor, args.reviewOrderId);
  assertBindingStillReviewable(binding, args.run);
  const { row } = binding;
  await executor
    .update(reviewRequests)
    .set({
      state: 'decided',
      verdict: args.verdict.verdict,
      summary: args.verdict.summary,
      findings: args.verdict.findings as ReviewFinding[],
      reviewerAgentId: args.run.agentId,
      reviewerTokenId: args.run.ownerTokenId,
      reviewerRunId: args.run.id,
      decidedAt: args.at,
    })
    .where(eq(reviewRequests.id, row.id));

  const prRows = await executor
    .select({ url: pullRequests.url })
    .from(deliveryArtifacts)
    .innerJoin(pullRequests, eq(pullRequests.id, deliveryArtifacts.pullRequestId))
    .where(
      and(eq(deliveryArtifacts.deliveryId, row.deliveryId), eq(deliveryArtifacts.kind, 'pr')),
    )
    .orderBy(asc(deliveryArtifacts.id));
  await bumpContext(executor, binding.sourceIssue.id);
  await executor.insert(comments).values({
    issueId: binding.sourceIssue.id,
    authorKind: 'system',
    bodyMd: renderReviewSummaryComment({
      verdict: args.verdict.verdict,
      deliveryId: row.deliveryId,
      findingCount: args.verdict.findings.length,
      summary: args.verdict.summary,
      pullRequestUrls: prRows.map((pr) => pr.url),
    }),
  });
  await insertWorkEvent(executor, {
    issueId: row.reviewIssueId,
    orderId: args.reviewOrderId,
    runId: args.run.id,
    kind: 'review_decided',
    at: args.at,
    actorKind: 'agent',
    reason: args.verdict.verdict,
    fromState: 'running',
    toState: 'submitted',
  });
  return {
    verdict: args.verdict.verdict,
    findings: args.verdict.findings as ReviewFinding[],
    sourceOrderId: row.sourceOrderId,
    deliveryId: row.deliveryId,
    reviewRequestId: row.id,
  };
}
