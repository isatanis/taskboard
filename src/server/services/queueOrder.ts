import { asc, sql, type SQL } from 'drizzle-orm';
import { issues, workOrders } from '../db/schema.js';

const priorityRank = (priority: SQL) =>
  sql`case ${priority}::text when 'urgent' then 0 when 'high' then 1 when 'medium' then 2 when 'low' then 3 else 4 end`;

// Review and QA issues are created without a priority, so they borrow their
// source issue's. `least` keeps an owner's own higher priority on them.
const effectiveRank = sql`least(
  ${priorityRank(sql`${issues.priority}`)},
  coalesce(
    (select ${priorityRank(sql`"s"."priority"`)} from "review_requests" "rr" inner join "issues" "s" on "s"."id" = "rr"."source_issue_id" where "rr"."review_order_id" = ${workOrders.id}),
    (select ${priorityRank(sql`"s"."priority"`)} from "qa_requests" "qr" inner join "issues" "s" on "s"."id" = "qr"."source_issue_id" where "qr"."qa_order_id" = ${workOrders.id}),
    4
  )
)`;

// Finish what is started: review and QA, then the replacement of a delivered
// order (changes requested, CI, conflict), then first attempts.
const stageRank = sql`case
  when ${workOrders.kind}::text in ('review', 'qa') then 0
  when exists (select 1 from "work_orders" "prev" inner join "deliveries" "d" on "d"."order_id" = "prev"."id" where "prev"."issue_id" = ${workOrders.issueId} and "prev"."kind" = ${workOrders.kind} and "prev"."state"::text = 'superseded') then 1
  else 2
end`;

/**
 * The one order in which queued work is handed out and listed. Requires a
 * query over `work_orders` joined to `issues`.
 */
export const workQueueOrder: SQL[] = [
  // Urgent work is never passed by non-urgent finishing work.
  sql`(${effectiveRank} > 0) asc`,
  asc(stageRank),
  asc(effectiveRank),
  asc(workOrders.approvedAt),
  asc(workOrders.id),
];
