import { and, asc, desc, eq, inArray, notInArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  comments,
  deliveries,
  deliveryArtifacts,
  issues,
  projectFactoryProfiles,
  pullRequests,
  qaRequests,
  repositories,
  workOrders,
} from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import { listItem, quoteBlock } from '../lib/markdownBlocks.js';
import { qaLevelForChangedFiles, qaLevelOf, type QaChangedFile } from '../lib/qaRisk.js';
import type { GitHubAppClient } from '../github/client.js';
import { insertIssueTx } from './issues.js';
import { allocateStepKeyTx } from './issueSteps.js';
import { insertIssueLinkTx } from './issueLinks.js';
import { bumpContext, transitionIssue } from './issueTransitions.js';
import { insertWorkEvent } from './workEvents.js';
import { loadLatestGuidance } from './projects.js';
import {
  assertSnapshotFitsBudget,
  lockWorkOrderContext,
  repositoryLinesBytes,
} from './workOrders.js';
import { withReceipt } from './workReceipts.js';
import {
  DEPLOY_CHECK_CRITERION_ID,
  DEPLOY_CHECK_CRITERION_TEXT,
  ownerKeySchema,
  qaProfileSchema,
  workOrderSnapshotSchema,
  type QaLevel,
  type QaTarget,
  type WorkOrderSnapshot,
} from '../../shared/contracts.js';

type Executor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

/** The one artifact role a QA order requires (enforced at creation). */
export const QA_REPORT_ARTIFACT_ROLE = 'qa_report';

const MAX_TITLE_CHARS = 200;
const ENDED_ORDER_STATES = ['accepted', 'superseded', 'cancelled'] as const;

