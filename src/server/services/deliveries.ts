import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  activities,
  agentRuns,
  agents,
  comments,
  deliveries,
  deliveryArtifacts,
  issues,
  repositories,
  workOrders,
  workProposals,
} from '../db/schema.js';
import { ApiError, firstIssueMessage, invalidResult } from '../lib/errors.js';
import {
  requiredTupleForRun,
  resolveRequiredProfileId,
} from '../lib/modelPolicy.js';
import { agentTokenAttribution, type AgentTokenActor } from '../lib/attribution.js';
import { transitionIssue } from './issueTransitions.js';
import { bumpContext } from './workContext.js';
import {
  linkPullRequestByRepoNumberTx,
  parsePullRequestNumber,
} from './pullRequests.js';
import { createReconcileDeliveryService } from './reconcileDelivery.js';
import {
  assertRunFence,
  applyExpiry,
  isExpiredByClock,
  lockRunContext,
  normalizeTokenOwner,
  type RunOwner,
} from './runs.js';
import {
  createAutomationRunContext,
  createAutomationsService,
  type AutomationsService,
} from './automations.js';
import { withReceipt, type ReceiptExecutor } from './workReceipts.js';
import { insertWorkEvent, runUsageColumns } from './workEvents.js';
import {
  createProposalsService,
  parseProposalArtifactValue,
  PROPOSAL_ARTIFACT_ROLE,
} from './proposals.js';
import {
  assertReviewVerdictAllowedTx,
  createReviewsService,
  parseReviewVerdictArtifactValue,
  recordReviewVerdictTx,
  REVIEW_VERDICT_ARTIFACT_ROLE,
} from './reviews.js';
import { applyFactoryReviewOutcomeTx } from './factoryCycles.js';
import { createFactoryMergeService, type FactoryMergeGitHubClient } from './factoryMerge.js';
import { createReviewPublishingService } from './reviewPublishing.js';
import type { GitHubAppClient } from '../github/client.js';
import {
  deliverySubmissionSchema,
  MAX_WORK_ORDER_ARTIFACT_ROLES,
  MAX_WORK_ORDER_CRITERIA,
  observedUsageSchema,
  runRefSchema,
  type DeliverySubmission,
  type ObservedUsage,
  type RunRef,
  type SubmitWorkResponse,
  type WorkOrderSnapshot,
} from '../../shared/contracts.js';

export { parsePullRequestNumber } from './pullRequests.js';

export type DeliveryRow = typeof deliveries.$inferSelect;

/**
 * Evidence bounds from CONTRACT/4A, enforced server-side on every submit.
 * The check/artifact caps are the shared snapshot caps (single source in
 * contracts): approval already refuses a scope beyond them, and this
 * service-level check stays as the fail-closed backstop.
 */
export const MAX_DELIVERY_CHECKS = MAX_WORK_ORDER_CRITERIA;
export const MAX_DELIVERY_ARTIFACTS = MAX_WORK_ORDER_ARTIFACT_ROLES;
export const MAX_REPORT_BYTES = 32 * 1024;
export const MAX_DELIVERY_TOTAL_BYTES = 64 * 1024;

export interface DeliveriesServiceDeps {
  now?: () => Date;
  automations?: AutomationsService;
  /** Optional: a decided review is posted to GitHub after commit. */
  githubClient?:
    | (Pick<GitHubAppClient, 'createPullRequestReview'> &
        Partial<FactoryMergeGitHubClient> &
        Partial<Pick<GitHubAppClient, 'listPullRequestFiles'>>)
    | null;
}

