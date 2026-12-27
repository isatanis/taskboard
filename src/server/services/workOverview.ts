import { loadWaitingContext, waitingReason } from './waitingReasons.js';
import { asc, desc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  agentRuns,
  agents,
  deliveries,
  deliveryArtifacts,
  issueLinks,
  issueQuestions,
  issues,
  projects,
  projectFactoryProfiles,
  repositories,
  workOrders,
} from '../db/schema.js';
import { factoryRoleAllowsKind } from '../lib/factoryRole.js';
import {
  agentMatchesModelPolicy,
  requiredProfileIds,
} from '../lib/modelPolicy.js';
import { loadNoChecksDeliveryIds } from './mergeWait.js';
import { isExpiredByClock } from './runs.js';
import { createReconcileDeliveryService, manualAcceptBlockedReasons } from './reconcileDelivery.js';
import {
  probeMandatoryContextBudget,
  type ContextBudgetProbeResult,
} from './workContext.js';
import type {
  AgentRunState,
  DeliveryCheck,
  ExecutionMode,
  IssueStatus,
  OnPrMerged,
  Priority,
  StartMode,
  WorkOrderKind,
  WorkOrderState,
  WorkOverviewAttentionKind,
  WorkOverviewItem,
  WorkOverviewResponse,
  WorkOverviewSection,
} from '../../shared/contracts.js';
import { workQueueOrder } from './queueOrder.js';

/** Per-section page bound for the operator overview (6A). */
export const WORK_OVERVIEW_SECTION_LIMIT = 25;
/** How long an accepted order stays in `recentlyAccepted`. */
export const RECENTLY_ACCEPTED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Bound on side-effect-free budget probes per overview request (6A
 * review fix): only otherwise-ready candidates are probed, in
 * queue order (`workQueueOrder`), so the
 * next-claimed candidates are verified first and the cost of the
 * extra per-order mandatory assembly stays capped. Candidates past
 * the cap keep their structural `ready` label unprobed — the seam to
 * raise is this constant (or pushing the probe into the load batch).
 */
export const CONTEXT_BUDGET_PROBE_CAP = 25;

export const WORK_OVERVIEW_SECTIONS: readonly WorkOverviewSection[] = [
  'needsAttention',
  'running',
  'ready',
  'delivered',
  'recentlyAccepted',
];

export interface WorkOverviewInput {
  limit?: number;
  offsets?: Partial<Record<WorkOverviewSection, number>>;
}

export interface WorkOverviewServiceDeps {
  now?: () => Date;
}

export interface WorkOverviewService {
  getOverview(input?: WorkOverviewInput): Promise<WorkOverviewResponse>;
  getAttentionCount(): Promise<number>;
  /** Every classified issue, unpaged. */
  listItems(): Promise<WorkOverviewItem[]>;
}

/** Minimal snapshot facts the classifier needs (criteria/roles/repos). */
export interface WorkOverviewSnapshotFacts {
  criteria: { id: string; text: string }[];
  requiredArtifactRoles: { role: string; kind: string; repositoryId?: number }[];
  allowedRepositoryIds: number[];
  requiresHumanReview: boolean;
  modelPolicy?: import('../../shared/contracts.js').ModelPolicy | null;
}

export interface WorkOverviewOrderFacts {
  id: number;
  state: WorkOrderState;
  kind: WorkOrderKind;
  scopeVersion: number;
  snapshot: WorkOverviewSnapshotFacts;
  holdReason: string | null;
  retryAt: Date | null;
  approvedAt: Date;
  submittedAt: Date | null;
  acceptedAt: Date | null;
}

export interface WorkOverviewRunFacts {
  id: number;
  attempt: number;
  state: AgentRunState;
  failureCode?: string | null;
  agentDisplayName: string;
  startedAt: Date;
  heartbeatAt: Date | null;
  expiresAt: Date | null;
}

/**
 * Everything the primary-location derivation decides from, read at
 * overview time. `manualBlockedReasons` is the 4B verdict minus the
 * auto-only reasons (submitted orders only, null otherwise) and
 * `missingRepositoryIds` is the structural half of the 2C/5A
 * eligibility predicate — agent allowlists, capabilities and capacity
 * are per-agent facts an operator overview cannot claim, so they are
 * deliberately absent here.
 */