function truncate(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

export type QaGitHubClient = Pick<GitHubAppClient, 'listPullRequestFiles'>;

export interface QaService {
  /**
   * Create the automatic QA issue and `qa` order for an accepted implement
   * order, exactly once. Returns null when the project has no usable
   * `qaProfile`, a merged PR has no recorded merge commit SHA, or automatic
   * QA already exists. Idempotent and safe to call after every acceptance
   * or reconcile pass; acceptance never depends on it.
   */
  createForAcceptedOrder(sourceOrderId: number): Promise<{ qaIssueKey: string } | null>;
  /**
   * Owner-requested full QA of the latest merged delivery of a source
   * issue. Session-only callers pass `user:<id>`.
   */
  requestFullQa(
    issueId: number,
    ownerKey: string,
    requestId: string,
  ): Promise<{ qaIssueKey: string }>;
  canRequestFullQa(issueId: number, executor?: Executor): Promise<boolean>;
}

/**
 * Key of the issue a QA run's follow-ups attach to: the source issue the
 * QA order verifies, not the QA issue itself.
 */
export async function loadQaSourceIssue(
  executor: Pick<Db, 'select'>,
  qaOrderId: number,
): Promise<{ id: number; key: string } | null> {
  const [row] = await executor
    .select({ id: issues.id, key: issues.key })
    .from(qaRequests)
    .innerJoin(issues, eq(issues.id, qaRequests.sourceIssueId))
    .where(eq(qaRequests.qaOrderId, qaOrderId))
    .limit(1);
  return row ?? null;
}

type MergeTarget = { repositoryId: number; sha: string };
type MergedPull = {
  repositoryId: number;
  sha: string;
  githubFullName: string | null;
  number: number | null;
};

export function createQaService(
  db: Db,
  deps?: { now?: () => Date; githubClient?: Partial<QaGitHubClient> | null },
): QaService {
  const now = deps?.now ?? (() => new Date());
  const githubClient = deps?.githubClient ?? null;

  async function mergeTargets(
    tx: Executor,
    orderId: number,
  ): Promise<MergeTarget[] | null> {
    const pulls = await mergedPulls(tx, orderId);
    if (pulls === null) return null;
    const byRepository = new Map<number, string>();
    for (const pull of pulls) {
      byRepository.set(pull.repositoryId, pull.sha);
    }
    return [...byRepository.entries()].map(([repositoryId, sha]) => ({ repositoryId, sha }));
  }

  async function mergedPulls(tx: Executor, orderId: number): Promise<MergedPull[] | null> {
    const [delivery] = await tx
      .select({ id: deliveries.id })
      .from(deliveries)
      .where(eq(deliveries.orderId, orderId))
      .orderBy(desc(deliveries.id))
      .limit(1);
    if (!delivery) return null;
    const prArtifacts = await tx
      .select({
        repositoryId: deliveryArtifacts.repositoryId,
        mergeCommitSha: pullRequests.mergeCommitSha,
        githubFullName: repositories.githubFullName,
        number: pullRequests.number,
      })
      .from(deliveryArtifacts)
      .leftJoin(pullRequests, eq(pullRequests.id, deliveryArtifacts.pullRequestId))
      .leftJoin(repositories, eq(repositories.id, deliveryArtifacts.repositoryId))
      .where(and(eq(deliveryArtifacts.deliveryId, delivery.id), eq(deliveryArtifacts.kind, 'pr')))
      .orderBy(asc(deliveryArtifacts.id));
    if (prArtifacts.length === 0) return null;
    const pulls: MergedPull[] = [];
    for (const artifact of prArtifacts) {
      if (artifact.repositoryId === null || artifact.mergeCommitSha === null) return null;
      pulls.push({
        repositoryId: artifact.repositoryId,
        sha: artifact.mergeCommitSha,
        githubFullName: artifact.githubFullName,
        number: artifact.number,
      });
    }
    return pulls;
  }

  async function loadChangedFiles(pulls: MergedPull[]): Promise<QaChangedFile[] | null> {
    if (!githubClient?.listPullRequestFiles) return null;
    const files: QaChangedFile[] = [];
    for (const pull of pulls) {
      if (!pull.githubFullName || pull.number === null) return null;
      try {
        const listed = await githubClient.listPullRequestFiles(pull.githubFullName, pull.number);
        if (listed.truncated) return null;
        for (const file of listed.files) {
          files.push({
            filename: file.filename,
            previousFilename: file.previousFilename,
          });
        }
      } catch {
        return null;
      }
    }
    return files;
  }

  async function automaticExists(tx: Executor, sourceOrderId: number): Promise<boolean> {
    const [existing] = await tx
      .select({ id: qaRequests.id })
      .from(qaRequests)
      .where(and(eq(qaRequests.sourceOrderId, sourceOrderId), eq(qaRequests.origin, 'automatic')))
      .limit(1);
    return existing !== undefined;
  }

  async function openFullQaExists(tx: Executor, sourceOrderId: number): Promise<boolean> {
    const rows = await tx
      .select({
        level: qaRequests.level,
        snapshot: workOrders.snapshot,
        state: workOrders.state,
      })
      .from(qaRequests)
      .innerJoin(workOrders, eq(workOrders.id, qaRequests.qaOrderId))
      .where(
        and(
          eq(qaRequests.sourceOrderId, sourceOrderId),
          notInArray(workOrders.state, [...ENDED_ORDER_STATES]),
        ),
      );
    return rows.some((row) => qaLevelOf(row.level ?? row.snapshot.qaTarget?.level) === 'full');
  }

  async function insertQaTx(
    tx: Executor,
    args: {
      issue: typeof issues.$inferSelect;
      order: typeof workOrders.$inferSelect;
      project: { id: number; onPrMerged: WorkOrderSnapshot['onPrMerged'] };
      profile: typeof projectFactoryProfiles.$inferSelect;
      qaProfile: { healthUrl: string; appUrl: string; deployTimeoutMs: number; notes?: string };
      targets: MergeTarget[];
      level: QaLevel;
      origin: 'automatic' | 'owner';
    },
  ): Promise<{ qaIssueKey: string }> {
    const { issue, order, project, profile, qaProfile, targets, level, origin } = args;
    const source = order.snapshot;
    const qaTarget: QaTarget = {
      sourceIssueKey: issue.key,
      mergeCommitShas: targets,
      healthUrl: qaProfile.healthUrl,
      appUrl: qaProfile.appUrl,
      deployTimeoutMs: qaProfile.deployTimeoutMs,
      level,
    };
    const at = now();
    const deployCheck = level === 'deploy_check';
    const criteria = deployCheck
      ? [{ id: DEPLOY_CHECK_CRITERION_ID, text: DEPLOY_CHECK_CRITERION_TEXT }]
      : source.criteria.map((c) => ({ ...c }));

    const descriptionMd = [
      deployCheck
        ? `Deploy check of ${issue.key} (${issue.title}).`
        : `Post-deploy QA of ${issue.key} (${issue.title}).`,
      '## Merged commits',
      'Merged commit(s) the deployed app must run (or a newer commit that contains them):',
      targets.map((t) => listItem(`repository ${t.repositoryId}: ${t.sha}`)).join('\n'),
      '## Deployed app',
      [listItem(`App URL: ${qaTarget.appUrl}`), listItem(`Health URL: ${qaTarget.healthUrl}`)].join(
        '\n',
      ),
      ...(qaProfile.notes ? ['Notes:', quoteBlock(qaProfile.notes)] : []),
      '## Objective of the change',
      quoteBlock(source.objective),
    ].join('\n\n');

    const qaKey = await allocateStepKeyTx(tx, issue, 'qa_step');
    const qaIssue = await insertIssueTx(
      tx,
      {
        projectId: issue.projectId,
        title: truncate(
          `${deployCheck ? 'Deploy check' : 'QA'}: ${issue.key} ${issue.title}`,
          MAX_TITLE_CHARS,
        ),
        descriptionMd,
        acceptanceCriteriaMd: criteria.map((c) => `- [${c.id}] ${c.text}`).join('\n'),
        repositoryIds: [...source.allowedRepositoryIds],
        parent: null,
        startMode: source.startMode,
        step: { kind: 'qa_step', sourceIssueId: issue.id, key: qaKey },
      },
      undefined,
      'system',
    );
    const [lowId, highId] = [issue.id, qaIssue.id].sort((a, b) => a - b);
    await insertIssueLinkTx(tx, { sourceId: lowId, targetId: highId, kind: 'related_to' });

    const pinnedGuidance = await loadLatestGuidance(tx, project.id);
    const qaSnapshot: WorkOrderSnapshot = {
      objective: deployCheck
        ? `Confirm ${issue.key} is deployed and healthy`
        : `Verify ${issue.key} after deploy`,
      description: deployCheck
        ? `Deploy check of ${issue.key} at ${qaTarget.appUrl}. Confirm the health URL reports the merge commit or a descendant and returns OK. Do not test product criteria.`
        : `Read-only post-deploy QA of ${issue.key}, deployed at ${qaTarget.appUrl}. Test the changed path and one neighbouring flow as the instructions describe, record one check per criterion and a qa_report, and report each distinct observed, reproducible defect as a follow-up. Do not report ideas or improvements, and do not change code.`,
      criteria,
      allowedRepositoryIds: [...source.allowedRepositoryIds],
      requiredCapabilities: [],
      requiredArtifactRoles: [{ role: QA_REPORT_ARTIFACT_ROLE, kind: 'report' }],
      requiresHumanReview: false,
      requiresIndependentReview: false,
      maxAttempts: Math.min(Math.max(source.maxAttempts ?? 3, 1), 3),
      initialBaseCommits: targets.map((t) => ({ repositoryId: t.repositoryId, commitSha: t.sha })),
      exclusions: [
        'Read-only QA: do not modify product code, branches, pull requests, or the source issue.',
      ],
      ...(profile.defaultModelPolicy ? { modelPolicy: profile.defaultModelPolicy } : {}),
      onPrMerged: project.onPrMerged,
      projectGuidanceRevision: pinnedGuidance?.revision ?? null,
      projectGuidanceBodyMd: pinnedGuidance?.bodyMd ?? '',
      skillPin: source.skillPin,
      startMode: source.startMode,
      factoryCycleCap: source.factoryCycleCap,
      roleSkillIds: source.roleSkillIds,
      alwaysOnRulePath: source.alwaysOnRulePath,
      qaTarget,
    };
    const parsedSnapshot = workOrderSnapshotSchema.safeParse(qaSnapshot);
    if (!parsedSnapshot.success) {
      throw new ApiError(
        400,
        parsedSnapshot.error.issues[0]?.message ?? 'Invalid QA work snapshot',
      );
    }

    const repoRows =
      source.allowedRepositoryIds.length > 0
        ? await tx
            .select({
              id: repositories.id,
              slug: repositories.slug,
              folderHint: repositories.folderHint,
              defaultBranch: repositories.defaultBranch,
            })
            .from(repositories)
            .where(inArray(repositories.id, source.allowedRepositoryIds))
        : [];
    assertSnapshotFitsBudget({
      snapshot: parsedSnapshot.data,
      issueKey: qaIssue.key,
      issueTitle: qaIssue.title,
      repositoryLinesBytes: repositoryLinesBytes(repoRows, parsedSnapshot.data),
      kind: 'qa',
    });

    const [qaOrder] = await tx
      .insert(workOrders)
      .values({
        issueId: qaIssue.id,
        state: 'queued',
        kind: 'qa',
        scopeVersion: qaIssue.scopeVersion,
        snapshot: parsedSnapshot.data,
        approvedAt: at,
      })
      .returning();
    await tx.insert(qaRequests).values({
      sourceOrderId: order.id,
      sourceIssueId: issue.id,
      qaIssueId: qaIssue.id,
      qaOrderId: qaOrder!.id,
      origin,
      level,
    });
    await insertWorkEvent(tx, {
      issueId: qaIssue.id,
      orderId: qaOrder!.id,
      kind: 'order_approved',
      at,
      actorKind: 'system',
      reason: origin === 'owner' ? 'qa_requested' : 'qa_created',
      toState: 'queued',
    });
    await transitionIssue(tx, qaIssue, {
      actor: { kind: null },
      cause: 'work_order',
      toStatus: 'todo',
      toAssigneeKind: 'agent',
      at,
      statusPayloadExtra: { workOrderId: qaOrder!.id, qaRequested: true },
    });

    await bumpContext(tx, issue.id);
    await tx.insert(comments).values({
      issueId: issue.id,
      authorKind: 'system',
      bodyMd: deployCheck
        ? `Deploy check queued as ${qaIssue.key}: the runner confirms the deployed app reports the merged commit and that the health URL returns OK. No agent is spawned. Product criteria are not tested.`
        : origin === 'owner'
          ? `Full post-deploy QA requested as ${qaIssue.key}: it starts once the deployed app runs the merged commit or a newer one that contains it. QA never reopens this issue; defects become new linked issues.`
          : `Post-deploy QA queued as ${qaIssue.key}: it starts once the deployed app runs the merged commit or a newer one that contains it. QA never reopens this issue; defects become new linked issues.`,
    });
    return { qaIssueKey: qaIssue.key };
  }

  async function createForAcceptedOrder(
    sourceOrderId: number,
  ): Promise<{ qaIssueKey: string } | null> {
    const [peek] = await db
      .select({ kind: workOrders.kind, state: workOrders.state })
      .from(workOrders)
      .where(eq(workOrders.id, sourceOrderId))
      .limit(1);
    if (!peek || peek.kind !== 'implement' || peek.state !== 'accepted') return null;

    const [already] = await db
      .select({ id: qaRequests.id })
      .from(qaRequests)
      .where(and(eq(qaRequests.sourceOrderId, sourceOrderId), eq(qaRequests.origin, 'automatic')))
      .limit(1);
    if (already) return null;

    const pulls = await mergedPulls(db, sourceOrderId);
    if (pulls === null) return null;
    // GitHub is read outside any database transaction.
    const changed = await loadChangedFiles(pulls);
    const level = qaLevelForChangedFiles(changed);

    return db.transaction(async (tx) => {
      const { issue, order, project } = await lockWorkOrderContext(tx, sourceOrderId);
      if (order.kind !== 'implement' || order.state !== 'accepted') return null;
      if (project.executionMode !== 'managed') return null;
      if (await automaticExists(tx, order.id)) return null;

      const [profile] = await tx
        .select()
        .from(projectFactoryProfiles)
        .where(eq(projectFactoryProfiles.projectId, project.id))
        .limit(1);
      const qaProfile = qaProfileSchema.safeParse(profile?.qaProfile);
      if (!profile || !qaProfile.success) return null;

      const targets = await mergeTargets(tx, order.id);
      if (targets === null) return null;

      return insertQaTx(tx, {
        issue,
        order,
        project,
        profile,
        qaProfile: qaProfile.data,
        targets,
        level,
        origin: 'automatic',
      });
    });
  }

  async function latestAcceptedImplement(
    executor: Executor,
    issueId: number,
  ): Promise<typeof workOrders.$inferSelect | null> {
    const [order] = await executor
      .select()
      .from(workOrders)
      .where(
        and(
          eq(workOrders.issueId, issueId),
          eq(workOrders.kind, 'implement'),
          eq(workOrders.state, 'accepted'),
        ),
      )
      .orderBy(desc(workOrders.id))
      .limit(1);
    return order ?? null;
  }

  async function requestBlockReason(
    executor: Executor,
    issueId: number,
  ): Promise<{ order: typeof workOrders.$inferSelect; targets: MergeTarget[] } | { reason: string }> {
    const [issue] = await executor
      .select({ id: issues.id, kind: issues.kind, projectId: issues.projectId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .limit(1);
    if (!issue) return { reason: 'Issue not found' };
    if (issue.kind !== 'task') return { reason: 'Full QA can only be requested on the source issue' };

    const order = await latestAcceptedImplement(executor, issueId);
    if (!order) return { reason: 'No accepted implement delivery to QA' };

    const [profile] = await executor
      .select()
      .from(projectFactoryProfiles)
      .where(eq(projectFactoryProfiles.projectId, issue.projectId))
      .limit(1);
    const qaProfile = qaProfileSchema.safeParse(profile?.qaProfile);
    if (!profile || !qaProfile.success) {
      return { reason: 'This project has no QA profile' };
    }

    const targets = await mergeTargets(executor, order.id);
    if (targets === null) {
      return { reason: 'No recorded merge commit for the latest delivery' };
    }
    if (await openFullQaExists(executor, order.id)) {
      return { reason: 'A full QA is already open for this delivery' };
    }
    return { order, targets };
  }

  async function canRequestFullQa(issueId: number, executor: Executor = db): Promise<boolean> {
    const result = await requestBlockReason(executor, issueId);
    return !('reason' in result);
  }

  async function requestFullQa(
    issueId: number,
    ownerKey: string,
    requestId: string,
  ): Promise<{ qaIssueKey: string }> {
    const owner = ownerKeySchema.safeParse(ownerKey);
    if (!owner.success || !owner.data.startsWith('user:')) {
      throw new ApiError(403, 'Only the signed-in owner can request a full QA');
    }

    const outcome = await withReceipt(
      db,
      {
        ownerKey: owner.data,
        operation: 'request_full_qa',
        requestId,
        input: { issueId },
      },
      async (tx) => {
        const [peek] = await tx
          .select({ id: issues.id })
          .from(issues)
          .where(eq(issues.id, issueId))
          .limit(1);
        if (!peek) throw new ApiError(404, 'Issue not found');

        const preview = await requestBlockReason(tx, issueId);
        if ('reason' in preview) {
          throw new ApiError(preview.reason === 'Issue not found' ? 404 : 409, preview.reason);
        }

        let locked = await lockWorkOrderContext(tx, preview.order.id);
        let ready = await requestBlockReason(tx, issueId);
        if ('reason' in ready) {
          throw new ApiError(ready.reason === 'Issue not found' ? 404 : 409, ready.reason);
        }
        if (ready.order.id !== locked.order.id) {
          locked = await lockWorkOrderContext(tx, ready.order.id);
          ready = await requestBlockReason(tx, issueId);
          if ('reason' in ready) {
            throw new ApiError(ready.reason === 'Issue not found' ? 404 : 409, ready.reason);
          }
          if (ready.order.id !== locked.order.id) {
            throw new ApiError(409, 'The latest accepted delivery changed; retry the full QA request');
          }
        }
        const { issue, order, project } = locked;
        const [profile] = await tx
          .select()
          .from(projectFactoryProfiles)
          .where(eq(projectFactoryProfiles.projectId, project.id))
          .limit(1);
        const qaProfile = qaProfileSchema.safeParse(profile?.qaProfile);
        if (!profile || !qaProfile.success) {
          throw new ApiError(409, 'This project has no QA profile');
        }
        const created = await insertQaTx(tx, {
          issue,
          order,
          project,
          profile,
          qaProfile: qaProfile.data,
          targets: ready.targets,
          level: 'full',
          origin: 'owner',
        });
        const [qaIssue] = await tx
          .select({ id: issues.id })
          .from(issues)
          .where(eq(issues.key, created.qaIssueKey))
          .limit(1);
        return {
          resultRef: `issue:${qaIssue!.id}`,
          value: created,
        };
      },
      async (tx, resultRef) => {
        const id = Number(resultRef.slice('issue:'.length));
        const [row] = await tx
          .select({ key: issues.key })
          .from(issues)
          .where(eq(issues.id, id))
          .limit(1);
        if (!row) throw new ApiError(409, 'The earlier full QA request is no longer available');
        return { qaIssueKey: row.key };
      },
    );
    return outcome.value;
  }

  return { createForAcceptedOrder, requestFullQa, canRequestFullQa };
}
