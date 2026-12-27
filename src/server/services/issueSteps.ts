import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  agentRuns,
  agents,
  deliveries,
  deliveryArtifacts,
  followupCaptures,
  issueQuestions,
  issues,
  qaRequests,
  reviewRequests,
  workOrders,
} from '../db/schema.js';
import { isStepKind, nextStepKey, type IssueStepKind } from '../lib/issueSteps.js';
import {
  reviewVerdictDocumentSchema,
  type QaLevel,
  type ReviewFinding,
  type ReviewVerdict,
  type WorkIssueStep,
} from '../../shared/contracts.js';
import { qaLevelOf } from '../lib/qaRisk.js';

type Executor = Pick<Db, 'select'>;

export async function allocateStepKeyTx(
  tx: Executor,
  source: { id: number; key: string },
  kind: IssueStepKind,
): Promise<string> {
  const rows = await tx
    .select({ key: issues.key })
    .from(issues)
    .where(and(eq(issues.sourceIssueId, source.id), eq(issues.kind, kind)));
  return nextStepKey(
    source.key,
    kind,
    rows.map((row) => row.key),
  );
}

export async function listIssueSteps(
  executor: Executor,
  sourceIssueId: number,
  at: Date = new Date(),
): Promise<WorkIssueStep[]> {
  const stepRows = await executor
    .select()
    .from(issues)
    .where(eq(issues.sourceIssueId, sourceIssueId))
    .orderBy(asc(issues.id));
  if (stepRows.length === 0) return [];

  const stepIds = stepRows.map((row) => row.id);
  const [orderRows, questionRows, reviewRows, qaRows] = await Promise.all([
    executor
      .select()
      .from(workOrders)
      .where(inArray(workOrders.issueId, stepIds))
      .orderBy(desc(workOrders.id)),
    executor
      .select()
      .from(issueQuestions)
      .where(and(inArray(issueQuestions.issueId, stepIds), eq(issueQuestions.status, 'open'))),
    executor.select().from(reviewRequests).where(inArray(reviewRequests.reviewIssueId, stepIds)),
    executor.select().from(qaRequests).where(inArray(qaRequests.qaIssueId, stepIds)),
  ]);

  const latestOrderByIssue = new Map<number, (typeof orderRows)[number]>();
  for (const order of orderRows) {
    if (!latestOrderByIssue.has(order.issueId)) latestOrderByIssue.set(order.issueId, order);
  }
  const orderIds = [...latestOrderByIssue.values()].map((order) => order.id);
  const runRows =
    orderIds.length > 0
      ? await executor
          .select({
            orderId: agentRuns.orderId,
            state: agentRuns.state,
            expiresAt: agentRuns.expiresAt,
            agentDisplayName: agents.displayName,
            attempt: agentRuns.attempt,
            id: agentRuns.id,
          })
          .from(agentRuns)
          .innerJoin(agents, eq(agents.id, agentRuns.agentId))
          .where(inArray(agentRuns.orderId, orderIds))
          .orderBy(desc(agentRuns.attempt), desc(agentRuns.id))
      : [];
  const lastRunByOrder = new Map<number, (typeof runRows)[number]>();
  for (const run of runRows) {
    if (!lastRunByOrder.has(run.orderId)) lastRunByOrder.set(run.orderId, run);
  }
  const deliveryRows =
    orderIds.length > 0
      ? await executor
          .select()
          .from(deliveries)
          .where(inArray(deliveries.orderId, orderIds))
          .orderBy(desc(deliveries.id))
      : [];
  const deliveryByOrder = new Map<number, (typeof deliveryRows)[number]>();
  for (const delivery of deliveryRows) {
    if (!deliveryByOrder.has(delivery.orderId)) deliveryByOrder.set(delivery.orderId, delivery);
  }
  const deliveryIds = [...deliveryByOrder.values()].map((delivery) => delivery.id);
  const artifactRows =
    deliveryIds.length > 0
      ? await executor
          .select()
          .from(deliveryArtifacts)
          .where(inArray(deliveryArtifacts.deliveryId, deliveryIds))
      : [];
  const verdictByDelivery = new Map<
    number,
    { verdict: ReviewVerdict; summary: string; findings: ReviewFinding[] }
  >();
  for (const artifact of artifactRows) {
    if (artifact.role !== 'verdict') continue;
    try {
      const parsed = reviewVerdictDocumentSchema.safeParse(JSON.parse(artifact.value));
      if (parsed.success) {
        verdictByDelivery.set(artifact.deliveryId, {
          verdict: parsed.data.verdict,
          summary: parsed.data.summary,
          findings: parsed.data.findings,
        });
      }
    } catch {
      // A stored verdict that no longer parses is shown from the request row when present.
    }
  }
  const questionByIssue = new Map(questionRows.map((row) => [row.issueId, row]));
  const reviewByIssue = new Map(reviewRows.map((row) => [row.reviewIssueId, row]));
  const qaByIssue = new Map(qaRows.map((row) => [row.qaIssueId, row]));
  const captureRows = await executor
    .select({
      stepIssueId: followupCaptures.stepIssueId,
      disposition: followupCaptures.disposition,
      issueId: followupCaptures.issueId,
      id: followupCaptures.id,
    })
    .from(followupCaptures)
    .where(inArray(followupCaptures.stepIssueId, stepIds))
    .orderBy(asc(followupCaptures.id));
  const capturedIssueIds = [...new Set(captureRows.map((row) => row.issueId))];
  const capturedIssues =
    capturedIssueIds.length > 0
      ? await executor
          .select({ id: issues.id, key: issues.key, title: issues.title })
          .from(issues)
          .where(inArray(issues.id, capturedIssueIds))
      : [];
  const capturedIssueById = new Map(capturedIssues.map((row) => [row.id, row]));
  const followupsByStep = new Map<number, WorkIssueStep['followups']>();
  for (const capture of captureRows) {
    if (capture.stepIssueId === null) continue;
    const issue = capturedIssueById.get(capture.issueId);
    if (!issue) continue;
    const list = followupsByStep.get(capture.stepIssueId) ?? [];
    list.push({
      outcome: capture.disposition,
      issueId: issue.id,
      key: issue.key,
      title: issue.title,
    });
    followupsByStep.set(capture.stepIssueId, list);
  }

  return stepRows.flatMap((step) => {
    if (!isStepKind(step.kind)) return [];
    const order = latestOrderByIssue.get(step.id) ?? null;
    const run = order !== null ? (lastRunByOrder.get(order.id) ?? null) : null;
    const delivery = order !== null ? (deliveryByOrder.get(order.id) ?? null) : null;
    const question = questionByIssue.get(step.id) ?? null;
    const review = reviewByIssue.get(step.id) ?? null;
    const recorded = delivery !== null ? (verdictByDelivery.get(delivery.id) ?? null) : null;
    const detachedState =
      recorded !== null
        ? 'decided'
        : step.status === 'cancelled' ||
            order?.state === 'cancelled' ||
            order?.state === 'superseded'
          ? 'cancelled'
          : 'pending';
    return [
      {
        id: step.id,
        key: step.key,
        kind: step.kind,
        title: step.title,
        status: step.status,
        orderId: order?.id ?? null,
        orderState: order?.state ?? null,
        holdReason: order?.holdReason ?? null,
        agentDisplayName: run?.agentDisplayName ?? null,
        runState: run?.state ?? null,
        runExpired:
          run !== null &&
          (run.state === 'expired' ||
            (run.state === 'running' &&
              run.expiresAt !== null &&
              at.getTime() >= run.expiresAt.getTime())),
        openQuestion: question
          ? {
              id: question.id,
              issueId: question.issueId,
              authorKind: question.authorKind,
              questionMd: question.questionMd,
              options: [...question.options],
              recommendedDefaultMd: question.recommendedDefaultMd,
              answerMd: question.answerMd,
              answeredByKind: question.answeredByKind,
              answeredAt: question.answeredAt?.toISOString() ?? null,
              status: question.status,
              runId: question.runId,
              createdAt: question.createdAt.toISOString(),
              updatedAt: question.updatedAt.toISOString(),
            }
          : null,
        review:
          step.kind === 'review_step'
            ? {
                state: review?.state ?? detachedState,
                verdict: review?.verdict ?? recorded?.verdict ?? null,
                summary: review?.summary ?? recorded?.summary ?? delivery?.summary ?? null,
                findings: review?.findings ?? recorded?.findings ?? [],
              }
            : null,
        qa:
          step.kind === 'qa_step'
            ? {
                summary: delivery?.summary ?? null,
                checks: delivery?.checks ?? [],
                level: qaLevelOf(
                  (qaByIssue.get(step.id)?.level as QaLevel | null | undefined) ??
                    order?.snapshot.qaTarget?.level,
                ),
              }
            : null,
        followups: followupsByStep.get(step.id) ?? [],
      },
    ];
  });
}