export interface WorkOverviewFacts {
  now: Date;
  issue: {
    id: number;
    key: string;
    title: string;
    status: IssueStatus;
    priority: Priority;
    assigneeKind: 'unassigned' | 'user' | 'agent';
    scopeVersion: number;
    startMode?: StartMode;
  };
  project: {
    id: number;
    keyPrefix: string;
    executionMode: ExecutionMode;
    onPrMerged: OnPrMerged;
  };
  order: WorkOverviewOrderFacts | null;
  run: WorkOverviewRunFacts | null;
  openQuestion: { id: number; questionMd: string; runId: number | null } | null;
  delivery: {
    id: number;
    checks: DeliveryCheck[];
    artifacts: { role: string; kind: string; value: string }[];
  } | null;
  manualBlockedReasons: string[] | null;
  /**
   * Auto-merge is waiting because no check passed on the delivered head.
   * Optional so hand-built facts in tests need not provide it.
   */
  mergeNeedsChecks?: boolean;
  unmetPredecessors: { id: number; key: string; title: string; status: IssueStatus }[];
  duplicateOf: { id: number; key: string; title: string; status: IssueStatus } | null;
  missingRepositoryIds: number[];
  /**
   * Required strict model-profile ids no registered enabled agent
   * carries for this order kind (7A); empty when a matching profile
   * is registered or the order carries no policy. Optional so
   * hand-built facts in tests need not provide it.
   */
  unavailableModelProfiles?: string[];
  /**
   * Mandatory-context budget probe result (6A review fix), filled only
   * for otherwise-ready candidates. Absent/null means unprobed — the
   * classifier must not invent a hold (or clear one) from no fact.
   */
  contextBudget?: ContextBudgetProbeResult | null;
  /**
   * Whether the project currently has a factory profile. Optional so
   * hand-built facts in tests need not provide it; absent is treated
   * as unknown (not a missing-profile hold).
   */
  hasFactoryProfile?: boolean;
}

export interface WorkOverviewClassification {
  section: WorkOverviewSection;
  attentionKind: WorkOverviewAttentionKind | null;
  summary: string;
  blocker: string | null;
}

function truncate(text: string, maxChars: number): string {
  const flat = text.trim().replace(/\s+/g, ' ');
  return flat.length > maxChars ? `${flat.slice(0, maxChars).trimEnd()}…` : flat;
}

const HARD_EVIDENCE_REASONS: ReadonlySet<string> = new Set([
  'checks_not_passing',
  'missing_artifact',
  'no_delivery',
  'scope_changed',
  'open_decision',
  'prerequisite_unmet',
  'duplicate_unresolved',
  'project_not_managed',
  'issue_not_in_review',
  'order_not_submitted',
]);

/** Human-readable expansion of one manual-acceptance gate reason. */
function expandBlockedReason(reason: string, facts: WorkOverviewFacts): string {
  const { order, delivery, issue, project } = facts;
  switch (reason) {
    case 'checks_not_passing': {
      const failing = (delivery?.checks ?? [])
        .filter((check) => check.result !== 'pass')
        .map((check) => check.criterionId);
      return failing.length > 0
        ? `Criterion ${failing.join(', ')} not passing`
        : 'Checks not passing';
    }
    case 'missing_artifact': {
      const present = new Map((delivery?.artifacts ?? []).map((a) => [a.role, a.kind]));
      const missing = (order?.snapshot.requiredArtifactRoles ?? [])
        .filter((role) => present.get(role.role) !== role.kind)
        .map((role) => role.role);
      return missing.length > 0
        ? `Missing artifact role ${missing.join(', ')}`
        : 'Missing required artifact';
    }
    case 'required_pr_unverified': {
      const roles = (order?.snapshot.requiredArtifactRoles ?? [])
        .filter((role) => role.kind === 'pr')
        .map((role) => role.role);
      return roles.length > 0
        ? `Waiting on verified merge for role ${roles.join(', ')}`
        : 'Waiting on verified merge';
    }
    case 'scope_changed':
      return `Scope changed (order v${String(order?.scopeVersion ?? '?')}, current v${String(issue.scopeVersion)})`;
    case 'prerequisite_unmet':
      return `Prerequisite not done: ${facts.unmetPredecessors.map((p) => p.key).join(', ') || 'unmet predecessor'}`;
    case 'duplicate_unresolved':
      return facts.duplicateOf !== null
        ? `Duplicate of ${facts.duplicateOf.key} is unresolved`
        : 'Duplicate link unresolved';
    case 'project_not_managed':
      return `Project is ${project.executionMode}, not managed`;
    case 'issue_not_in_review':
      return `Issue is ${issue.status}, not review`;
    case 'no_delivery':
      return 'No delivery recorded';
    case 'open_decision':
      return 'An open decision blocks acceptance';
    case 'refinement_proposal':
      return 'Refinement proposal awaiting owner preview';
    default:
      return reason;
  }
}

/**
 * The one primary location for an issue, by the 6A priority chain:
 * open question → held/expired → owner review or failed evidence →
 * active → eligible → waiting on merge → accepted. Returns null for
 * issues the operator home deliberately omits (no current order and no
 * open question, paused admissions, stale non-queued rows, acceptances
 * older than the recent window). Pure: the same facts 2C/5A check at
 * acquisition, without claiming anything.
 */
