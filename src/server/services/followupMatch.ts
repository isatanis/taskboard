import { and, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { activities, followupCaptures, issues } from '../db/schema.js';
import {
  followupDescriptionSimilarity,
  followupsLikelyDuplicate,
} from '../lib/followupSimilarity.js';

type Executor = Pick<Db, 'select'>;

export const FOLLOWUP_RECENTLY_CLOSED_MS = 30 * 24 * 60 * 60 * 1000;

const CLOSED_STATUSES = new Set(['done', 'cancelled']);

export interface FollowupCandidate {
  id: number;
  key: string;
  title: string;
  descriptionMd: string;
  status: string;
  projectId: number;
}

function statusPayloadTo(payload: unknown): string | null {
  if (payload === null || typeof payload !== 'object') return null;
  const to = (payload as { to?: unknown }).to;
  return typeof to === 'string' ? to : null;
}

async function parentIssueIds(executor: Executor, projectId: number): Promise<Set<number>> {
  const rows = await executor
    .select({ parentId: issues.parentId })
    .from(issues)
    .where(and(eq(issues.projectId, projectId), isNotNull(issues.parentId)));
  const ids = new Set<number>();
  for (const row of rows) {
    if (row.parentId !== null) ids.add(row.parentId);
  }
  return ids;
}

async function recentlyClosedIds(
  executor: Executor,
  closedIds: number[],
  at: Date,
): Promise<Set<number>> {
  const recent = new Set<number>();
  if (closedIds.length === 0) return recent;
  const rows = await executor
    .select({
      issueId: activities.issueId,
      payload: activities.payload,
      createdAt: activities.createdAt,
      id: activities.id,
    })
    .from(activities)
    .where(and(inArray(activities.issueId, closedIds), eq(activities.kind, 'status_changed')))
    .orderBy(desc(activities.createdAt), desc(activities.id));
  const seen = new Set<number>();
  for (const row of rows) {
    if (seen.has(row.issueId)) continue;
    seen.add(row.issueId);
    const to = statusPayloadTo(row.payload);
    if (to !== 'done' && to !== 'cancelled') continue;
    if (at.getTime() - row.createdAt.getTime() <= FOLLOWUP_RECENTLY_CLOSED_MS) {
      recent.add(row.issueId);
    }
  }
  return recent;
}

/**
 * Open and recently closed task issues in the same project that are
 * likely the same defect. The source issue, review/QA steps, and parent
 * issues are never candidates.
 */
export async function findFollowupDuplicate(
  executor: Executor,
  input: {
    projectId: number;
    title: string;
    descriptionMd: string;
    excludeIds: readonly number[];
    at: Date;
  },
): Promise<FollowupCandidate | null> {
  const exclude = new Set(input.excludeIds);
  const parents = await parentIssueIds(executor, input.projectId);
  const rows = await executor
    .select({
      id: issues.id,
      key: issues.key,
      title: issues.title,
      descriptionMd: issues.descriptionMd,
      status: issues.status,
      projectId: issues.projectId,
      kind: issues.kind,
    })
    .from(issues)
    .where(and(eq(issues.projectId, input.projectId), eq(issues.kind, 'task')));

  const closedIds = rows
    .filter((row) => CLOSED_STATUSES.has(row.status) && !exclude.has(row.id) && !parents.has(row.id))
    .map((row) => row.id);
  const recentClosed = await recentlyClosedIds(executor, closedIds, input.at);

  let best: { candidate: FollowupCandidate; score: number; open: boolean } | null = null;
  for (const row of rows) {
    if (exclude.has(row.id) || parents.has(row.id)) continue;
    const closed = CLOSED_STATUSES.has(row.status);
    if (closed && !recentClosed.has(row.id)) continue;
    if (
      !followupsLikelyDuplicate(
        { title: input.title, descriptionMd: input.descriptionMd },
        { title: row.title, descriptionMd: row.descriptionMd },
      )
    ) {
      continue;
    }
    const score =
      input.descriptionMd.trim() === '' || row.descriptionMd.trim() === ''
        ? 1
        : followupDescriptionSimilarity(input.descriptionMd, row.descriptionMd);
    const open = !closed;
    if (
      best === null ||
      score > best.score ||
      (score === best.score && open && !best.open) ||
      (score === best.score && open === best.open && row.id < best.candidate.id)
    ) {
      best = {
        candidate: {
          id: row.id,
          key: row.key,
          title: row.title,
          descriptionMd: row.descriptionMd,
          status: row.status,
          projectId: row.projectId,
        },
        score,
        open,
      };
    }
  }
  return best?.candidate ?? null;
}

export async function findSameRunEquivalentCapture(
  executor: Executor,
  input: {
    runId: number;
    title: string;
    descriptionMd: string;
  },
): Promise<{ issueId: number; disposition: 'created' | 'merged' } | null> {
  const captures = await executor
    .select({
      issueId: followupCaptures.issueId,
      disposition: followupCaptures.disposition,
    })
    .from(followupCaptures)
    .where(eq(followupCaptures.runId, input.runId));
  if (captures.length === 0) return null;
  const issueIds = [...new Set(captures.map((row) => row.issueId))];
  const issueRows = await executor
    .select({
      id: issues.id,
      title: issues.title,
      descriptionMd: issues.descriptionMd,
    })
    .from(issues)
    .where(inArray(issues.id, issueIds));
  const byId = new Map(issueRows.map((row) => [row.id, row]));
  for (const capture of captures) {
    const issue = byId.get(capture.issueId);
    if (!issue) continue;
    if (
      followupsLikelyDuplicate(
        { title: input.title, descriptionMd: input.descriptionMd },
        { title: issue.title, descriptionMd: issue.descriptionMd },
      )
    ) {
      return { issueId: capture.issueId, disposition: capture.disposition };
    }
  }
  return null;
}