export interface DeliveriesService {
  /**
   * Submit exactly one delivery for a live managed run (4A). Fenced by
   * the run-owner token, receipt-replayed by request UUID, and recorded
   * atomically: delivery + artifacts, run succeeded, order submitted,
   * issue projected to review with the lease cleared, summary comment
   * and `agent_completed` activity. Submission is never acceptance —
   * the order waits in `submitted` for the 4B/4C acceptance path.
   */
  submit(
    owner: RunOwner,
    ref: RunRef,
    submission: DeliverySubmission,
    usage?: ObservedUsage,
  ): Promise<SubmitWorkResponse>;
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** A full commit SHA as reported by GitHub (`pull_request.head.sha`). */
export const HEAD_SHA_PATTERN = /^[0-9a-f]{40}$/i;

// `parsePullRequestNumber` lives in pullRequests.ts (shared with the
// 4B reconciler) and is re-exported above for existing callers.

/**
 * The `owner/repo` segment a pr artifact value explicitly names, when it
 * carries one: a pull URL's path, a schemeless `.../owner/repo/pull/N`
 * form, or an `owner/repo#N` reference. Bare `#N`/number values name no
 * repository (`null`). The segment is used only to reject values that
 * name a different repository than the artifact's validated
 * `repository_id` — binding always goes through that id.
 */
export function parseExplicitPullOwnerRepo(value: string): string | null {
  const trimmed = value.trim();
  try {
    const url = new URL(trimmed);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      const match = /^\/([^/\s]+)\/([^/\s]+)\/pull\/\d+(?:[/?#]|$)/.exec(url.pathname);
      return match ? `${match[1]}/${match[2]}` : null;
    }
  } catch {
    // Not a URL: fall through to the reference forms below.
  }
  const pathMatch = /([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/\d+\s*(?:[?#].*)?$/.exec(trimmed);
  if (pathMatch) return `${pathMatch[1]}/${pathMatch[2]}`;
  const hashMatch = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#\d+\s*$/.exec(trimmed);
  if (hashMatch) return `${hashMatch[1]}/${hashMatch[2]}`;
  return null;
}

/** True when the value parses as a URL on a non-GitHub host/scheme. */
function hasForeignPullUrlHost(value: string): boolean {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return true;
    const host = url.hostname.toLowerCase();
    return host !== 'github.com' && host !== 'www.github.com';
  } catch {
    return false;
  }
}

/**
 * The URL stored for a bound pull request, always constructed — never
 * the submitted value verbatim, so a foreign-host URL can never be
 * stored against this repository's PR row. The repository's registered
 * `githubFullName` wins when known (callers reject an explicit segment
 * that disagrees with it); otherwise an explicit segment from the value
 * is canonicalized onto github.com, and number-only values keep the
 * `repository://<id>/pull/<n>` placeholder form.
 */
function canonicalPullRequestUrl(
  value: string,
  number: number,
  repositoryId: number,
  githubFullName: string | null,
): string {
  const ownerRepo = githubFullName ?? parseExplicitPullOwnerRepo(value);
  if (ownerRepo) return `https://github.com/${ownerRepo}/pull/${number}`;
  return `repository://${repositoryId}/pull/${number}`;
}

/**
 * Pure submission validation against the approved snapshot. Structural
 * shape was checked by `deliverySubmissionSchema` before the transaction;
 * everything here is semantic and throws `INVALID_RESULT` so the MCP
 * adapter surfaces the stable code. Checks/artifacts must match the
 * snapshot's criteria/roles exactly — no missing, unknown, or duplicate
 * entries — kinds must match the required roles, repositories must stay
 * inside the approved scope, and pr artifacts must carry both a
 * repository id and the immutable head SHA they claim.
 */
export function validateSubmission(
  snapshot: WorkOrderSnapshot,
  submission: DeliverySubmission,
): Map<string, number> {
  if (submission.summary.trim() === '') {
    throw invalidResult('Submission summary is required');
  }
  if (submission.checks.length > MAX_DELIVERY_CHECKS) {
    throw invalidResult(
      `Submission carries ${submission.checks.length} checks; at most ${MAX_DELIVERY_CHECKS} criteria are allowed`,
    );
  }
  if (submission.artifacts.length > MAX_DELIVERY_ARTIFACTS) {
    throw invalidResult(
      `Submission carries ${submission.artifacts.length} artifacts; at most ${MAX_DELIVERY_ARTIFACTS} roles are allowed`,
    );
  }
  const totalBytes = byteLength(JSON.stringify(submission));
  if (totalBytes > MAX_DELIVERY_TOTAL_BYTES) {
    throw invalidResult(
      `Submission is ${totalBytes} bytes; at most ${MAX_DELIVERY_TOTAL_BYTES} bytes are allowed`,
    );
  }
  for (const artifact of submission.artifacts) {
    if (artifact.kind === 'report' && byteLength(artifact.value) > MAX_REPORT_BYTES) {
      throw invalidResult(
        `Report artifact "${artifact.role}" exceeds ${MAX_REPORT_BYTES} bytes`,
      );
    }
  }

  const requiredCriteria = new Map(snapshot.criteria.map((c) => [c.id, c]));
  const seenCriteria = new Set<string>();
  for (const check of submission.checks) {
    if (check.criterionId.trim() === '') {
      throw invalidResult('Check criterion_id must not be empty');
    }
    if (seenCriteria.has(check.criterionId)) {
      throw invalidResult(`Duplicate check for criterion "${check.criterionId}"`);
    }
    seenCriteria.add(check.criterionId);
    if (!requiredCriteria.has(check.criterionId)) {
      throw invalidResult(
        `Check references unknown criterion "${check.criterionId}" outside the approved scope`,
      );
    }
  }
  for (const criterionId of requiredCriteria.keys()) {
    if (!seenCriteria.has(criterionId)) {
      throw invalidResult(`Missing check for required criterion "${criterionId}"`);
    }
  }

  const allowedRepositories = new Set(snapshot.allowedRepositoryIds ?? []);
  const requiredRoles = new Map(snapshot.requiredArtifactRoles.map((r) => [r.role, r]));
  const prNumbers = new Map<string, number>();
  const seenRoles = new Set<string>();
  for (const artifact of submission.artifacts) {
    if (artifact.role.trim() === '') {
      throw invalidResult('Artifact role must not be empty');
    }
    if (artifact.value.trim() === '') {
      throw invalidResult(`Artifact "${artifact.role}" value must not be empty`);
    }
    if (seenRoles.has(artifact.role)) {
      throw invalidResult(`Duplicate artifact for role "${artifact.role}"`);
    }
    seenRoles.add(artifact.role);
    const required = requiredRoles.get(artifact.role);
    if (!required) {
      throw invalidResult(
        `Artifact references unknown role "${artifact.role}" outside the approved scope`,
      );
    }
    if (artifact.kind !== required.kind) {
      throw invalidResult(
        `Artifact "${artifact.role}" must be kind "${required.kind}" per the approved scope, got "${artifact.kind}"`,
      );
    }
    if (artifact.repositoryId !== undefined && !allowedRepositories.has(artifact.repositoryId)) {
      throw invalidResult(
        `Artifact "${artifact.role}" references repository ${artifact.repositoryId} outside the approved scope`,
      );
    }
    if (required.repositoryId !== undefined) {
      if (artifact.repositoryId === undefined) {
        throw invalidResult(
          `Artifact "${artifact.role}" requires repository ${required.repositoryId} per the approved scope`,
        );
      }
      if (artifact.repositoryId !== required.repositoryId) {
        throw invalidResult(
          `Artifact "${artifact.role}" must reference repository ${required.repositoryId} per the approved scope, got ${artifact.repositoryId}`,
        );
      }
    }
    if (artifact.headSha !== undefined && !HEAD_SHA_PATTERN.test(artifact.headSha.trim())) {
      // The claimed head is later matched against the webhook's
      // `pull_request.head.sha` — a full 40-hex commit SHA, never a
      // short or free-form reference.
      throw invalidResult(
        `Artifact "${artifact.role}" head_sha must be a 40-character hex SHA`,
      );
    }
    if (artifact.kind === 'pr') {
      if (artifact.repositoryId === undefined) {
        throw invalidResult(`PR artifact "${artifact.role}" requires a repository_id`);
      }
      if (!artifact.headSha) {
        throw invalidResult(`PR artifact "${artifact.role}" requires a head_sha`);
      }
      if (hasForeignPullUrlHost(artifact.value)) {
        throw invalidResult(
          `PR artifact "${artifact.role}" URL must be on github.com; foreign-host URLs are never bound to a repository PR`,
        );
      }
      const number = parsePullRequestNumber(artifact.value);
      if (number === null || number < 1) {
        throw invalidResult(
          `PR artifact "${artifact.role}" value does not name a pull-request number`,
        );
      }
      prNumbers.set(artifact.role, number);
    }
  }
  for (const role of requiredRoles.keys()) {
    if (!seenRoles.has(role)) {
      throw invalidResult(`Missing required artifact for role "${role}"`);
    }
  }
  return prNumbers;
}

export function createDeliveriesService(
  db: Db,
  deps?: DeliveriesServiceDeps,
): DeliveriesService {
  const now = deps?.now ?? (() => new Date());
  const automations = deps?.automations ?? createAutomationsService(db);
  const reconcileDeliveryService = createReconcileDeliveryService(db, {
    now,
    automations,
    githubClient: deps?.githubClient ?? null,
  });
  const reviewPublishing = createReviewPublishingService(db, {
    githubClient: deps?.githubClient ?? null,
    now,
  });
  const proposals = createProposalsService(db, { now, automations });
  const factoryMerge = createFactoryMergeService(db, {
    githubClient: deps?.githubClient ?? null,
    now,
  });

  async function submit(
    owner: RunOwner,
    ref: RunRef,
    rawSubmission: DeliverySubmission,
    usage?: ObservedUsage,
  ): Promise<SubmitWorkResponse> {
    const parsedRef = runRefSchema.safeParse(ref);
    if (!parsedRef.success) {
      throw new ApiError(400, firstIssueMessage(parsedRef.error), 'INVALID_RESULT');
    }
    const parsedSubmission = deliverySubmissionSchema.safeParse(rawSubmission);
    if (!parsedSubmission.success) {
      throw new ApiError(400, firstIssueMessage(parsedSubmission.error), 'INVALID_RESULT');
    }
    const submission = parsedSubmission.data;
    // Optional observed usage (6B): self-reported and unverified —
    // shape-validated at the boundary, stored on the run, never
    // consulted by any gate.
    const parsedUsage =
      usage === undefined ? undefined : observedUsageSchema.safeParse(usage);
    if (parsedUsage && !parsedUsage.success) {
      throw new ApiError(400, firstIssueMessage(parsedUsage.error), 'INVALID_RESULT');
    }
    const observed = parsedUsage?.data;
    const normalized = normalizeTokenOwner(owner);
    const actor: AgentTokenActor | undefined = normalized.tokenName
      ? { tokenId: normalized.tokenId, tokenName: normalized.tokenName }
      : undefined;
    const transitionActor = actor
      ? { kind: 'agent' as const, token: actor }
      : { kind: 'agent' as const };

    // Captured inside the winning transaction for the one post-commit
    // rule evaluation; a replay never reaches it (withReceipt reports
    // `replayed`), so hooks fire exactly once per recorded delivery.
    let submittedIssueId: number | undefined;
    let submittedFromStatus: string | undefined;
    let submittedToStatus: SubmitWorkResponse['issueStatus'] | undefined;
    let submittedOrderId: number | undefined;
    let submittedRequiresIndependentReview = false;
    let submittedRefine = false;
    let decidedReviewRequestId: number | undefined;

    type SubmitOutcome = SubmitWorkResponse | { expired: true };
    const outcome = await withReceipt<SubmitOutcome>(
      db,
      {
        ownerKey: normalized.ownerKey,
        operation: 'submit_work',
        requestId: parsedRef.data.requestId,
        input: {
          runId: parsedRef.data.runId,
          submission,
          ...(observed ? { usage: observed } : {}),
        },
      },
      async (tx) => {
        const ctx = await lockRunContext(tx, parsedRef.data.runId);
        const at = now();
        // Owner/lease/order fence (2C): a stale or transferred attempt
        // is refused here and can never emit a summary, whatever its
        // payload says. Identity comes from the bearer token only.
        await assertRunFence(tx, ctx, normalized);
        if (isExpiredByClock(ctx.run, at)) {
          // Expiry wins at/past the deadline: commit it exactly once
          // (recorded as `run_expired:<id>`) and refuse the submit only
          // after withReceipt returns, mirroring runs.ask.
          await applyExpiry(tx, ctx, at);
          return { resultRef: `run_expired:${ctx.run.id}`, value: { expired: true as const } };
        }

        // Strict tuple cross-check (7A review C1c): usage stays
        // self-reported and unverified for metrics (6B), but when a
        // submission DOES report provider/model they must not
        // contradict the required tuple — a mismatch is an invalid
        // result, never a recorded delivery. Absent usage fields are
        // not rejected here (the server cannot prove runtime model
        // identity; spawn-time tuple equality is the verified gate).
        if (observed?.provider !== undefined || observed?.model !== undefined) {
          const [agentRow] = await tx
            .select({ modelProfile: agents.modelProfile })
            .from(agents)
            .where(eq(agents.id, ctx.run.agentId))
            .limit(1);
          const requiredTuple = requiredTupleForRun(
            ctx.order.snapshot.modelPolicy,
            ctx.run.requestedModelProfileId ??
              resolveRequiredProfileId(ctx.order.snapshot.modelPolicy),
            agentRow?.modelProfile ?? null,
          );
          if (requiredTuple !== null) {
            if (
              observed.provider !== undefined &&
              observed.provider !== requiredTuple.provider
            ) {
              throw invalidResult(
                `Reported usage provider "${observed.provider}" does not match the required model profile "${requiredTuple.profileId}" provider "${requiredTuple.provider}"; strict profiles are never substituted`,
              );
            }
            if (observed.model !== undefined && observed.model !== requiredTuple.model) {
              throw invalidResult(
                `Reported usage model "${observed.model}" does not match the required model profile "${requiredTuple.profileId}" model "${requiredTuple.model}"; strict profiles are never substituted`,
              );
            }
          }
        }

        const prNumbers = validateSubmission(ctx.order.snapshot, submission);

        // Refinement deliveries (7B) carry their own result format:
        // the required `proposal` report artifact holds one bounded
        // JSON proposal document. It is parsed and graph-validated
        // here, inside the submission transaction, so a malformed or
        // cyclic proposal is `INVALID_RESULT` with no delivery
        // recorded (the run stays live for a corrected resubmission).
        // Approval guarantees the snapshot requires exactly this one
        // role, so the artifact is present whenever the kind is
        // refine; referential checks stay with proposal application.
        const proposalContent =
          ctx.order.kind === 'refine'
            ? parseProposalArtifactValue(
                submission.artifacts.find((a) => a.role === PROPOSAL_ARTIFACT_ROLE)?.value ??
                  '',
              )
            : undefined;

        // Independent-review deliveries (7C) carry their own result
        // format: the required `verdict` report artifact holds one
        // bounded JSON verdict document. Independence (different
        // agent/token than the implementer), fresh-session, parent
        // state and the exact revision digest are verified inside
        // this transaction before anything is recorded; a refusal
        // leaves the review run live with no verdict fact.
        const reviewVerdict =
          ctx.order.kind === 'review'
            ? parseReviewVerdictArtifactValue(
                submission.artifacts.find((a) => a.role === REVIEW_VERDICT_ARTIFACT_ROLE)
                  ?.value ?? '',
                new Set(ctx.order.snapshot.criteria.map((c) => c.id)),
              )
            : undefined;
        if (reviewVerdict !== undefined) {
          await assertReviewVerdictAllowedTx(tx, {
            reviewOrderId: ctx.order.id,
            run: ctx.run,
          });
        }

        // PR artifacts bind by repository + number inside this
        // transaction (no network): the shared helper returns any
        // existing row untouched, preserving observed merged state.
        const pullRequestIdByRole = new Map<string, number>();
        for (const artifact of submission.artifacts) {
          if (artifact.kind !== 'pr') continue;
          const number = prNumbers.get(artifact.role)!;
          const repositoryId = artifact.repositoryId!;
          const [repoRow] = await tx
            .select({ githubFullName: repositories.githubFullName })
            .from(repositories)
            .where(eq(repositories.id, repositoryId))
            .limit(1);
          if (!repoRow) {
            throw invalidResult(
              `Artifact "${artifact.role}" references unknown repository ${repositoryId}`,
            );
          }
          // An explicit owner/repo in the value must agree with the
          // repository the artifact binds to: a URL or `#N` reference
          // naming another repository must never store this
          // repository's PR number under a foreign identity (and the
          // stored URL is always constructed from the repository row).
          const explicitOwnerRepo = parseExplicitPullOwnerRepo(artifact.value);
          if (
            repoRow.githubFullName !== null &&
            explicitOwnerRepo !== null &&
            explicitOwnerRepo.toLowerCase() !== repoRow.githubFullName.toLowerCase()
          ) {
            throw invalidResult(
              `PR artifact "${artifact.role}" references ${explicitOwnerRepo} but repository ${repositoryId} is ${repoRow.githubFullName}`,
            );
          }
          const pr = await linkPullRequestByRepoNumberTx(tx, {
            issueId: ctx.issue.id,
            repositoryId,
            number,
            url: canonicalPullRequestUrl(
              artifact.value,
              number,
              repositoryId,
              repoRow.githubFullName,
            ),
            actorKind: 'agent',
            actor,
          });
          pullRequestIdByRole.set(artifact.role, pr.id);
        }

        const [delivery] = await tx
          .insert(deliveries)
          .values({
            runId: ctx.run.id,
            orderId: ctx.order.id,
            scopeVersion: ctx.order.scopeVersion,
            summary: submission.summary,
            checks: submission.checks,
          })
          .returning();
        await tx.insert(deliveryArtifacts).values(
          submission.artifacts.map((artifact) => ({
            deliveryId: delivery.id,
            role: artifact.role,
            kind: artifact.kind,
            value: artifact.value,
            repositoryId: artifact.repositoryId ?? null,
            pullRequestId: pullRequestIdByRole.get(artifact.role) ?? null,
            headSha: artifact.headSha?.trim() ?? null,
          })),
        );
        if (proposalContent !== undefined) {
          await tx.insert(workProposals).values({
            deliveryId: delivery.id,
            orderId: ctx.order.id,
            issueId: ctx.issue.id,
            state: 'pending',
            revision: 1,
            sourceScopeVersion: ctx.order.scopeVersion,
            content: proposalContent,
          });
        }
        let recordedReview:
          | Awaited<ReturnType<typeof recordReviewVerdictTx>>
          | undefined;
        if (reviewVerdict !== undefined) {
          // Same transaction as the review delivery: the verdict fact
          // and its delivery commit (or roll back) together. Recording
          // the verdict does not accept the source delivery.
          recordedReview = await recordReviewVerdictTx(tx, {
            reviewOrderId: ctx.order.id,
            run: ctx.run,
            verdict: reviewVerdict,
            at,
          });
        }

        await tx
          .update(agentRuns)
          .set({ ...runUsageColumns(observed), state: 'succeeded', finishedAt: at, failureCode: null })
          .where(eq(agentRuns.id, ctx.run.id));
        await tx
          .update(workOrders)
          .set({
            state: 'submitted',
            submittedAt: at,
            retryAt: null,
            holdReason: null,
            consecutiveFailures: 0,
          })
          .where(eq(workOrders.id, ctx.order.id));

        // Submission is context-visible (summary comment + review move).
        // One bump for the whole submission, PR links included.
        await bumpContext(tx, ctx.issue.id);

        const [comment] = await tx
          .insert(comments)
          .values({ issueId: ctx.issue.id, authorKind: 'agent', bodyMd: submission.summary })
          .returning();
        // The agent_completed activity keyed by commentId is what the
        // inbox derives its single completion item from — the summary
        // comment is never also counted as a plain agent comment.
        await tx.insert(activities).values({
          issueId: ctx.issue.id,
          kind: 'agent_completed',
          actorKind: 'agent',
          payload: {
            commentId: comment.id,
            deliveryId: delivery.id,
            runId: ctx.run.id,
            orderId: ctx.order.id,
            workOrderId: ctx.order.id,
            ...agentTokenAttribution(actor),
          },
        });

        submittedIssueId = ctx.issue.id;
        submittedFromStatus = ctx.issue.status;
        submittedOrderId = ctx.order.id;
        submittedRefine = ctx.order.kind === 'refine';
        submittedRequiresIndependentReview =
          ctx.order.kind !== 'review' &&
          ctx.order.kind !== 'refine' &&
          ctx.order.snapshot.requiresIndependentReview === true;
        await transitionIssue(tx, ctx.issue, {
          actor: transitionActor,
          cause: 'work_order',
          toStatus: 'review',
          at,
          statusPayloadExtra: {
            workOrderId: ctx.order.id,
            runId: ctx.run.id,
            deliveryId: delivery.id,
            managedSubmit: true,
          },
        });
        await insertWorkEvent(tx, {
          issueId: ctx.issue.id,
          orderId: ctx.order.id,
          runId: ctx.run.id,
          kind: 'delivery_submitted',
          at,
          actorKind: 'agent',
          fromState: 'running',
          toState: 'submitted',
        });

        // After the review order is submitted, a changes_requested or
        // inconclusive verdict may revise or hold the source order.
        // Disposal then supersedes the decided review instead of
        // cancelling a still-running one, and the later submitted
        // update cannot reopen it.
        if (recordedReview !== undefined) {
          decidedReviewRequestId = recordedReview.reviewRequestId;
          await applyFactoryReviewOutcomeTx(tx, {
            sourceOrderId: recordedReview.sourceOrderId,
            reviewRequestId: recordedReview.reviewRequestId,
            deliveryId: recordedReview.deliveryId,
            verdict: recordedReview.verdict,
          });
        }

        // Factory disposal may complete the review issue in this same
        // transaction. Report the committed status, not the submit-time
        // `review` move, so MCP and automations see the actual row.
        const [submittedIssue] = await tx
          .select({ status: issues.status })
          .from(issues)
          .where(eq(issues.id, ctx.issue.id))
          .limit(1);
        if (!submittedIssue) {
          throw new ApiError(409, `Issue ${ctx.issue.id} no longer exists`);
        }
        submittedToStatus = submittedIssue.status;

        return {
          resultRef: `delivery:${delivery.id}`,
          value: { deliveryId: delivery.id, issueStatus: submittedIssue.status },
        };
      },
      async (executor: ReceiptExecutor, resultRef: string): Promise<SubmitOutcome> => {
        if (resultRef.startsWith('run_expired:')) return { expired: true as const };
        const match = /^delivery:([1-9][0-9]*)$/.exec(resultRef);
        if (!match) {
          throw new ApiError(409, `Recorded result "${resultRef}" is not a delivery reference`);
        }
        const [delivery] = await executor
          .select({ id: deliveries.id, orderId: deliveries.orderId })
          .from(deliveries)
          .where(eq(deliveries.id, Number(match[1])))
          .limit(1);
        if (!delivery) throw new ApiError(409, 'Recorded delivery no longer exists', 'STALE_RUN');
        const [order] = await executor
          .select({ issueId: workOrders.issueId })
          .from(workOrders)
          .where(eq(workOrders.id, delivery.orderId))
          .limit(1);
        if (!order) throw new ApiError(409, 'Recorded work order no longer exists', 'STALE_RUN');
        const [issue] = await executor
          .select({ status: issues.status })
          .from(issues)
          .where(eq(issues.id, order.issueId))
          .limit(1);
        if (!issue) throw new ApiError(409, 'Recorded issue no longer exists', 'STALE_RUN');
        return { deliveryId: delivery.id, issueStatus: issue.status };
      },
    );

    if ('expired' in outcome.value) {
      throw new ApiError(
        409,
        `Run ${parsedRef.data.runId} expired at its deadline; the delivery was not recorded`,
        'STALE_RUN',
      );
    }

    // Post-commit rule hook, exactly once per recorded delivery: the
    // review move evaluates automations on the committed state. A
    // replayed delivery (same request UUID, or the loser of a receipt
    // race) returns above with `replayed` set and never refires.
    // Controller ruling (4A review): this status_changed evaluation is
    // the documented hook — legacy trigger names/semantics are kept,
    // and the summary comment must NOT also fire `agent_comment` (it is
    // recorded as `agent_completed`, and the inbox derives exactly one
    // completion item from it, never a plain agent comment).
    if (
      !outcome.replayed &&
      submittedIssueId !== undefined &&
      submittedFromStatus !== undefined &&
      submittedToStatus !== undefined
    ) {
      try {
        await automations.runForEvent(
          {
            type: 'status_changed',
            issueId: submittedIssueId,
            from: submittedFromStatus as SubmitWorkResponse['issueStatus'],
            to: submittedToStatus,
          },
          createAutomationRunContext(),
        );
      } catch (err) {
        console.error('Automation evaluation failed', err);
      }
    }

    // Post-commit `work_submitted` hook (7D): a typed automation
    // trigger for the same committed delivery, fired once alongside
    // the status hook above. It is not another notification — the
    // inbox still derives exactly one item from `agent_completed` —
    // and a rule failure never fails the recorded submission.
    if (!outcome.replayed && submittedIssueId !== undefined) {
      try {
        await automations.runForEvent(
          {
            type: 'work_submitted',
            issueId: submittedIssueId,
            deliveryId: outcome.value.deliveryId,
          },
          createAutomationRunContext(),
        );
      } catch (err) {
        console.error('Automation evaluation failed', err);
      }
    }

    // Post-commit reconciliation (4B): re-read the committed submission
    // and evaluate it against verified merge facts, so a PR merged
    // before submission converges without waiting for another webhook.
    // Replays reconcile too (idempotent — the acceptance guard makes a
    // second pass a no-op), which covers a crash between the submission
    // commit and its first reconciliation pass. Failures are logged:
    // the delivery is already committed and the explicit admin retry
    // (`reconcileProject`) converges it later.
    const orderIdToReconcile =
      submittedOrderId ??
      (outcome.replayed
        ? (
            await db
              .select({ orderId: deliveries.orderId })
              .from(deliveries)
              .where(eq(deliveries.id, outcome.value.deliveryId))
              .limit(1)
          )[0]?.orderId
        : undefined);
    if (orderIdToReconcile !== undefined) {
      try {
        await reconcileDeliveryService.reconcileDelivery(orderIdToReconcile);
      } catch (err) {
        console.error('Delivery reconciliation failed', err);
      }
    }

    // Publish the decided verdict to GitHub only after the commit and
    // outside every lock; `publish` never throws and a failure leaves the
    // verdict intact for the reconcile retry. A replay re-enters here
    // harmlessly: an already-posted review is skipped.
    if (decidedReviewRequestId !== undefined) {
      await reviewPublishing.publish(decidedReviewRequestId);
      // A pass may complete the merge gate; `mergeForReviewRequest` never throws.
      await factoryMerge.mergeForReviewRequest(decidedReviewRequestId);
    }

    // An autonomous issue's clean refine proposal is applied by the system
    // right after commit; `autoApplyForDelivery` leaves anything needing a
    // human pending, and a failure here never fails the recorded delivery.
    if (!outcome.replayed && submittedRefine) {
      try {
        await proposals.autoApplyForDelivery(outcome.value.deliveryId);
      } catch (err) {
        console.error('Automatic proposal apply failed', err);
      }
    }

    // Preapproved independent review (7C): the snapshotted owner
    // authorization lets this fresh submission spawn its distinct
    // review issue/order post-commit. Best-effort like reconciliation:
    // when no strict profile can be snapshotted the delivery stays
    // submitted behind the gate as a manual review requirement (the
    // owner can request it explicitly with a profile), and the
    // submission itself never fails for review setup.
    if (!outcome.replayed && submittedRequiresIndependentReview) {
      try {
        await createReviewsService(db, { now }).createForPreapprovedDelivery(
          outcome.value.deliveryId,
        );
      } catch (err) {
        console.error('Independent review creation failed', err);
      }
    }

    // After the review is queued, so a conflict repair disposes it like any
    // other factory repair. Never throws; non-implement orders are skipped.
    if (!outcome.replayed && submittedOrderId !== undefined) {
      await factoryMerge.repairKnownConflict(submittedOrderId);
    }
    return outcome.value;
  }

  return { submit };
}