export function classifyWorkOverviewItem(
  facts: WorkOverviewFacts,
): WorkOverviewClassification | null {
  const { issue, project, order, run, openQuestion } = facts;
  const at = facts.now;

  if (openQuestion !== null) {
    return {
      section: 'needsAttention',
      attentionKind: 'open_question',
      summary: `Waiting for the owner to answer: ${truncate(openQuestion.questionMd, 140)}`,
      blocker: 'Owner answer',
    };
  }

  if (order?.state === 'held') {
    // A context-budget hold (I4) is named for what the owner must do,
    // not left as the raw reason code its summary would otherwise show.
    const detail =
      order.holdReason === 'context_budget_exceeded'
        ? 'On hold — required context exceeds the 24 KiB budget; consolidate with the owner'
        : order.holdReason === 'deploy_not_observed'
          ? 'On hold (deploy_not_observed) — the deployed app never reported the merged commit or a newer one containing it; check the deploy and the health URL, then retry QA'
        : order.holdReason === 'usage_limit_repeated'
          ? 'On hold (usage_limit_repeated) — every recent attempt ended on an agent account limit; check the account and the runner log, then retry'
        : order.holdReason === 'factory_cycle_cap'
          ? 'On hold (factory_cycle_cap)'
          : order.holdReason === 'factory_review_inconclusive'
            ? 'On hold (factory_review_inconclusive)'
            : order.holdReason !== null && order.holdReason !== ''
              ? `On hold (${order.holdReason})`
              : 'On hold';
    const unmet =
      facts.unmetPredecessors.length > 0
        ? `; prerequisite not done: ${facts.unmetPredecessors.map((p) => p.key).join(', ')}`
        : '';
    return {
      section: 'needsAttention',
      attentionKind: 'held',
      summary: `${detail}${unmet}`,
      blocker: order.holdReason ?? 'held',
    };
  }

  if (order?.state === 'waiting_answer') {
    // An open question would have matched above; a waiting_answer order
    // without one has nothing answerable left — surface it for a human.
    return {
      section: 'needsAttention',
      attentionKind: 'held',
      summary: 'Waiting for an answer, but no open question remains',
      blocker: 'waiting_answer without an open question',
    };
  }

  if (run !== null && run.state === 'running' && isExpiredByClock(run, at)) {
    return {
      section: 'needsAttention',
      attentionKind: 'expired_run',
      summary: `Attempt ${String(run.attempt)} by ${run.agentDisplayName} expired at ${run.expiresAt?.toISOString() ?? 'its deadline'}`,
      blocker: `Run #${String(run.id)} lease expired`,
    };
  }

  if (order?.state === 'submitted') {
    // A submitted review order's verdict is a recorded fact, never an
    // owner-acceptance item (Fix D I6): the review issue has no valid
    // owner action (its verdict cannot be accepted as implementation),
    // so decided reviews are excluded here rather than shown awaiting
    // the owner. The SOURCE issue carries the acceptance action.
    if (order.kind === 'review') {
      return null;
    }
    // Refinement deliveries are proposals awaiting owner preview,
    // not deliveries awaiting acceptance or a merge (7B).
    if (order.kind === 'refine') {
      return {
        section: 'needsAttention',
        attentionKind: 'owner_review',
        summary:
          facts.delivery !== null
            ? `Refinement proposal from delivery #${String(facts.delivery.id)} awaiting owner preview`
            : `Refinement order #${String(order.id)} awaiting owner preview`,
        blocker: 'Owner proposal preview',
      };
    }
    const manual = facts.manualBlockedReasons ?? [];
    const hard = manual.filter((reason) => HARD_EVIDENCE_REASONS.has(reason));
    if (hard.length > 0) {
      return {
        section: 'needsAttention',
        attentionKind: 'failed_evidence',
        summary: `Delivery needs revision: ${hard.map((r) => expandBlockedReason(r, facts)).join('; ')}`,
        blocker: hard.map((r) => expandBlockedReason(r, facts)).join('; '),
      };
    }
    if (manual.length === 0) {
      const unobserved =
        order.kind === 'qa'
          ? (facts.delivery?.checks ?? [])
              .filter((check) => check.result === 'unknown')
              .map((check) => check.criterionId)
          : [];
      if (unobserved.length > 0) {
        return {
          section: 'needsAttention',
          attentionKind: 'owner_review',
          summary: `QA could not observe criterion ${unobserved.join(', ')}; read its report, then accept it`,
          blocker: 'Owner acceptance',
        };
      }
      return {
        section: 'needsAttention',
        attentionKind: 'owner_review',
        summary:
          facts.delivery !== null
            ? `Delivery #${String(facts.delivery.id)} awaiting owner acceptance`
            : `Order #${String(order.id)} awaiting owner acceptance`,
        blocker: 'Owner acceptance',
      };
    }
    // Only `required_pr_unverified` remains. A head no check passed on will
    // not be auto-merged, so it needs the owner rather than patience.
    if (facts.mergeNeedsChecks === true) {
      return {
        section: 'needsAttention',
        attentionKind: 'owner_review',
        summary:
          'No check has passed on the pull request head, so it will not be auto-merged; merge it yourself if no checks are coming',
        blocker: 'No passing checks',
      };
    }
    // Checks pass, evidence is complete, and the merge simply has not been
    // verified yet.
    return {
      section: 'delivered',
      attentionKind: null,
      summary: manual.map((r) => expandBlockedReason(r, facts)).join('; '),
      blocker: manual.map((r) => expandBlockedReason(r, facts)).join('; '),
    };
  }

  if (run !== null && run.state === 'running') {
    return {
      section: 'running',
      attentionKind: null,
      summary: `Attempt ${String(run.attempt)} by ${run.agentDisplayName} is running`,
      blocker: null,
    };
  }

  if (order?.state === 'accepted') {
    if (
      order.acceptedAt !== null &&
      at.getTime() - order.acceptedAt.getTime() >= 0 &&
      at.getTime() - order.acceptedAt.getTime() <= RECENTLY_ACCEPTED_WINDOW_MS
    ) {
      return {
        section: 'recentlyAccepted',
        attentionKind: null,
        summary: `Accepted delivery #${String(facts.delivery?.id ?? '?')}`,
        blocker: null,
      };
    }
    return null;
  }

  if (order === null || (order.state !== 'queued' && order.state !== 'retry_wait')) {
    return null;
  }
  if (project.executionMode !== 'managed') {
    // Paused admits no new work by operator choice: queued work there
    // is dormant, neither ready nor an attention item.
    return null;
  }
  if (
    issue.status !== 'backlog' &&
    !(issue.status === 'todo' && issue.assigneeKind === 'agent')
  ) {
    return null;
  }
  if (order.scopeVersion !== issue.scopeVersion) {
    return {
      section: 'needsAttention',
      attentionKind: 'scope_changed',
      summary: `Approved scope v${String(order.scopeVersion)} is stale; current scope is v${String(issue.scopeVersion)}`,
      blocker: `Scope v${String(order.scopeVersion)} ≠ v${String(issue.scopeVersion)}`,
    };
  }
  if (facts.unmetPredecessors.length > 0) {
    const names = facts.unmetPredecessors
      .map((p) => `${p.key} (${p.status})`)
      .join(', ');
    return {
      section: 'needsAttention',
      attentionKind: 'dependency_waiting',
      summary: `Waiting on prerequisite ${names}`,
      blocker: `Blocked by ${names}`,
    };
  }
  if (facts.duplicateOf !== null) {
    return {
      section: 'needsAttention',
      attentionKind: 'duplicate_of',
      summary: `Duplicate of ${facts.duplicateOf.key}; automatic selection is disabled`,
      blocker: `Duplicate of ${facts.duplicateOf.key}`,
    };
  }
  if (facts.missingRepositoryIds.length > 0) {
    return {
      section: 'needsAttention',
      attentionKind: 'missing_repository',
      summary: `Approved repositories no longer exist: #${facts.missingRepositoryIds.join(', #')}`,
      blocker: `Missing repositories #${facts.missingRepositoryIds.join(', #')}`,
    };
  }
  if ((facts.unavailableModelProfiles ?? []).length > 0) {
    // Strict work (7A) whose required profile no registered enabled
    // agent carries: it stays queued and says so — acquisition would
    // refuse every other profile, never substitute one.
    const ids = facts.unavailableModelProfiles!.join(', ');
    return {
      section: 'needsAttention',
      attentionKind: 'model_profile_unavailable',
      summary: `No registered agent carries the required model profile ${ids}; a different profile is never substituted`,
      blocker: `Waiting for model profile ${ids}`,
    };
  }
  if (
    order.state === 'retry_wait' &&
    order.retryAt !== null &&
    order.retryAt.getTime() > at.getTime()
  ) {
    return {
      section: 'needsAttention',
      attentionKind: 'retry_cooldown',
      summary:
        run?.failureCode === 'usage_limit'
          ? `Re-queued after an agent account limit; claimable from ${order.retryAt.toISOString()}`
          : `Retry due at ${order.retryAt.toISOString()} after failure`,
      blocker: `Retry at ${order.retryAt.toISOString()}`,
    };
  }
  if (facts.contextBudget?.exceeds === true) {
    // Acquisition would fail this order with CONTEXT_BUDGET_EXCEEDED
    // on every attempt (mandatory decisions/handoff outgrew the
    // prompt budget after approval) — surface the hold instead of
    // labelling it ready for an agent that can never start.
    return {
      section: 'needsAttention',
      attentionKind: 'context_budget_hold',
      summary: `Required context is ${String(facts.contextBudget.mandatoryBytes)} bytes, over the 24 KiB budget — consolidate with owner`,
      blocker: `Mandatory context ${String(facts.contextBudget.mandatoryBytes)} bytes over ${String(facts.contextBudget.budgetBytes)}-byte budget`,
    };
  }
  return {
    section: 'ready',
    attentionKind: null,
    summary: 'Ready for an eligible agent',
    blocker: null,
  };
}

