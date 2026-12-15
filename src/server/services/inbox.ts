import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { comments, inboxStates, issues } from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import { createWorkOverviewService } from './workOverview.js';
import {
  snoozeInboxItemRequestSchema,
  type InboxEventKind,
  type InboxGroup,
  type InboxSourceKind,
  type IssueStatus,
  type SnoozePreset,
} from '../../shared/contracts.js';

export interface InboxServiceDeps {
  now?: () => Date;
}

export interface InboxItem {
  sourceKind: InboxSourceKind;
  sourceId: number;
  kind: InboxEventKind;
  group: InboxGroup;
  issue: {
    id: number;
    key: string;
    title: string;
    status: IssueStatus;
  };
  snippet: string | null;
  pullRequestUrl: string | null;
  fromStatus: IssueStatus | null;
  toStatus: IssueStatus | null;
  read: boolean;
  readAt: Date | null;
  snoozedUntil: Date | null;
  createdAt: Date;
}

export type InboxOrder = 'newest' | 'unread_first';

export interface InboxService {
  listInbox(order: InboxOrder): Promise<InboxItem[]>;
  getUnreadCount(): Promise<number>;
  /**
   * Unresolved operator actions (6A) from the work overview derivation
   * — deliberately separate from the unread history count above, which
   * counts derived inbox events with no read state. Reading, opening
   * or snoozing history never moves this number.
   */
  getAttentionCount(): Promise<number>;
  markItemRead(sourceKind: InboxSourceKind, sourceId: number): Promise<number>;
  markIssueRead(issueKey: string): Promise<number>;
  markAllRead(): Promise<number>;
  snoozeItem(
    sourceKind: InboxSourceKind,
    sourceId: number,
    preset: SnoozePreset,
  ): Promise<number>;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const SNIPPET_MAX_CHARS = 280;

const ISSUE_STATUSES: readonly IssueStatus[] = [
  'backlog',
  'todo',
  'in_progress',
  'blocked',
  'review',
  'done',
  'cancelled',
];

/**
 * Snooze presets are fixed spans from "now" (tomorrow ≈ +24h, next week ≈
 * +7d). The server has no configured user timezone to resolve calendar
 * boundaries against, and the acceptance rule only requires the item to
 * stay hidden until the snooze expires and then reappear.
 */
export function snoozeUntilForPreset(preset: SnoozePreset, now: Date): Date {
  return new Date(now.getTime() + (preset === 'tomorrow' ? DAY_MS : 7 * DAY_MS));
}

/**
 * Needs-review grouping (TB-2): PR merges and agent completion reports
 * always need the owner's eye, and so does any event on an issue that is
 * currently sitting in `review`. Everything else is an "other update".
 * The issue-status arm is evaluated at read time, so an item moves groups
 * as the issue moves — the inbox is a derived view, never a stored copy.
 */
export function inboxGroupFor(kind: InboxEventKind, issueStatus: IssueStatus): InboxGroup {
  if (kind === 'pr_merged' || kind === 'agent_completion') return 'needs_review';
  if (issueStatus === 'review') return 'needs_review';
  return 'other';
}

function firstIssueMessage(errorObj: { issues: { message: string }[] }): string {
  return errorObj.issues[0]?.message ?? 'Invalid request';
}

function normalizeKey(key: string): string {
  return key.trim().toUpperCase();
}

function asIssueStatus(value: unknown): IssueStatus | null {
  return typeof value === 'string' && (ISSUE_STATUSES as readonly string[]).includes(value)
    ? (value as IssueStatus)
    : null;
}

function snippetOf(bodyMd: string): string {
  return bodyMd.length > SNIPPET_MAX_CHARS
    ? `${bodyMd.slice(0, SNIPPET_MAX_CHARS).trimEnd()}…`
    : bodyMd;
}

function asDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * The derived inbox event set as one UNION over the existing history
 * tables. This is the single definition shared by the list query, the
 * counted unread query, and the read/snooze mutations, so the badge can
 * never disagree with the page. Content is read from the source rows at
 * query time; `inbox_states` only carries read/snooze state.
 *
 * Branch rules:
 * - agent comments (`authorKind='agent'`) that have no `agent_completed`
 *   activity → `agent_comment`; the completion activity itself (keyed to
 *   its comment via `payload.commentId`) → `agent_completion`, so one
 *   completion produces exactly one item.
 * - `created` activities by an agent → `issue_created`; owner-created
 *   issues are excluded by definition (`actor_kind='agent'` only).
 * - `status_changed` by an agent → `agent_claimed` for the claim-shaped
 *   backlog/todo → in_progress transition, else `agent_status_changed`.
 *   Webhook-driven status changes need no branch: `pr_merged` activities
 *   are written in the same transaction that applies the `onPrMerged`
 *   status transition, so the merge item *is* the webhook status-change
 *   event (emitting both would double-count the badge).
 * - `pr_linked` by anyone but the owner → `pr_linked`. Rows predating
 *   `actor_kind` (null) are included: they can only be historical webhook
 *   or manual links, and surfacing them matches the feature's intent.
 * - `pr_merged` activities → `pr_merged` (only the webhook path writes
 *   them).
 */
function derivedEventsSql(): SQL {
  return sql`
    select 'comment'::inbox_source_kind as source_kind, c.id as source_id, c.issue_id as issue_id,
      'agent_comment'::text as event_kind, c.created_at as created_at,
      null::text as pull_request_url, null::text as from_status, null::text as to_status,
      c.id as comment_id
    from comments c
    where c.author_kind = 'agent'
      and not exists (
        select 1 from activities a
        where a.kind = 'agent_completed' and a.payload->>'commentId' = c.id::text
      )
    union all
    select 'activity'::inbox_source_kind, a.id, a.issue_id,
      'agent_completion'::text, a.created_at,
      null::text, null::text, null::text,
      (a.payload->>'commentId')::integer
    from activities a
    where a.kind = 'agent_completed'
    union all
    select 'activity'::inbox_source_kind, a.id, a.issue_id,
      'issue_created'::text, a.created_at,
      null::text, null::text, null::text, null::integer
    from activities a
    where a.kind = 'created' and a.actor_kind = 'agent'
    union all
    select 'activity'::inbox_source_kind, a.id, a.issue_id,
      case
        when a.payload->>'to' = 'in_progress'
          and a.payload->>'from' in ('backlog', 'todo')
        then 'agent_claimed'::text
        else 'agent_status_changed'::text
      end,
      a.created_at,
      null::text, a.payload->>'from', a.payload->>'to', null::integer
    from activities a
    where a.kind = 'status_changed' and a.actor_kind = 'agent'
    union all
    select 'activity'::inbox_source_kind, a.id, a.issue_id,
      'pr_linked'::text, a.created_at,
      a.payload->>'url', null::text, null::text, null::integer
    from activities a
    where a.kind = 'pr_linked' and (a.actor_kind is null or a.actor_kind <> 'user')
    union all
    select 'activity'::inbox_source_kind, a.id, a.issue_id,
      'pr_merged'::text, a.created_at,
      a.payload->>'url', null::text, null::text, null::integer
    from activities a
    where a.kind = 'pr_merged'
  `;
}

interface DerivedRow {
  source_kind: string;
  source_id: number;
  issue_id: number;
  event_kind: string;
  created_at: Date | string;
  pull_request_url: string | null;
  from_status: string | null;
  to_status: string | null;
  comment_id: number | null;
}

interface InboxListRow extends DerivedRow {
  issue_key: string;
  issue_title: string;
  issue_status: string;
  read_at: Date | string | null;
  snoozed_until: Date | string | null;
}

export function createInboxService(db: Db, deps?: InboxServiceDeps): InboxService {
  const now = deps?.now ?? (() => new Date());
  const derived = derivedEventsSql();

  async function findSourceOrThrow(
    executor: Db,
    sourceKind: InboxSourceKind,
    sourceId: number,
  ): Promise<void> {
    const result = await executor.execute(sql`
      select 1 as present from (${derived}) e
      where e.source_kind::text = ${sourceKind} and e.source_id = ${sourceId}
      limit 1
    `);
    const rows = (result as unknown as { rows: unknown[] }).rows;
    if (rows.length === 0) {
      throw new ApiError(404, `Inbox item ${sourceKind}:${sourceId} not found`);
    }
  }

  /**
   * Marks every given derived source read in one insert-select against the
   * shared UNION. Returns how many items transitioned unread → read inside
   * the same transaction (counted before the write, so a re-mark reports 0
   * and preserves the original `read_at`). `issueId` scopes the mark to a
   * single issue ("opening the issue marks its items read"); omitting it
   * marks the whole inbox.
   */
  async function markSourcesRead(issueId: number | null): Promise<number> {
    const at = now();
    const atIso = at.toISOString();
    return db.transaction(async (tx) => {
      const issueFilter = issueId === null ? sql`true` : sql`e.issue_id = ${issueId}`;
      const countResult = await tx.execute(sql`
        select count(*)::int as count
        from (${derived}) e
        left join inbox_states s
          on s.source_kind = e.source_kind and s.source_id = e.source_id
        where ${issueFilter} and s.read_at is null
      `);
      const newlyRead =
        Number((countResult as unknown as { rows: { count: number }[] }).rows[0]?.count ?? 0);

      await tx.execute(sql`
        insert into inbox_states (source_kind, source_id, read_at, created_at, updated_at)
        select e.source_kind, e.source_id, ${atIso}, ${atIso}, ${atIso}
        from (${derived}) e
        where ${issueFilter}
        on conflict (source_kind, source_id) do update
          set read_at = coalesce(inbox_states.read_at, excluded.read_at),
              updated_at = excluded.updated_at
      `);
      return newlyRead;
    });
  }

  async function listInbox(order: InboxOrder): Promise<InboxItem[]> {
    const orderBy =
      order === 'unread_first'
        ? sql`(s.read_at is not null) asc, e.created_at desc, e.source_id desc`
        : sql`e.created_at desc, e.source_id desc`;
    const result = await db.execute(sql`
      select e.source_kind, e.source_id, e.event_kind, e.issue_id, e.created_at,
        e.pull_request_url, e.from_status, e.to_status, e.comment_id,
        i.key as issue_key, i.title as issue_title, i.status as issue_status,
        s.read_at as read_at, s.snoozed_until as snoozed_until
      from (${derived}) e
      inner join issues i on i.id = e.issue_id
      left join inbox_states s
        on s.source_kind = e.source_kind and s.source_id = e.source_id
      where s.snoozed_until is null or s.snoozed_until <= ${now().toISOString()}
      order by ${orderBy}
    `);
    const rows = (result as unknown as { rows: InboxListRow[] }).rows;

    const commentIds = [
      ...new Set(
        rows
          .map((row) => (row.comment_id === null ? null : Number(row.comment_id)))
          .filter((id): id is number => id !== null),
      ),
    ];
    const snippetByCommentId = new Map<number, string>();
    if (commentIds.length > 0) {
      const commentRows = await db
        .select({ id: comments.id, bodyMd: comments.bodyMd })
        .from(comments)
        .where(inArray(comments.id, commentIds));
      for (const row of commentRows) snippetByCommentId.set(row.id, snippetOf(row.bodyMd));
    }

    return rows.map((row) => {
      const status = asIssueStatus(row.issue_status) ?? 'backlog';
      const kind = row.event_kind as InboxEventKind;
      const readAt = asDate(row.read_at);
      const commentId = row.comment_id === null ? null : Number(row.comment_id);
      return {
        sourceKind: row.source_kind as InboxSourceKind,
        sourceId: Number(row.source_id),
        kind,
        group: inboxGroupFor(kind, status),
        issue: {
          id: Number(row.issue_id),
          key: row.issue_key,
          title: row.issue_title,
          status,
        },
        snippet: commentId === null ? null : (snippetByCommentId.get(commentId) ?? null),
        pullRequestUrl: row.pull_request_url,
        fromStatus: asIssueStatus(row.from_status),
        toStatus: asIssueStatus(row.to_status),
        read: readAt !== null,
        readAt,
        snoozedUntil: asDate(row.snoozed_until),
        createdAt: asDate(row.created_at) ?? new Date(0),
      };
    });
  }

  async function getUnreadCount(): Promise<number> {
    // Counted directly over the derived UNION — the badge never loads the
    // inbox payload (issue rows, snippets) just to render a number.
    const result = await db.execute(sql`
      select count(*)::int as count
      from (${derived}) e
      left join inbox_states s
        on s.source_kind = e.source_kind and s.source_id = e.source_id
      where (s.snoozed_until is null or s.snoozed_until <= ${now().toISOString()})
        and s.read_at is null
    `);
    return Number((result as unknown as { rows: { count: number }[] }).rows[0]?.count ?? 0);
  }

  async function markItemRead(
    sourceKind: InboxSourceKind,
    sourceId: number,
  ): Promise<number> {
    await findSourceOrThrow(db, sourceKind, sourceId);
    const [existing] = await db
      .select({ readAt: inboxStates.readAt })
      .from(inboxStates)
      .where(and(eq(inboxStates.sourceKind, sourceKind), eq(inboxStates.sourceId, sourceId)))
      .limit(1);
    const at = now();
    await db
      .insert(inboxStates)
      .values({ sourceKind, sourceId, readAt: at })
      .onConflictDoUpdate({
        target: [inboxStates.sourceKind, inboxStates.sourceId],
        set: {
          readAt: sql`coalesce(${inboxStates.readAt}, excluded.read_at)`,
          updatedAt: at,
        },
      });
    return existing?.readAt ? 0 : 1;
  }

  async function markIssueRead(issueKey: string): Promise<number> {
    const key = normalizeKey(issueKey);
    const [issue] = key
      ? await db
          .select({ id: issues.id })
          .from(issues)
          .where(eq(issues.key, key))
          .limit(1)
      : [];
    if (!issue) throw new ApiError(404, `Issue ${key || issueKey} not found`);
    return markSourcesRead(issue.id);
  }

  async function markAllRead(): Promise<number> {
    return markSourcesRead(null);
  }

  async function snoozeItem(
    sourceKind: InboxSourceKind,
    sourceId: number,
    preset: SnoozePreset,
  ): Promise<number> {
    const parsed = snoozeInboxItemRequestSchema.safeParse({ preset });
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error));
    await findSourceOrThrow(db, sourceKind, sourceId);
    const at = now();
    const snoozedUntil = snoozeUntilForPreset(parsed.data.preset, at);
    await db
      .insert(inboxStates)
      .values({ sourceKind, sourceId, snoozedUntil })
      .onConflictDoUpdate({
        target: [inboxStates.sourceKind, inboxStates.sourceId],
        set: { snoozedUntil, updatedAt: at },
      });
    return 1;
  }

  async function getAttentionCount(): Promise<number> {
    return createWorkOverviewService(db, { now }).getAttentionCount();
  }

  return {
    listInbox,
    getUnreadCount,
    getAttentionCount,
    markItemRead,
    markIssueRead,
    markAllRead,
    snoozeItem,
  };
}
