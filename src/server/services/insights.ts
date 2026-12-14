import { and, asc, eq, gte, inArray, lt, lte, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  activities,
  comments,
  issuePullRequests,
  issues,
  projects,
  pullRequests,
} from '../db/schema.js';
import type {
  InsightsRange,
  InsightsResponse,
  IssueStatus,
  Priority,
} from '../../shared/contracts.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

const RANGE_DAYS: Record<Exclude<InsightsRange, 'all'>, number> = {
  '7d': 7,
  '30d': 30,
  '90d': 90,
};

const ALL_STATUSES = new Set<string>([
  'backlog',
  'todo',
  'in_progress',
  'blocked',
  'review',
  'done',
  'cancelled',
]);

// Statuses with a meaningful "time spent" average. Terminal statuses are
// excluded: time in `done`/`cancelled` is open-ended and not a bottleneck.
const TIME_IN_STATUS: Array<'backlog' | 'todo' | 'in_progress' | 'blocked' | 'review'> = [
  'backlog',
  'todo',
  'in_progress',
  'blocked',
  'review',
];

const PRIORITIES: Priority[] = ['urgent', 'high', 'medium', 'low', 'none'];

/** Arithmetic mean of duration samples (ms); null when there are none. */
export function averageDurationMs(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * Median of duration samples (ms); null when there are none.
 * Method: sort ascending; odd counts take the middle value, even counts
 * take the mean of the two middle values. This is the exact median, not an
 * approximation derived from the mean.
 */
export function medianDurationMs(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

export interface InsightsService {
  getInsights(range: InsightsRange, now?: Date): Promise<InsightsResponse>;
}

interface StatusTransition {
  atMs: number;
  from: string | null;
  to: string;
}

function payloadString(payload: unknown, key: string): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const value = (payload as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : null;
}

export function createInsightsService(db: Db): InsightsService {
  async function getInsights(
    range: InsightsRange,
    now: Date = new Date(),
  ): Promise<InsightsResponse> {
    const nowMs = now.getTime();
    const rangeStartMs =
      range === 'all' ? null : nowMs - RANGE_DAYS[range] * DAY_MS;
    const inRange = (t: number) =>
      t <= nowMs && (rangeStartMs === null || t >= rangeStartMs);

    // Bulk-load everything the aggregation needs in a handful of queries
    // (issues+projects, status/pr activities, two counts) and aggregate in
    // memory — no per-issue/per-PR follow-up queries (no N+1).
    const [issueRows, activityRows, agentCommentRows, openPrRows] =
      await Promise.all([
        db
          .select({
            issue: issues,
            projectName: projects.name,
            projectKey: projects.keyPrefix,
          })
          .from(issues)
          .innerJoin(projects, eq(projects.id, issues.projectId))
          .orderBy(asc(issues.id)),
        db
          .select({
            issueId: activities.issueId,
            kind: activities.kind,
            payload: activities.payload,
            createdAt: activities.createdAt,
          })
          .from(activities)
          .where(inArray(activities.kind, ['status_changed', 'pr_merged']))
          .orderBy(asc(activities.createdAt), asc(activities.id)),
        db
          .select({ value: sql<number>`count(*)::int` })
          .from(comments)
          .where(
            and(
              eq(comments.authorKind, 'agent'),
              lte(comments.createdAt, now),
              ...(rangeStartMs === null
                ? []
                : [gte(comments.createdAt, new Date(rangeStartMs))]),
            ),
          ),
        // Open *linked* PRs recorded more than 7d ago. `createdAt` here is
        // when the PR was first recorded/linked in Taskboard (there is no
        // GitHub-side created_at column); this is a current-state count,
        // independent of the selected range.
        db
          .select({ value: sql<number>`count(*)::int` })
          .from(pullRequests)
          .where(
            and(
              eq(pullRequests.state, 'open'),
              lt(pullRequests.createdAt, new Date(nowMs - 7 * DAY_MS)),
              sql`exists (select 1 from ${issuePullRequests} where ${issuePullRequests.pullRequestId} = ${pullRequests.id})`,
            ),
          ),
      ]);

    const transitionsByIssue = new Map<number, StatusTransition[]>();
    const prMergedByIssue = new Map<number, number[]>();
    for (const row of activityRows) {
      if (row.kind === 'status_changed') {
        const to = payloadString(row.payload, 'to');
        // Rows without a usable `to` status cannot bound an interval —
        // skip them rather than inventing a transition.
        if (to === null || !ALL_STATUSES.has(to)) continue;
        const list = transitionsByIssue.get(row.issueId) ?? [];
        list.push({
          atMs: row.createdAt.getTime(),
          from: payloadString(row.payload, 'from'),
          to,
        });
        transitionsByIssue.set(row.issueId, list);
      } else {
        const list = prMergedByIssue.get(row.issueId) ?? [];
        list.push(row.createdAt.getTime());
        prMergedByIssue.set(row.issueId, list);
      }
    }

    const leadDurations: number[] = [];
    const prLatencies: number[] = [];
    const claimDurations: number[] = [];
    const timeInStatusSamples = new Map<string, number[]>(
      TIME_IN_STATUS.map((status) => [status, []]),
    );
    const stuck: InsightsResponse['stuck'] = [];
    let createdInRange = 0;
    let completedInRange = 0;
    let agentCompletedInRange = 0;

    const priorityCounts = new Map<Priority, number>(
      PRIORITIES.map((priority) => [priority, 0]),
    );
    const labelCounts = new Map<string, number>();
    const projectCounts = new Map<
      number,
      { projectId: number; projectName: string; projectKey: string; count: number }
    >();

    interface FlowEvent {
      atMs: number;
      kind: 'created' | 'completed';
    }
    const flowEvents: FlowEvent[] = [];

    for (const { issue, projectName, projectKey } of issueRows) {
      const createdMs = issue.createdAt.getTime();
      const transitions = transitionsByIssue.get(issue.id) ?? [];
      const prMergedTimes = prMergedByIssue.get(issue.id) ?? [];

      // Completion time: first entry into `done`. Legacy issues completed
      // by a PR merge before the merge path recorded `status_changed`
      // have no such row; for a currently-`done` issue the earliest
      // `pr_merged` activity is the only possible completion moment (the
      // status update and that activity shared one transaction), so it is
      // used as-is — no duration is fabricated beyond recorded events.
      const doneTransition = transitions.find((t) => t.to === 'done');
      let completedMs: number | null = doneTransition?.atMs ?? null;
      if (completedMs === null && issue.status === 'done' && prMergedTimes.length > 0) {
        completedMs = prMergedTimes[0];
      }

      // Time-in-status intervals: issues are always created in `backlog`
      // (the create path never sets a status), and each `status_changed`
      // activity closes one interval and opens the next. Intervals are
      // clipped to the selected range; the still-open interval ends now.
      let intervalStartMs = createdMs;
      let currentStatus: string = 'backlog';
      const closeInterval = (endMs: number) => {
        if (!timeInStatusSamples.has(currentStatus)) return;
        const clippedStart =
          rangeStartMs === null
            ? intervalStartMs
            : Math.max(intervalStartMs, rangeStartMs);
        const clippedEnd = Math.min(endMs, nowMs);
        if (clippedEnd > clippedStart) {
          timeInStatusSamples.get(currentStatus)!.push(clippedEnd - clippedStart);
        }
      };
      for (const transition of transitions) {
        closeInterval(transition.atMs);
        currentStatus = transition.to;
        intervalStartMs = transition.atMs;
      }
      closeInterval(nowMs);

      if (inRange(createdMs)) {
        createdInRange += 1;
        flowEvents.push({ atMs: createdMs, kind: 'created' });
        priorityCounts.set(issue.priority, (priorityCounts.get(issue.priority) ?? 0) + 1);
        for (const label of issue.labels) {
          if (label === '') continue;
          labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
        }
        const existing = projectCounts.get(issue.projectId);
        if (existing) {
          existing.count += 1;
        } else {
          projectCounts.set(issue.projectId, {
            projectId: issue.projectId,
            projectName,
            projectKey,
            count: 1,
          });
        }
      }

      if (completedMs !== null && inRange(completedMs)) {
        completedInRange += 1;
        flowEvents.push({ atMs: completedMs, kind: 'completed' });
        const leadMs = completedMs - createdMs;
        if (leadMs >= 0) leadDurations.push(leadMs);

        const mergesBeforeDone = prMergedTimes.filter((t) => t <= completedMs);
        if (mergesBeforeDone.length > 0) {
          prLatencies.push(completedMs - Math.max(...mergesBeforeDone));
        }

        if (issue.assigneeKind === 'agent') {
          agentCompletedInRange += 1;
          // Claim proxy: the first backlog/todo -> in_progress transition
          // (the shape `claimIssue` writes). Issues assigned to an agent
          // without such a transition still count as completed above but
          // contribute no claim-duration sample.
          const claim = transitions.find(
            (t) =>
              t.to === 'in_progress' &&
              (t.from === 'backlog' || t.from === 'todo'),
          );
          if (claim && completedMs >= claim.atMs) {
            claimDurations.push(completedMs - claim.atMs);
          }
        }
      }

      // Stuck: current status is a handoff bottleneck and the issue has
      // been there longer than 3d. `since` is the last transition into the
      // current status (createdAt fallback for rows seeded directly, or
      // the latest pr_merged for legacy PR-driven transitions).
      if (issue.status === 'in_progress' || issue.status === 'review') {
        const intoCurrent = transitions.filter((t) => t.to === issue.status);
        let sinceMs =
          intoCurrent.length > 0
            ? intoCurrent[intoCurrent.length - 1].atMs
            : createdMs;
        if (intoCurrent.length === 0 && prMergedTimes.length > 0) {
          sinceMs = Math.max(sinceMs, prMergedTimes[prMergedTimes.length - 1]);
        }
        const ageMs = nowMs - sinceMs;
        if (ageMs > 3 * DAY_MS) {
          stuck.push({
            issueKey: issue.key,
            title: issue.title,
            status: issue.status as IssueStatus,
            priority: issue.priority as Priority,
            since: new Date(sinceMs).toISOString(),
            ageMs,
            olderThan7d: ageMs > 7 * DAY_MS,
          });
        }
      }
    }

    stuck.sort((a, b) => b.ageMs - a.ageMs || a.issueKey.localeCompare(b.issueKey));

    // Flow buckets: 7-day buckets anchored at the range start (finite
    // ranges) or at the earliest issue creation (`all`). No events in
    // range means no buckets at all — the UI shows an empty state instead
    // of a zero-filled chart.
    const flow: InsightsResponse['flow'] = [];
    if (flowEvents.length > 0) {
      const anchorMs =
        rangeStartMs ??
        Math.min(...issueRows.map((row) => row.issue.createdAt.getTime()));
      const bucketStart = (index: number) => anchorMs + index * WEEK_MS;
      for (let index = 0; bucketStart(index) < nowMs || index === 0; index += 1) {
        flow.push({
          weekStart: new Date(bucketStart(index)).toISOString(),
          created: 0,
          completed: 0,
        });
        if (bucketStart(index) >= nowMs) break;
      }
      for (const event of flowEvents) {
        let index = Math.floor((event.atMs - anchorMs) / WEEK_MS);
        if (index < 0) index = 0;
        while (index >= flow.length) {
          flow.push({
            weekStart: new Date(bucketStart(flow.length)).toISOString(),
            created: 0,
            completed: 0,
          });
        }
        flow[index][event.kind] += 1;
      }
    }

    const topLabels = [...labelCounts.entries()]
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => b.count - a.count || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0))
      .slice(0, 10);

    const byProject = [...projectCounts.values()].sort(
      (a, b) =>
        b.count - a.count ||
        (a.projectName < b.projectName ? -1 : a.projectName > b.projectName ? 1 : 0) ||
        a.projectId - b.projectId,
    );

    return {
      range,
      rangeStart: rangeStartMs === null ? null : new Date(rangeStartMs).toISOString(),
      generatedAt: now.toISOString(),
      createdInRange,
      completedInRange,
      flow,
      leadTime: {
        averageMs: averageDurationMs(leadDurations),
        medianMs: medianDurationMs(leadDurations),
        sampleCount: leadDurations.length,
      },
      timeInStatus: TIME_IN_STATUS.map((status) => ({
        status,
        averageMs: averageDurationMs(timeInStatusSamples.get(status) ?? []),
        sampleCount: (timeInStatusSamples.get(status) ?? []).length,
      })),
      stuck,
      stuckOlderThan3d: stuck.length,
      stuckOlderThan7d: stuck.filter((issue) => issue.olderThan7d).length,
      prHandoff: {
        averageMergedToDoneMs: averageDurationMs(prLatencies),
        sampleCount: prLatencies.length,
        openLinkedOlderThan7dCount: openPrRows[0]?.value ?? 0,
      },
      agentThroughput: {
        completedInRange: agentCompletedInRange,
        averageClaimToCompletionMs: averageDurationMs(claimDurations),
        claimDurationSampleCount: claimDurations.length,
        agentCommentsInRange: agentCommentRows[0]?.value ?? 0,
      },
      byPriority: PRIORITIES.map((priority) => ({
        priority,
        count: priorityCounts.get(priority) ?? 0,
      })),
      topLabels,
      byProject,
    };
  }

  return { getInsights };
}