/** One bounded page of an already-sorted section, with its continuation. */
export function paginateWorkOverviewSection<T>(
  sortedItems: readonly T[],
  offset: number,
  limit: number,
): { items: T[]; total: number; nextOffset: number | null } {
  const safeOffset = Math.max(0, Math.floor(offset));
  const safeLimit = Math.max(1, Math.floor(limit));
  const items = sortedItems.slice(safeOffset, safeOffset + safeLimit);
  const next = safeOffset + items.length;
  return {
    items: [...items],
    total: sortedItems.length,
    nextOffset: next < sortedItems.length ? next : null,
  };
}

const PRIORITY_RANK: Record<Priority, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
  none: 4,
};

const ATTENTION_RANK: Record<WorkOverviewAttentionKind, number> = {
  open_question: 0,
  held: 1,
  expired_run: 2,
  failed_evidence: 3,
  owner_review: 4,
  context_budget_hold: 5,
  scope_changed: 6,
  dependency_waiting: 7,
  duplicate_of: 8,
  missing_repository: 9,
  retry_cooldown: 10,
  model_profile_unavailable: 11,
  missing_factory_profile: 12,
};

function byPriorityThenId(
  a: WorkOverviewItem,
  b: WorkOverviewItem,
): number {
  return (
    PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.issueId - b.issueId
  );
}

