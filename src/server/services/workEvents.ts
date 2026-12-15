import type { Db } from '../db/client.js';
import { workEvents, type workEventKindEnum } from '../db/schema.js';
import type { ObservedUsage } from '../../shared/contracts.js';

export type WorkEventKind = (typeof workEventKindEnum.enumValues)[number];
export type WorkEventActorKind = 'user' | 'agent' | 'github' | 'system';

/** Minimal executor surface shared by the Db and a transaction handle. */
type Executor = Pick<Db, 'insert'>;

export interface WorkEventInput {
  issueId: number;
  orderId?: number | null;
  runId?: number | null;
  questionId?: number | null;
  /** For a revision approval: the superseded order it replaces. */
  supersedesOrderId?: number | null;
  kind: WorkEventKind;
  at: Date;
  actorKind: WorkEventActorKind;
  /** Bounded code (release/hold/failure reason), never free text. */
  reason?: string | null;
  fromState?: string | null;
  toState?: string | null;
}

/**
 * Append one immutable lifecycle fact inside the transaction that
 * performs the transition (6B). Facts are written once, at the
 * transition instant supplied by the caller's clock — never replayed
 * from automations and never backfilled with invented times. Older
 * cycles without facts are labelled partial history by Insights and
 * excluded from the affected denominators.
 */
export async function insertWorkEvent(
  executor: Executor,
  event: WorkEventInput,
): Promise<void> {
  await executor.insert(workEvents).values({
    issueId: event.issueId,
    orderId: event.orderId ?? null,
    runId: event.runId ?? null,
    questionId: event.questionId ?? null,
    supersedesOrderId: event.supersedesOrderId ?? null,
    kind: event.kind,
    at: event.at,
    actorKind: event.actorKind,
    reason: event.reason ?? null,
    fromState: event.fromState ?? null,
    toState: event.toState ?? null,
  });
}

/**
 * Column values for an attempt's optional observed usage (6B).
 * Self-reported by the reporting agent/runner and unverified;
 * absent usage stores nulls — unknown is null, never estimated.
 */
export function runUsageColumns(usage: ObservedUsage | undefined): {
  usageProvider: string | null;
  usageModel: string | null;
  usageInputTokens: number | null;
  usageOutputTokens: number | null;
  usagePromptBytes: number | null;
  usageDurationMs: number | null;
  usageCostMicros: number | null;
  usageCurrency: string | null;
  usageMeasurementSource: string | null;
} {
  return {
    usageProvider: usage?.provider ?? null,
    usageModel: usage?.model ?? null,
    usageInputTokens: usage?.inputTokens ?? null,
    usageOutputTokens: usage?.outputTokens ?? null,
    usagePromptBytes: usage?.promptBytes ?? null,
    usageDurationMs: usage?.durationMs ?? null,
    usageCostMicros: usage?.costMicros ?? null,
    usageCurrency: usage?.currency ?? null,
    usageMeasurementSource: usage?.measurementSource ?? null,
  };
}
