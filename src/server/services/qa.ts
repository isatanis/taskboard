import { and, asc, desc, eq, inArray } from 'drizzle-orm';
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
import {
  qaProfileSchema,
  workOrderSnapshotSchema,
  type QaTarget,
  type WorkOrderSnapshot,
} from '../../shared/contracts.js';

type Executor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

/** The one artifact role a QA order requires (enforced at creation). */
export const QA_REPORT_ARTIFACT_ROLE = 'qa_report';

const MAX_TITLE_CHARS = 200;

function truncate(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

export interface QaService {
  /**
   * Create the QA issue and `qa` order for an accepted implement order,
   * exactly once (unique source order). Returns null when the project has
   * no usable `qaProfile`, a merged PR has no recorded merge commit SHA,
   * or QA already exists. Idempotent and safe to call after every
   * acceptance or reconcile pass; acceptance never depends on it.
   */
  createForAcceptedOrder(sourceOrderId: number): Promise<{ qaIssueKey: string } | null>;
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

export function createQaService(db: Db, deps?: { now?: () => Date }): QaService {
  const now = deps?.now ?? (() => new Date());

  async function mergeTargets(
    tx: Executor,
    orderId: number,
  ): Promise<{ repositoryId: number; sha: string }[] | null> {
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
      })
      .from(deliveryArtifacts)
      .leftJoin(pullRequests, eq(pullRequests.id, deliveryArtifacts.pullRequestId))
      .where(and(eq(deliveryArtifacts.deliveryId, delivery.id), eq(deliveryArtifacts.kind, 'pr')))
      .orderBy(asc(deliveryArtifacts.id));
    if (prArtifacts.length === 0) return null;
    const byRepository = new Map<number, string>();
    for (const artifact of prArtifacts) {
      if (artifact.repositoryId === null || artifact.mergeCommitSha === null) return null;
      byRepository.set(artifact.repositoryId, artifact.mergeCommitSha);
    }
    return [...byRepository.entries()].map(([repositoryId, sha]) => ({ repositoryId, sha }));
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
    return db.transaction(async (tx) => {
      const { issue, order, project } = await lockWorkOrderContext(tx, sourceOrderId);
      if (order.kind !== 'implement' || order.state !== 'accepted') return null;
      if (project.executionMode !== 'managed') return null;

      const [existing] = await tx
        .select({ id: qaRequests.id })
        .from(qaRequests)
        .where(eq(qaRequests.sourceOrderId, order.id))
        .limit(1);
      if (existing) return null;

      const [profile] = await tx
        .select()
        .from(projectFactoryProfiles)
        .where(eq(projectFactoryProfiles.projectId, project.id))
        .limit(1);
      const qaProfile = qaProfileSchema.safeParse(profile?.qaProfile);
      if (!profile || !qaProfile.success) return null;

      const targets = await mergeTargets(tx, order.id);
      if (targets === null) return null;

      const source = order.snapshot;
      const qaTarget: QaTarget = {
        sourceIssueKey: issue.key,
        mergeCommitShas: targets,
        healthUrl: qaProfile.data.healthUrl,
        appUrl: qaProfile.data.appUrl,
        deployTimeoutMs: qaProfile.data.deployTimeoutMs,
      };
      const at = now();

      const descriptionMd = [
        `Post-deploy QA of ${issue.key} (${issue.title}).`,
        '## Merged commits',
        'Merged commit(s) the deployed app must run (or a newer commit that contains them):',
        targets.map((t) => listItem(`repository ${t.repositoryId}: ${t.sha}`)).join('\n'),
        '## Deployed app',
        [listItem(`App URL: ${qaTarget.appUrl}`), listItem(`Health URL: ${qaTarget.healthUrl}`)].join('\n'),
        ...(qaProfile.data.notes ? ['Notes:', quoteBlock(qaProfile.data.notes)] : []),
        '## Objective of the change',
        quoteBlock(source.objective),
      ].join('\n\n');

      const qaKey = await allocateStepKeyTx(tx, issue, 'qa_step');
      const qaIssue = await insertIssueTx(
        tx,
        {
          projectId: issue.projectId,
          title: truncate(`QA: ${issue.key} ${issue.title}`, MAX_TITLE_CHARS),
          descriptionMd,
          acceptanceCriteriaMd: source.criteria.map((c) => `- [${c.id}] ${c.text}`).join('\n'),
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
        objective: `Verify ${issue.key} after deploy`,
        description: `Read-only post-deploy QA of ${issue.key}, deployed at ${qaTarget.appUrl}. Test the changed path and one neighbouring flow as the instructions describe, record one check per criterion and a qa_report, and report each distinct defect as a follow-up. Do not change code.`,
        criteria: source.criteria.map((c) => ({ ...c })),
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
      });
      await insertWorkEvent(tx, {
        issueId: qaIssue.id,
        orderId: qaOrder!.id,
        kind: 'order_approved',
        at,
        actorKind: 'system',
        reason: 'qa_created',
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
        bodyMd: `Post-deploy QA queued as ${qaIssue.key}: it starts once the deployed app runs the merged commit or a newer one that contains it. QA never reopens this issue; defects become new linked issues.`,
      });
      return { qaIssueKey: qaIssue.key };
    });
  }

  return { createForAcceptedOrder };
}