function sortSectionItems(
  section: WorkOverviewSection,
  items: WorkOverviewItem[],
  queuePosition: ReadonlyMap<number, number>,
): WorkOverviewItem[] {
  const sorted = [...items];
  switch (section) {
    case 'needsAttention':
      sorted.sort(
        (a, b) =>
          (a.attentionKind === null ? 99 : ATTENTION_RANK[a.attentionKind]) -
            (b.attentionKind === null ? 99 : ATTENTION_RANK[b.attentionKind]) ||
          byPriorityThenId(a, b),
      );
      break;
    case 'running':
      sorted.sort((a, b) => {
        const ax = a.run?.expiresAt ?? null;
        const bx = b.run?.expiresAt ?? null;
        if (ax !== null && bx !== null && ax !== bx) return ax < bx ? -1 : 1;
        if (ax === null && bx !== null) return 1;
        if (bx === null && ax !== null) return -1;
        return a.issueId - b.issueId;
      });
      break;
    case 'ready':
      sorted.sort(
        (a, b) => (queuePosition.get(a.order?.id ?? 0) ?? 0) - (queuePosition.get(b.order?.id ?? 0) ?? 0),
      );
      break;
    case 'delivered':
      sorted.sort((a, b) => {
        const as = a.order?.submittedAt ?? null;
        const bs = b.order?.submittedAt ?? null;
        if (as !== null && bs !== null && as !== bs) return as < bs ? -1 : 1;
        if (as === null && bs !== null) return 1;
        if (bs === null && as !== null) return -1;
        return a.issueId - b.issueId;
      });
      break;
    case 'recentlyAccepted':
      sorted.sort((a, b) => {
        const aa = a.order?.acceptedAt ?? '';
        const ba = b.order?.acceptedAt ?? '';
        if (aa !== ba) return aa > ba ? -1 : 1;
        return (b.order?.id ?? 0) - (a.order?.id ?? 0) || a.issueId - b.issueId;
      });
      break;
  }
  return sorted;
}

type IssueRow = typeof issues.$inferSelect;
type OrderRow = typeof workOrders.$inferSelect;

/**
 * Operator overview (6A): a read-only derivation over existing facts.
 * Nothing here claims, accepts, expires or launches work — reads only
 * compute effective expiry, exactly like the acquisition peek. The
 * submitted gate verdicts come from the 4B reconciler's own evaluator
 * so the overview can never disagree with acceptance.
 */
export function createWorkOverviewService(
  db: Db,
  deps?: WorkOverviewServiceDeps,
): WorkOverviewService {
  const now = deps?.now ?? (() => new Date());
  const reconciler = createReconcileDeliveryService(db, { now });

  async function classifyAll(): Promise<{
    items: WorkOverviewItem[];
    queuePosition: Map<number, number>;
    orderById: Map<number, OrderRow>;
    existingRepoIds: Set<number>;
  }> {
    const at = now();
    const [projectRows, issueRows, orderRows, runRows, questionRows, deliveryRows, linkRows, repoRows, agentRows, factoryProfileRows] =
      await Promise.all([
        db.select().from(projects),
        db.select().from(issues).orderBy(asc(issues.id)),
        db.select().from(workOrders).orderBy(desc(workOrders.id)),
        db
          .select()
          .from(agentRuns)
          .orderBy(desc(agentRuns.attempt), desc(agentRuns.id)),
        db.select().from(issueQuestions).where(eq(issueQuestions.status, 'open')),
        db.select().from(deliveries).orderBy(desc(deliveries.id)),
        db.select().from(issueLinks),
        db.select({ id: repositories.id }).from(repositories),
        db.select().from(agents),
        db.select({ projectId: projectFactoryProfiles.projectId }).from(projectFactoryProfiles),
      ]);
    const queueRows = await db
      .select({ id: workOrders.id })
      .from(workOrders)
      .innerJoin(issues, eq(workOrders.issueId, issues.id))
      .where(inArray(workOrders.state, ['queued', 'retry_wait']))
      .orderBy(...workQueueOrder);
    const queuePosition = new Map(queueRows.map((row, index) => [row.id, index]));
    const factoryProjectIds = new Set(factoryProfileRows.map((row) => row.projectId));
    // Enabled registered profiles (7A): the overview's structural
    // half of the profile gate — an order whose policy no enabled
    // agent matches waits with the reason named, like budget holds.
    const enabledAgents = agentRows.filter((a) => a.enabled);
    const unavailableFor = (order: OrderRow | null): string[] => {
      if (order === null || !order.snapshot.modelPolicy) return [];
      const matched = enabledAgents.some(
        (agent) =>
          factoryRoleAllowsKind(agent.factoryRole, order.kind) &&
          agentMatchesModelPolicy(order.snapshot.modelPolicy, agent.modelProfile, order.kind),
      );
      return matched ? [] : requiredProfileIds(order.snapshot.modelPolicy);
    };

    const projectById = new Map(projectRows.map((p) => [p.id, p]));
    const existingRepoIds = new Set(repoRows.map((r) => r.id));
    const issueById = new Map(issueRows.map((i) => [i.id, i]));

    const ordersByIssue = new Map<number, OrderRow[]>();
    for (const order of orderRows) {
      const list = ordersByIssue.get(order.issueId) ?? [];
      list.push(order);
      ordersByIssue.set(order.issueId, list);
    }
    const currentOrderOf = (issueId: number): OrderRow | null => {
      const orders = ordersByIssue.get(issueId) ?? [];
      const live = orders.find(
        (o) => o.state !== 'accepted' && o.state !== 'superseded' && o.state !== 'cancelled',
      );
      return live ?? orders[0] ?? null;
    };

    const lastRunByOrder = new Map<number, (typeof runRows)[number]>();
    for (const run of runRows) {
      if (!lastRunByOrder.has(run.orderId)) lastRunByOrder.set(run.orderId, run);
    }
    const questionByIssue = new Map(questionRows.map((q) => [q.issueId, q]));
    const deliveryByOrder = new Map<number, (typeof deliveryRows)[number]>();
    for (const delivery of deliveryRows) {
      if (!deliveryByOrder.has(delivery.orderId)) deliveryByOrder.set(delivery.orderId, delivery);
    }
    const deliveryIds = [...deliveryByOrder.values()].map((d) => d.id);
    const artifactRows =
      deliveryIds.length > 0
        ? await db
            .select()
            .from(deliveryArtifacts)
            .where(inArray(deliveryArtifacts.deliveryId, deliveryIds))
            .orderBy(asc(deliveryArtifacts.id))
        : [];
    const artifactsByDelivery = new Map<number, typeof artifactRows>();
    for (const artifact of artifactRows) {
      const list = artifactsByDelivery.get(artifact.deliveryId) ?? [];
      list.push(artifact);
      artifactsByDelivery.set(artifact.deliveryId, list);
    }

    const noChecksDeliveryIds = await loadNoChecksDeliveryIds(db, deliveryIds);

    const unmetByIssue = new Map<number, IssueRow[]>();
    const duplicateByIssue = new Map<number, IssueRow>();
    for (const link of linkRows) {
      if (link.kind === 'blocks') {
        const predecessor = issueById.get(link.sourceId);
        if (predecessor && predecessor.status !== 'done') {
          const list = unmetByIssue.get(link.targetId) ?? [];
          list.push(predecessor);
          unmetByIssue.set(link.targetId, list);
        }
      } else if (link.kind === 'duplicate_of') {
        const canonical = issueById.get(link.targetId);
        if (canonical) duplicateByIssue.set(link.sourceId, canonical);
      }
    }
    for (const list of unmetByIssue.values()) list.sort((a, b) => a.id - b.id);

    // Submitted verdicts through the reconciler's evaluator (locks one
    // order chain at a time; reads never mutate).
    const manualByOrder = new Map<number, string[]>();
    for (const issue of issueRows) {
      const order = currentOrderOf(issue.id);
      if (order !== null && order.state === 'submitted') {
        const outcome = await reconciler.evaluateDelivery(order.id);
        manualByOrder.set(order.id, manualAcceptBlockedReasons(outcome.blockedReasons));
      }
    }

    const records: {
      facts: WorkOverviewFacts;
      step: boolean;
      buildItem: (classification: WorkOverviewClassification) => WorkOverviewItem;
    }[] = [];
    for (const issue of issueRows) {
      const project = projectById.get(issue.projectId);
      if (!project) continue;
      const order = currentOrderOf(issue.id);
      const openQuestion = questionByIssue.get(issue.id) ?? null;
      // Legacy issues surface only through an open question; everything
      // else in the overview is managed-family work.
      if (project.executionMode === 'legacy' && openQuestion === null) continue;

      const deliveryRow = order !== null ? (deliveryByOrder.get(order.id) ?? null) : null;
      const runRow = order !== null ? (lastRunByOrder.get(order.id) ?? null) : null;
      const unmet = unmetByIssue.get(issue.id) ?? [];
      const duplicate = duplicateByIssue.get(issue.id) ?? null;
      const missingRepositoryIds =
        order !== null
          ? (order.snapshot.allowedRepositoryIds ?? []).filter(
              (id) => !existingRepoIds.has(id),
            )
          : [];

      const source =
        issue.sourceIssueId !== null ? (issueById.get(issue.sourceIssueId) ?? null) : null;
      const displayKey = source?.key ?? issue.key;
      const displayTitle = source?.title ?? issue.title;

      const facts: WorkOverviewFacts = {
        now: at,
        issue: {
          id: issue.id,
          key: displayKey,
          title: displayTitle,
          status: issue.status,
          priority: issue.priority,
          assigneeKind: issue.assigneeKind,
          scopeVersion: issue.scopeVersion,
          startMode: issue.startMode,
        },
        project: {
          id: project.id,
          keyPrefix: project.keyPrefix,
          executionMode: project.executionMode as ExecutionMode,
          onPrMerged: project.onPrMerged as OnPrMerged,
        },
        order:
          order !== null
            ? {
                id: order.id,
                state: order.state,
                kind: order.kind,
                scopeVersion: order.scopeVersion,
                snapshot: {
                  criteria: order.snapshot.criteria,
                  requiredArtifactRoles: order.snapshot.requiredArtifactRoles,
                  allowedRepositoryIds: order.snapshot.allowedRepositoryIds ?? [],
                  requiresHumanReview: order.snapshot.requiresHumanReview,
                  modelPolicy: order.snapshot.modelPolicy ?? null,
                },
                holdReason: order.holdReason,
                retryAt: order.retryAt,
                approvedAt: order.approvedAt,
                submittedAt: order.submittedAt,
                acceptedAt: order.acceptedAt,
              }
            : null,
        run:
          runRow !== null
            ? {
                id: runRow.id,
                attempt: runRow.attempt,
                state: runRow.state,
                failureCode: runRow.failureCode,
                agentDisplayName: runRow.agentDisplayName,
                startedAt: runRow.startedAt,
                heartbeatAt: runRow.heartbeatAt,
                expiresAt: runRow.expiresAt,
              }
            : null,
        openQuestion:
          openQuestion !== null
            ? { id: openQuestion.id, questionMd: openQuestion.questionMd, runId: openQuestion.runId }
            : null,
        delivery:
          deliveryRow !== null
            ? {
                id: deliveryRow.id,
                checks: deliveryRow.checks,
                artifacts: (artifactsByDelivery.get(deliveryRow.id) ?? []).map((a) => ({
                  role: a.role,
                  kind: a.kind,
                  value: a.value,
                })),
              }
            : null,
        manualBlockedReasons: order !== null ? (manualByOrder.get(order.id) ?? null) : null,
        mergeNeedsChecks: deliveryRow !== null && noChecksDeliveryIds.has(deliveryRow.id),
        unmetPredecessors: unmet.map((p) => ({
          id: p.id,
          key: p.key,
          title: p.title,
          status: p.status,
        })),
        duplicateOf: duplicate
          ? { id: duplicate.id, key: duplicate.key, title: duplicate.title, status: duplicate.status }
          : null,
        missingRepositoryIds,
        unavailableModelProfiles: unavailableFor(order),
        hasFactoryProfile: factoryProjectIds.has(project.id),
      };

      records.push({
        facts,
        step: issue.kind !== 'task',
        buildItem: (classification) => {
          const checkByCriterion = new Map(
            (deliveryRow?.checks ?? []).map((check) => [check.criterionId, check.result]),
          );
          return {
        issueId: issue.id,
        issueKey: displayKey,
        title: displayTitle,
        status: issue.status,
        priority: issue.priority,
        projectId: project.id,
        projectKeyPrefix: project.keyPrefix,
        executionMode: project.executionMode as ExecutionMode,
        section: classification.section,
        attentionKind: classification.attentionKind,
        summary: classification.summary,
        blocker: classification.blocker,
        order:
          order !== null
            ? {
                id: order.id,
                state: order.state,
                kind: order.kind,
                scopeVersion: order.scopeVersion,
                holdReason: order.holdReason,
                retryAt: order.retryAt?.toISOString() ?? null,
                approvedAt: order.approvedAt.toISOString(),
                submittedAt: order.submittedAt?.toISOString() ?? null,
                acceptedAt: order.acceptedAt?.toISOString() ?? null,
              }
            : null,
        run:
          runRow !== null
            ? {
                id: runRow.id,
                attempt: runRow.attempt,
                actor: runRow.agentDisplayName,
                state: runRow.state,
                startedAt: runRow.startedAt.toISOString(),
                heartbeatAt: runRow.heartbeatAt?.toISOString() ?? null,
                expiresAt: runRow.expiresAt?.toISOString() ?? null,
              }
            : null,
        question:
          openQuestion !== null
            ? { id: openQuestion.id, runId: openQuestion.runId, questionMd: openQuestion.questionMd }
            : null,
        delivery:
          deliveryRow !== null
            ? {
                id: deliveryRow.id,
                runId: deliveryRow.runId,
                orderId: deliveryRow.orderId,
                scopeVersion: deliveryRow.scopeVersion,
                summary: deliveryRow.summary,
                checks: deliveryRow.checks,
                artifacts: (artifactsByDelivery.get(deliveryRow.id) ?? []).map((a) => ({
                  role: a.role,
                  kind: a.kind,
                  value: a.value,
                  repositoryId: a.repositoryId,
                  pullRequestId: a.pullRequestId,
                  headSha: a.headSha,
                })),
                createdAt: deliveryRow.createdAt.toISOString(),
              }
            : null,
        criteria:
          order !== null
            ? order.snapshot.criteria.map((criterion) => ({
                id: criterion.id,
                text: criterion.text,
                result: checkByCriterion.get(criterion.id) ?? null,
              }))
            : [],
        waiting: null,
        dependencies: unmet.map((p) => ({
          issueId: p.id,
          key: p.key,
          title: p.title,
          status: p.status,
        })),
        duplicateOf: duplicate
          ? {
              issueId: duplicate.id,
              key: duplicate.key,
              title: duplicate.title,
              status: duplicate.status,
            }
          : null,
          };
        },
      });
    }

    // Budget probe (6A review fix): only otherwise-ready candidates,
    // in deterministic ready order, capped per request. Candidates
    // past the cap keep their structural label (documented seam at
    // CONTEXT_BUDGET_PROBE_CAP). A probe race (order deleted between
    // the batch load and the probe) leaves the candidate unprobed
    // rather than failing the whole overview.
    const classifications = records.map((record) =>
      classifyWorkOverviewItem(record.facts),
    );
    const readyIndexes = classifications
      .map((classification, index) =>
        classification?.section === 'ready' ? index : -1,
      )
      .filter((index) => index >= 0)
      .sort(
        (a, b) =>
          (queuePosition.get(records[a].facts.order?.id ?? 0) ?? 0) -
          (queuePosition.get(records[b].facts.order?.id ?? 0) ?? 0),
      );
    for (const index of readyIndexes.slice(0, CONTEXT_BUDGET_PROBE_CAP)) {
      const facts = records[index].facts;
      if (!facts.order) continue;
      try {
        facts.contextBudget = await probeMandatoryContextBudget(db, facts.order.id);
      } catch {
        continue;
      }
      classifications[index] = classifyWorkOverviewItem(facts);
    }

    const items = records.flatMap((record, index) => {
      const classification = classifications[index];
      if (classification === null || classification === undefined) return [];
      // Steps stay on Work only while they are waiting, running, or need
      // the owner; completed review/QA rows are listed on the source page.
      if (
        record.step &&
        classification.section !== 'needsAttention' &&
        classification.section !== 'running' &&
        classification.section !== 'ready'
      ) {
        return [];
      }
      return [record.buildItem(classification)];
    });
    const orderById = new Map(orderRows.map((order) => [order.id, order]));
    return { items, queuePosition, orderById, existingRepoIds };
  }

  /**
   * Fills `waiting` on the rows of one page that sit in the queue. The
   * others already say what they need from the owner.
   */
  async function addWaitingReasons(
    items: WorkOverviewItem[],
    orderById: Map<number, OrderRow>,
    existingRepoIds: Set<number>,
  ): Promise<void> {
    const queued = items.flatMap((item) => {
      const order = item.order === null ? undefined : orderById.get(item.order.id);
      const explains =
        item.section === 'ready' ||
        item.attentionKind === 'dependency_waiting' ||
        item.attentionKind === 'retry_cooldown';
      return explains && order !== undefined ? [{ item, order }] : [];
    });
    if (queued.length === 0) return;
    const at = now();
    const context = await loadWaitingContext(
      db,
      queued.filter(({ order }) => order.kind === 'review').map(({ order }) => order.id),
      at,
    );
    for (const { item, order } of queued) {
      item.waiting = waitingReason({
        now: at,
        projectId: item.projectId,
        projectPaused: false,
        // Stale scope is its own overview row and never reaches here.
        scopeVersion: order.scopeVersion,
        order,
        unmetPredecessors: item.dependencies,
        duplicateOfKey: item.duplicateOf?.key ?? null,
        repositoryMissing: (order.snapshot.allowedRepositoryIds ?? []).some(
          (id) => !existingRepoIds.has(id),
        ),
        review: context.reviewByOrder.get(order.id) ?? null,
        agents: context.agents,
      });
    }
  }

  async function getOverview(input: WorkOverviewInput = {}): Promise<WorkOverviewResponse> {
    const limit = Math.min(
      WORK_OVERVIEW_SECTION_LIMIT,
      Math.max(1, Math.floor(input.limit ?? WORK_OVERVIEW_SECTION_LIMIT)),
    );
    const { items: all, queuePosition, orderById, existingRepoIds } = await classifyAll();
    const sections = {} as WorkOverviewResponse['sections'];
    for (const section of WORK_OVERVIEW_SECTIONS) {
      const offset = Math.max(0, Math.floor(input.offsets?.[section] ?? 0));
      const inSection = sortSectionItems(
        section,
        all.filter((item) => item.section === section),
        queuePosition,
      );
      sections[section] = paginateWorkOverviewSection(inSection, offset, limit);
    }
    await addWaitingReasons(
      Object.values(sections).flatMap((page) => page.items),
      orderById,
      existingRepoIds,
    );
    return { generatedAt: now().toISOString(), limit, sections };
  }

  async function getAttentionCount(): Promise<number> {
    const { items: all } = await classifyAll();
    return all.filter((item) => item.section === 'needsAttention').length;
  }

  return { getOverview, getAttentionCount, listItems: async () => (await classifyAll()).items };
}