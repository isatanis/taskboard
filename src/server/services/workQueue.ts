import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  agentRuns,
  agents,
  apiTokens,
  issues,
  issueQuestions,
  projects,
  repositories,
  workOrders,
} from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import {
  buildInteractiveWorkInstructions,
  buildRunnerWorkInstructions,
} from '../lib/instructions.js';
import { countSubIssues } from '../lib/subIssues.js';
import { lockIssueRow, lockProjectRow, transitionIssue } from './issueTransitions.js';
import {
  assertTokenLive,
  expireDueRuns,
  isExpiredByClock,
  lockRunContext,
  normalizeTokenOwner,
  RUN_LEASE_MS,
  type RunOwner,
} from './runs.js';
import { withReceipt, type ReceiptExecutor } from './workReceipts.js';
import { loadDuplicateCanonical, loadUnmetPredecessors } from './issueLinks.js';
import {
  acquireWorkRequestSchema,
  type ManagedErrorCode,
  type Acquisition,
  type AcquireWorkRequest,
  type Work,
  type WorkContextDecision,
  type WorkContextResponse,
  type WorkRepositoryRef,
} from '../../shared/contracts.js';

export type AgentRow = typeof agents.$inferSelect;
type RunRow = typeof agentRuns.$inferSelect;
type WorkOrderRow = typeof workOrders.$inferSelect;
type IssueRow = typeof issues.$inferSelect;
type RepositoryRow = typeof repositories.$inferSelect;

/** Poll hint returned with an empty acquisition (no receipt is recorded). */
export const EMPTY_ACQUISITION_RETRY_AFTER_MS = 30_000;
const MAX_ACQUIRE_ATTEMPTS = 5;

export interface WorkQueueServiceDeps {
  now?: () => Date;
}

export interface WorkQueueService {
  acquire(owner: RunOwner, input: AcquireWorkRequest): Promise<Acquisition>;
  /**
   * Fresh authorized context for a live run (3A `get_work_context`):
   * the current `Work` plus issue family, resolved decisions on the
   * current order, and the order's delivery requirements. Read-only —
   * effective expiry is computed, never committed, by a read.
   */
  getWorkContext(
    owner: RunOwner,
    runId: number,
    sinceVersion?: number,
  ): Promise<WorkContextResponse>;
}

/** Minimal executor surface shared by the Db and a transaction handle. */
type Executor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

/** Internal control-flow signals; never escape the service as-is. */
class LostRace extends Error {}
class CapacityFull extends Error {}
class EmptyPoll extends Error {}

function firstIssueMessage(errorObj: { issues: { message: string }[] }): string {
  return errorObj.issues[0]?.message ?? 'Invalid request';
}

function isUniqueViolation(err: unknown): boolean {
  const carrier = (err as { code?: unknown; cause?: { code?: unknown } }) ?? {};
  return carrier.code === '23505' || carrier.cause?.code === '23505';
}
/**
 * Revalidate the agent/token pair against current rows: the agent must
 * be registered to exactly this server-side token, must be enabled, and
 * the token must exist unrevoked. Used unlocked as an early refusal and
 * again under the agent lock inside the acquisition transaction.
 */
async function assertAgentUsable(
  executor: Executor,
  agent: AgentRow,
  owner: { tokenId: number },
): Promise<void> {
  if (agent.tokenId !== owner.tokenId) {
    throw new ApiError(403, `Agent ${agent.id} is registered to a different token`, 'NOT_OWNER');
  }
  if (!agent.enabled) {
    throw new ApiError(403, `Agent ${agent.id} (${agent.displayName}) is disabled`, 'NOT_ELIGIBLE');
  }
  const [token] = await executor
    .select({ revokedAt: apiTokens.revokedAt })
    .from(apiTokens)
    .where(eq(apiTokens.id, agent.tokenId))
    .limit(1);
  if (!token || token.revokedAt !== null) {
    throw new ApiError(403, 'Token has been revoked; acquisition is refused', 'NOT_OWNER');
  }
}

async function loadAgentUsable(
  executor: Executor,
  agentId: number,
  owner: { tokenId: number },
): Promise<AgentRow> {
  const [agent] = await executor.select().from(agents).where(eq(agents.id, agentId)).limit(1);
  if (!agent) throw new ApiError(404, `Agent ${agentId} not found`, 'NOT_ELIGIBLE');
  await assertAgentUsable(executor, agent, owner);
  return agent;
}

function buildPrompt(
  issue: IssueRow,
  order: WorkOrderRow,
  repoRows: RepositoryRow[],
  decisionLines: string[],
  instructions: string,
): string {
  const snapshot = order.snapshot;
  const lines: string[] = [
    `Approved scope for ${issue.key}`,
    `Objective: ${snapshot.objective}`,
  ];
  if (snapshot.description) lines.push(`Description: ${snapshot.description}`);
  lines.push('Criteria:');
  for (const criterion of snapshot.criteria) {
    lines.push(`- [${criterion.id}] ${criterion.text}`);
  }
  lines.push(
    '',
    `Issue ${issue.key}: ${issue.title}`,
    `Status: ${issue.status} | Priority: ${issue.priority}`,
    '',
    'Description:',
    issue.descriptionMd || '(none)',
    '',
    'Acceptance criteria:',
    issue.acceptanceCriteriaMd ?? '(none)',
    '',
    'Repositories:',
  );
  if (repoRows.length === 0) {
    lines.push('- (none linked)');
  }
  for (const repo of repoRows) {
    lines.push(
      `- ${repo.slug} folder_hint: ${repo.folderHint ?? 'not set'} default_branch: ${repo.defaultBranch}`,
    );
  }
  if (decisionLines.length > 0) {
    lines.push('', 'Decisions and handoff from earlier attempts:', ...decisionLines);
  }
  lines.push(
    '',
    'Instructions:',
    `Work only in the repositories listed above; create a branch named ${issue.key}-<slug> in each repository you change and mention ${issue.key} in the PR description.`,
    instructions,
  );
  return lines.join('\n');
}

/**
 * Answered run-bound questions on ONE order, in answer order, with the
 * originating attempt. Shared by the prompt renderer and
 * `getWorkContext` so both surfaces list identical decisions. Answers
 * are bound to their order: a superseded scope's decisions never leak
 * into a fresh revision.
 */
async function loadOrderDecisions(
  executor: Pick<Db, 'select'>,
  issueId: number,
  orderId: number,
): Promise<WorkContextDecision[]> {
  const rows = await executor
    .select({ question: issueQuestions, run: agentRuns })
    .from(issueQuestions)
    .innerJoin(agentRuns, eq(agentRuns.id, issueQuestions.runId))
    .where(
      and(
        eq(issueQuestions.issueId, issueId),
        eq(agentRuns.orderId, orderId),
        eq(issueQuestions.status, 'answered'),
      ),
    )
    .orderBy(asc(issueQuestions.answeredAt), asc(issueQuestions.id));
  return rows.map(({ question, run }) => ({
    runId: run.id,
    attempt: run.attempt,
    questionMd: question.questionMd,
    answerMd: question.answerMd,
    handoffMd: run.handoffMd,
  }));
}

/**
 * Materialize the wire `Work` for a winner (or a replayed acquisition
 * that is still current): repositories in snapshot order with the
 * approved base commit per repository, and a freshly rendered server
 * prompt — prompts are never cached in receipts.
 */
async function buildWork(
  executor: Pick<Db, 'select'>,
  run: RunRow,
  order: WorkOrderRow,
  issue: IssueRow,
): Promise<Work> {
  const allowedIds = order.snapshot.allowedRepositoryIds ?? [];
  const repoRows: RepositoryRow[] =
    allowedIds.length > 0
      ? await executor.select().from(repositories).where(inArray(repositories.id, allowedIds))
      : [];
  const byId = new Map(repoRows.map((r) => [r.id, r]));
  const baseByRepo = new Map(
    (order.snapshot.initialBaseCommits ?? []).map((b) => [b.repositoryId, b.commitSha]),
  );
  const workRepos: WorkRepositoryRef[] = allowedIds
    .map((id) => byId.get(id))
    .filter((r): r is RepositoryRow => r !== undefined)
    .map((r) => ({
      id: r.id,
      slug: r.slug,
      defaultBranch: r.defaultBranch,
      baseSha: baseByRepo.get(r.id) ?? null,
    }));
  const orderedRows = allowedIds
    .map((id) => byId.get(id))
    .filter((r): r is RepositoryRow => r !== undefined);

  // Decisions from earlier attempts on THIS order (2D): each answered
  // run-bound question in answer order, with the specific answer and
  // the originating attempt's handoff. Answers are bound to their
  // order, so a superseded scope's decisions never leak into a fresh
  // revision's prompt. The latest UNANSWERED handoff on THIS order is
  // carried as labelled history when its own question was never
  // answered (e.g. the order was held and retried) — context, never a
  // substitute answer. Scoping the handoff to the current order (3A)
  // is what keeps a superseded revision's handoff out of the fresh
  // revision's prompt. 5B replaces this internals with the bounded
  // context builder.
  const decisions = await loadOrderDecisions(executor, issue.id, order.id);
  const decisionLines: string[] = [];
  const shownRunIds = new Set<number>();
  for (const decision of decisions) {
    shownRunIds.add(decision.runId);
    decisionLines.push(`- Attempt ${decision.attempt} question: ${decision.questionMd}`);
    decisionLines.push(`  Answer: ${decision.answerMd ?? ''}`);
    if (decision.handoffMd !== null) {
      decisionLines.push(`  Handoff from attempt ${decision.attempt}: ${decision.handoffMd}`);
    }
  }
  const [latestHandoff] = await executor
    .select()
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.issueId, issue.id),
        eq(agentRuns.orderId, order.id),
        sql`${agentRuns.handoffMd} is not null`,
      ),
    )
    .orderBy(desc(agentRuns.id))
    .limit(1);
  if (
    latestHandoff !== undefined &&
    latestHandoff.id !== run.id &&
    !shownRunIds.has(latestHandoff.id) &&
    latestHandoff.handoffMd !== null
  ) {
    decisionLines.push(
      `- Last handoff from attempt ${latestHandoff.attempt} (historical, not an answer): ${latestHandoff.handoffMd}`,
    );
  }

  // Owner-specific instructions (3A): the agent kind decides who owns
  // run operations — a runner child writes an outcome instead of
  // claiming/heartbeating; an interactive client renews and reports.
  const [agentRow] = await executor
    .select({ kind: agents.kind })
    .from(agents)
    .where(eq(agents.id, run.agentId))
    .limit(1);
  const instructions =
    agentRow?.kind === 'runner'
      ? buildRunnerWorkInstructions(issue.key)
      : buildInteractiveWorkInstructions(issue.key);

  return {
    runId: run.id,
    orderId: order.id,
    issueKey: issue.key,
    attempt: run.attempt,
    expiresAt: (run.expiresAt ?? run.startedAt).toISOString(),
    scopeVersion: order.scopeVersion,
    contextVersion: issue.contextVersion,
    prompt: buildPrompt(issue, order, orderedRows, decisionLines, instructions),
    repositories: workRepos,
  };
}

interface CandidateHint {
  issueId: number;
  orderId: number;
  projectId: number;
}

/**
 * Unlocked candidate scan (a hint only — every condition is rechecked
 * under locks): managed projects in the agent allowlist, due orders at
 * the current scope version on todo+agent issues with no open question
 * and no live run, ranked urgent→none then earliest approval. Repository
 * scope, repository existence and required capabilities are filtered
 * over the ranked rows before any limit is applied, so ineligible
 * urgent work never starves eligible work behind it.
 */
async function peekCandidates(
  executor: Executor,
  agent: AgentRow,
  input: { issueKey?: string; projectKey?: string },
  resolvedProjectId: number | undefined,
  peekNow: Date,
): Promise<CandidateHint[]> {
  if (agent.allowedProjectIds.length === 0) return [];
  const conditions = [
    inArray(projects.id, agent.allowedProjectIds),
    eq(projects.executionMode, 'managed'),
    eq(issues.status, 'todo'),
    eq(issues.assigneeKind, 'agent'),
    sql`${workOrders.state}::text in ('queued', 'retry_wait')`,
    sql`(${workOrders.state}::text = 'queued' or ${workOrders.retryAt} is null or ${workOrders.retryAt} <= ${peekNow})`,
    sql`${workOrders.scopeVersion} = ${issues.scopeVersion}`,
    sql`not exists (select 1 from "issue_questions" "q" where "q"."issue_id" = ${issues.id} and "q"."status" = 'open')`,
    sql`not exists (select 1 from "agent_runs" "r" where "r"."issue_id" = ${issues.id} and "r"."state" = 'running')`,
    // Dependency readiness (5A): every direct blocks predecessor must be
    // done (a cancelled predecessor does not satisfy the edge), and a
    // duplicate issue is never automatically selected.
    sql`not exists (select 1 from "issue_links" "l" inner join "issues" "p" on "p"."id" = "l"."source_id" where "l"."target_id" = ${issues.id} and "l"."kind" = 'blocks' and "p"."status"::text <> 'done')`,
    sql`not exists (select 1 from "issue_links" "l" where "l"."source_id" = ${issues.id} and "l"."kind" = 'duplicate_of')`,
  ];
  if (resolvedProjectId !== undefined) conditions.push(eq(projects.id, resolvedProjectId));
  if (input.issueKey !== undefined) conditions.push(eq(issues.key, input.issueKey));

  const rows = await executor
    .select({ order: workOrders, issue: issues })
    .from(workOrders)
    .innerJoin(issues, eq(workOrders.issueId, issues.id))
    .innerJoin(projects, eq(issues.projectId, projects.id))
    .where(and(...conditions))
    .orderBy(
      sql`case when ${issues.priority}::text = 'urgent' then 0 when ${issues.priority}::text = 'high' then 1 when ${issues.priority}::text = 'medium' then 2 when ${issues.priority}::text = 'low' then 3 else 4 end asc`,
      asc(workOrders.approvedAt),
      asc(workOrders.id),
    );

  const neededRepoIds = [
    ...new Set(rows.flatMap((r) => r.order.snapshot.allowedRepositoryIds ?? [])),
  ];
  const existingRepoIds = new Set<number>();
  if (neededRepoIds.length > 0) {
    const repoRows = await executor
      .select({ id: repositories.id })
      .from(repositories)
      .where(inArray(repositories.id, neededRepoIds));
    for (const r of repoRows) existingRepoIds.add(r.id);
  }
  const allowedRepos = new Set(agent.allowedRepositoryIds);
  const capabilities = new Set(agent.capabilityLabels);
  return rows
    .filter((r) => {
      const snapshot = r.order.snapshot;
      const reposOk = (snapshot.allowedRepositoryIds ?? []).every(
        (id) => allowedRepos.has(id) && existingRepoIds.has(id),
      );
      const capsOk = (snapshot.requiredCapabilities ?? []).every((c) => capabilities.has(c));
      return reposOk && capsOk;
    })
    .map((r) => ({
      issueId: r.issue.id,
      orderId: r.order.id,
      projectId: r.issue.projectId,
    }));
}

export function createWorkQueueService(db: Db, deps?: WorkQueueServiceDeps): WorkQueueService {
  const now = deps?.now ?? (() => new Date());

  async function acquire(owner: RunOwner, rawInput: AcquireWorkRequest): Promise<Acquisition> {
    const normalized = normalizeTokenOwner(owner);
    const parsed = acquireWorkRequestSchema.safeParse(rawInput);
    if (!parsed.success) throw new ApiError(400, firstIssueMessage(parsed.error), 'INVALID_RESULT');
    const input = {
      agentId: parsed.data.agentId,
      issueKey: parsed.data.issueKey?.trim().toUpperCase(),
      projectKey: parsed.data.projectKey?.trim().toUpperCase(),
      requestId: parsed.data.requestId,
    };

    // Early refusal for an unusable agent/token (also the authoritative
    // answer on an empty queue); the transaction revalidates under the
    // agent lock before any slot is consumed.
    const prelimAgent = await loadAgentUsable(db, input.agentId, normalized);

    let resolvedProjectId: number | undefined;
    if (input.projectKey !== undefined) {
      const [project] = await db
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.keyPrefix, input.projectKey))
        .limit(1);
      if (!project) throw new ApiError(404, `Project ${input.projectKey} not found`, 'NOT_ELIGIBLE');
      resolvedProjectId = project.id;
    }

    const actor = normalized.tokenName
      ? { kind: 'agent' as const, token: { tokenId: normalized.tokenId, tokenName: normalized.tokenName } }
      : { kind: 'agent' as const };

    for (let attemptIndex = 0; attemptIndex < MAX_ACQUIRE_ATTEMPTS; attemptIndex += 1) {
      // Reap expired leases (small batches) so capacity and candidate
      // scans see effective state; each reap takes its own project lock.
      const reapProjectIds =
        resolvedProjectId !== undefined
          ? prelimAgent.allowedProjectIds.includes(resolvedProjectId)
            ? [resolvedProjectId]
            : []
          : prelimAgent.allowedProjectIds;
      for (const projectId of reapProjectIds) {
        await expireDueRuns(db, projectId, 25, now);
      }

      const failCandidate = (reason: string, code: ManagedErrorCode = 'NOT_ELIGIBLE'): never => {
        if (input.issueKey !== undefined) throw new ApiError(409, reason, code);
        throw new LostRace(reason);
      };

      try {
        const outcome = await withReceipt<Acquisition>(
          db,
          {
            ownerKey: normalized.ownerKey,
            operation: 'acquire_work',
            requestId: input.requestId,
            input: {
              agentId: input.agentId,
              issueKey: input.issueKey ?? null,
              projectKey: input.projectKey ?? null,
            },
          },
          async (tx) => {
            // Peek inside the receipt transaction so a recorded replay
            // is detected by withReceipt before any candidate scan: an
            // empty poll throws EmptyPoll, rolling the reservation back
            // (empty polls create no receipts) and returning no work.
            const hints = await peekCandidates(tx, prelimAgent, input, resolvedProjectId, now());
            if (hints.length === 0) {
              if (input.issueKey !== undefined) {
                const [namedIssue] = await tx
                  .select({ id: issues.id })
                  .from(issues)
                  .where(eq(issues.key, input.issueKey))
                  .limit(1);
                if (!namedIssue) throw new ApiError(404, `Issue ${input.issueKey} not found`, 'NOT_ELIGIBLE');
                // Dependency reasons name the unmet predecessors / canonical
                // issue explicitly instead of the generic ineligibility text.
                const namedUnmet = await loadUnmetPredecessors(tx, namedIssue.id);
                if (namedUnmet.length > 0) {
                  throw new ApiError(
                    409,
                    `Issue ${input.issueKey} is blocked by unmet predecessor(s): ${namedUnmet
                      .map((p) => `${p.key} (${p.status})`)
                      .join(', ')}; a predecessor must be done before this work can be acquired`,
                    'NOT_ELIGIBLE',
                  );
                }
                const namedDuplicate = await loadDuplicateCanonical(tx, namedIssue.id);
                if (namedDuplicate !== null) {
                  throw new ApiError(
                    409,
                    `Issue ${input.issueKey} is a duplicate of ${namedDuplicate.key}; automatic selection is disabled until the duplicate link is resolved`,
                    'NOT_ELIGIBLE',
                  );
                }
                throw new ApiError(
                  409,
                  `Issue ${input.issueKey} is not currently acquirable by this agent; check project mode (managed admits work, paused/legacy do not), approval, due time, allowlists, capabilities and repositories`,
                  'NOT_ELIGIBLE',
                );
              }
              throw new EmptyPoll();
            }
            const hint = hints[0];

            // Lock-hierarchy exception (controller decision): the
            // CONTRACT order is project row first, then agent — but
            // capacity spans projects, so acquisition takes the agent
            // lock BEFORE its single project lock. This stays
            // deadlock-free only because no project-first path
            // (workOrders, runs heartbeat/progress/release/expireDue,
            // issue transitions) ever acquires the agent lock:
            // same-agent acquirers serialize here before any project
            // lock, cross-agent acquirers serialize on the project
            // lock, and project-first holders always finish without
            // waiting on this lock. Exactly one project lock follows;
            // a lost race aborts (LostRace) and the outer loop
            // reselects in a fresh transaction. INVARIANT for 3A
            // adapters: never take the agent lock while holding a
            // project lock, and never take a second project lock
            // after the agent lock — either reintroduces inversion.
            // (Capacity is counted across projects under this lock.)
            const [lockedAgent] = await tx
              .select()
              .from(agents)
              .where(eq(agents.id, input.agentId))
              .for('update')
              .limit(1);
            if (!lockedAgent) throw new ApiError(404, `Agent ${input.agentId} not found`, 'NOT_ELIGIBLE');
            await assertAgentUsable(tx, lockedAgent, normalized);
            const agent: AgentRow = lockedAgent;

            await lockProjectRow(tx, hint.projectId);
            const issue = await lockIssueRow(tx, hint.issueId);
            const [order] = await tx
              .select()
              .from(workOrders)
              .where(eq(workOrders.id, hint.orderId))
              .for('update')
              .limit(1);
            if (!order) failCandidate(`Work order ${hint.orderId} no longer exists`);
            const [project] = await tx
              .select()
              .from(projects)
              .where(eq(projects.id, hint.projectId))
              .limit(1);
            if (!project) failCandidate(`Project ${hint.projectId} no longer exists`);

            const at = now();
            const snapshot = order.snapshot;
            if (project.executionMode !== 'managed') {
              failCandidate(
                `Project ${project.keyPrefix} is ${project.executionMode}; managed acquisition admits work only in managed projects (paused disables admission)`,
              );
            }
            if (input.issueKey !== undefined && issue.key !== input.issueKey) {
              failCandidate(`Issue ${issue.key} does not match named issue ${input.issueKey}`);
            }
            if (resolvedProjectId !== undefined && project.id !== resolvedProjectId) {
              failCandidate(`Issue ${issue.key} is not in project ${input.projectKey}`);
            }
            if (!agent.allowedProjectIds.includes(project.id)) {
              failCandidate(
                `Agent ${agent.id} is not allowed on project ${project.keyPrefix}`,
              );
            }
            if (order.state === 'retry_wait') {
              if (order.retryAt !== null && order.retryAt.getTime() > at.getTime()) {
                failCandidate(
                  `Work order ${order.id} for ${issue.key} is in retry cooldown until ${order.retryAt.toISOString()}`,
                );
              }
            } else if (order.state !== 'queued') {
              failCandidate(
                `Work order ${order.id} for ${issue.key} is ${order.state}, not queued work`,
              );
            }
            if (issue.status !== 'todo' || issue.assigneeKind !== 'agent') {
              failCandidate(
                `Issue ${issue.key} is ${issue.status}/${issue.assigneeKind}, not todo+agent approved work`,
              );
            }
            if (order.scopeVersion !== issue.scopeVersion) {
              failCandidate(
                `Scope version mismatch for ${issue.key}: approved at ${order.scopeVersion}, current scope is ${issue.scopeVersion}`,
                'SCOPE_CHANGED',
              );
            }
            // Dependency readiness rechecked under the project lock (5A):
            // the peek is only a hint, so a predecessor reopened or a
            // duplicate link added after the peek must still refuse here.
            const unmetPredecessors = await loadUnmetPredecessors(tx, issue.id);
            if (unmetPredecessors.length > 0) {
              failCandidate(
                `Issue ${issue.key} is blocked by unmet predecessor(s): ${unmetPredecessors
                  .map((p) => `${p.key} (${p.status})`)
                  .join(', ')}; a predecessor must be done before this work can be acquired`,
              );
            }
            const duplicateCanonical = await loadDuplicateCanonical(tx, issue.id);
            if (duplicateCanonical !== null) {
              failCandidate(
                `Issue ${issue.key} is a duplicate of ${duplicateCanonical.key}; automatic selection is disabled until the duplicate link is resolved`,
              );
            }
            const [openQuestion] = await tx
              .select({ id: issueQuestions.id })
              .from(issueQuestions)
              .where(
                and(eq(issueQuestions.issueId, issue.id), eq(issueQuestions.status, 'open')),
              )
              .limit(1);
            if (openQuestion) {
              failCandidate(`Issue ${issue.key} has an open question and cannot be acquired`);
            }
            const liveRuns = await tx
              .select()
              .from(agentRuns)
              .where(and(eq(agentRuns.issueId, issue.id), eq(agentRuns.state, 'running')));
            if (liveRuns.length > 0) {
              if (liveRuns.some((r) => !isExpiredByClock(r, at))) {
                failCandidate(`Issue ${issue.key} already has a running attempt`);
              }
              // Expired but not yet reaped: reselect after a reap pass,
              // even for named starts.
              throw new LostRace(`Issue ${issue.key} has an expired attempt awaiting reap`);
            }
            const allowedRepoIds = snapshot.allowedRepositoryIds ?? [];
            if (!allowedRepoIds.every((id) => agent.allowedRepositoryIds.includes(id))) {
              failCandidate(
                `Agent ${agent.id} repository allowlist does not cover the approved repositories for ${issue.key}`,
              );
            }
            if (allowedRepoIds.length > 0) {
              const repoRows = await tx
                .select({ id: repositories.id })
                .from(repositories)
                .where(inArray(repositories.id, allowedRepoIds));
              if (repoRows.length !== new Set(allowedRepoIds).size) {
                failCandidate(`Approved repositories for ${issue.key} no longer all exist`);
              }
            }
            const missingCaps = (snapshot.requiredCapabilities ?? []).filter(
              (c) => !agent.capabilityLabels.includes(c),
            );
            if (missingCaps.length > 0) {
              failCandidate(
                `Agent ${agent.id} lacks required capabilities for ${issue.key}: ${missingCaps.join(', ')}`,
              );
            }
            const [slotRow] = await tx
              .select({ value: sql<number>`count(*)::int` })
              .from(agentRuns)
              .where(
                and(
                  eq(agentRuns.agentId, agent.id),
                  eq(agentRuns.state, 'running'),
                  sql`${agentRuns.expiresAt} is not null and ${agentRuns.expiresAt} > ${at}`,
                ),
              )
              .limit(1);
            if ((slotRow?.value ?? 0) >= agent.capacity) {
              if (input.issueKey !== undefined) {
                throw new ApiError(
                  409,
                  `Agent ${agent.id} is at capacity (${agent.capacity} running slot(s))`,
                  'CAPACITY',
                );
              }
              throw new CapacityFull();
            }

            const [maxRow] = await tx
              .select({ value: sql<number | null>`max(${agentRuns.attempt})` })
              .from(agentRuns)
              .where(eq(agentRuns.orderId, order.id))
              .limit(1);
            const attemptOrdinal = (maxRow?.value ?? 0) + 1;
            const expiresAt = new Date(at.getTime() + RUN_LEASE_MS);
            let runRow: RunRow;
            try {
              const [inserted] = await tx
                .insert(agentRuns)
                .values({
                  orderId: order.id,
                  issueId: issue.id,
                  agentId: agent.id,
                  ownerTokenId: normalized.tokenId,
                  attempt: attemptOrdinal,
                  state: 'running',
                  startedAt: at,
                  heartbeatAt: at,
                  expiresAt,
                  agentDisplayName: agent.displayName,
                  runnerLabel: agent.runnerLabel,
                })
                .returning();
              runRow = inserted;
            } catch (err) {
              if (isUniqueViolation(err)) throw new LostRace('concurrent attempt won the run slot');
              throw err;
            }

            await tx
              .update(workOrders)
              .set({ state: 'running', retryAt: null, holdReason: null })
              .where(eq(workOrders.id, order.id));
            const transition = await transitionIssue(tx, issue, {
              actor,
              cause: 'work_order',
              toStatus: 'in_progress',
              at,
              statusPayloadExtra: {
                workOrderId: order.id,
                runId: runRow.id,
                managedAcquire: true,
                attempt: attemptOrdinal,
              },
            });
            await tx
              .update(agents)
              .set({ lastSeenAt: at })
              .where(eq(agents.id, agent.id));

            // Final readiness check after the projection writes.
            const [orderCheck] = await tx
              .select()
              .from(workOrders)
              .where(eq(workOrders.id, order.id))
              .limit(1);
            if (
              !orderCheck ||
              orderCheck.state !== 'running' ||
              orderCheck.scopeVersion !== issue.scopeVersion ||
              transition.after.status !== 'in_progress'
            ) {
              throw new LostRace('final readiness check failed after acquisition writes');
            }
            const work = await buildWork(tx, runRow, orderCheck, transition.after);
            return {
              resultRef: `agent_run:${runRow.id}`,
              value: { work, retryAfterMs: 0 } satisfies Acquisition,
            };
          },
          async (_executor: ReceiptExecutor, resultRef: string) => {
            // Replay path: re-run the FULL acquisition gate under lock
            // before reconstructing any prompt. Identity failures
            // (disabled agent, revoked/mismatched token) refuse 403;
            // eligibility drift since the original acquisition — paused
            // or legacy mode, project/repository de-scope, lost
            // capability, scope drift, expired or transferred lease —
            // refuses STALE_RUN. A de-scoped or revoked-mid-flight agent
            // replaying its UUID must never receive the prompt. The gate
            // runs in its own transaction (agent lock first, then the
            // single project lock — the same documented hierarchy
            // exception as acquisition) because `withReceipt` may invoke
            // this loader with a plain executor on the race-loser path.
            const match = /^agent_run:([1-9][0-9]*)$/.exec(resultRef);
            const stale = () =>
              new ApiError(
                409,
                `STALE_RUN: recorded acquisition ${resultRef} is no longer a current lease`,
                'STALE_RUN',
              );
            if (!match) throw stale();
            return db.transaction(async (tx) => {
              const [peek] = await tx
                .select({
                  orderId: agentRuns.orderId,
                  issueId: agentRuns.issueId,
                  agentId: agentRuns.agentId,
                  ownerTokenId: agentRuns.ownerTokenId,
                })
                .from(agentRuns)
                .where(eq(agentRuns.id, Number(match[1])))
                .limit(1);
              if (!peek) throw stale();
              if (peek.ownerTokenId !== normalized.tokenId || peek.agentId !== input.agentId) {
                throw stale();
              }
              const [lockedAgent] = await tx
                .select()
                .from(agents)
                .where(eq(agents.id, peek.agentId))
                .for('update')
                .limit(1);
              if (!lockedAgent) throw stale();
              await assertAgentUsable(tx, lockedAgent, normalized);
              const [issuePeek] = await tx
                .select({ projectId: issues.projectId })
                .from(issues)
                .where(eq(issues.id, peek.issueId))
                .limit(1);
              if (!issuePeek) throw stale();
              await lockProjectRow(tx, issuePeek.projectId);
              const issue = await lockIssueRow(tx, peek.issueId);
              const [order] = await tx
                .select()
                .from(workOrders)
                .where(eq(workOrders.id, peek.orderId))
                .for('update')
                .limit(1);
              const [run] = await tx
                .select()
                .from(agentRuns)
                .where(eq(agentRuns.id, Number(match[1])))
                .for('update')
                .limit(1);
              const [project] = await tx
                .select()
                .from(projects)
                .where(eq(projects.id, issuePeek.projectId))
                .limit(1);
              if (!order || !run || !project) throw stale();
              const at = now();
              const snapshot = order.snapshot;
              const allowedRepoIds = snapshot.allowedRepositoryIds ?? [];
              let reposExist = true;
              if (allowedRepoIds.length > 0) {
                const repoRows = await tx
                  .select({ id: repositories.id })
                  .from(repositories)
                  .where(inArray(repositories.id, allowedRepoIds));
                reposExist = repoRows.length === new Set(allowedRepoIds).size;
              }
              const replayUnmet = await loadUnmetPredecessors(tx, issue.id);
              const replayDuplicate = await loadDuplicateCanonical(tx, issue.id);
              if (
                project.executionMode !== 'managed' ||
                !lockedAgent.allowedProjectIds.includes(project.id) ||
                run.state !== 'running' ||
                order.state !== 'running' ||
                order.scopeVersion !== issue.scopeVersion ||
                replayUnmet.length > 0 ||
                replayDuplicate !== null ||
                isExpiredByClock(run, at) ||
                !allowedRepoIds.every((id) => lockedAgent.allowedRepositoryIds.includes(id)) ||
                !reposExist ||
                !(snapshot.requiredCapabilities ?? []).every((c) =>
                  lockedAgent.capabilityLabels.includes(c),
                )
              ) {
                throw stale();
              }
              const work = await buildWork(tx, run, order, issue);
              return { work, retryAfterMs: 0 } satisfies Acquisition;
            });
          },
        );
        return outcome.value;
      } catch (err) {
        if (err instanceof CapacityFull || err instanceof EmptyPoll) {
          return { work: null, retryAfterMs: EMPTY_ACQUISITION_RETRY_AFTER_MS };
        }
        if (err instanceof LostRace) {
          continue;
        }
        throw err;
      }
    }

    if (input.issueKey !== undefined) {
      throw new ApiError(
        409,
        `Issue ${input.issueKey} could not be acquired after repeated contention; retry the named start`,
        'NOT_ELIGIBLE',
      );
    }
    return { work: null, retryAfterMs: EMPTY_ACQUISITION_RETRY_AFTER_MS };
  }

  async function getWorkContext(
    owner: RunOwner,
    runId: number,
    sinceVersion?: number,
  ): Promise<WorkContextResponse> {
    void sinceVersion; // Pre-5B: always return a fresh full context, never `unchanged`.
    if (!Number.isInteger(runId) || runId < 1) {
      throw new ApiError(400, 'Run id must be a positive integer', 'INVALID_RESULT');
    }
    const normalized = normalizeTokenOwner(owner);
    return db.transaction(async (tx) => {
      // Project-first lock chain (shared with runs.ts); this read
      // takes no agent lock, preserving acquisition's documented
      // agent-before-project exception.
      const ctx = await lockRunContext(tx, runId);
      // Active-owner guard: ownership and token liveness come from the
      // authenticated context only, never from a run payload.
      if (ctx.run.ownerTokenId !== normalized.tokenId) {
        throw new ApiError(403, `Run ${ctx.run.id} is owned by a different token`, 'NOT_OWNER');
      }
      await assertTokenLive(tx, normalized.tokenId);
      if (ctx.order.state !== 'running' || ctx.run.state !== 'running') {
        throw new ApiError(
          409,
          `Run ${ctx.run.id} is ${ctx.run.state} and work order ${ctx.order.id} is ${ctx.order.state}; only a running attempt has a live context`,
          'STALE_RUN',
        );
      }
      if (ctx.order.scopeVersion !== ctx.issue.scopeVersion) {
        throw new ApiError(
          409,
          `Scope version mismatch for issue ${ctx.issue.key}: work order approved at ${ctx.order.scopeVersion}, current scope is ${ctx.issue.scopeVersion}`,
          'SCOPE_CHANGED',
        );
      }
      const at = now();
      if (isExpiredByClock(ctx.run, at)) {
        // Reads only compute effective expiry: refuse stale without
        // committing the expiry transition (acquisition reap and the
        // fenced writes own that).
        throw new ApiError(
          409,
          `Run ${ctx.run.id} expired at its deadline; the context is no longer live`,
          'STALE_RUN',
        );
      }
      const work = await buildWork(tx, ctx.run, ctx.order, ctx.issue);
      const decisions = await loadOrderDecisions(tx, ctx.issue.id, ctx.order.id);

      const summaryOf = (row: IssueRow) => ({ key: row.key, title: row.title, status: row.status });
      let parent: WorkContextResponse['family']['parent'] = null;
      let siblings: WorkContextResponse['family']['siblings'] = [];
      if (ctx.issue.parentId !== null) {
        const [parentRow] = await tx
          .select()
          .from(issues)
          .where(eq(issues.id, ctx.issue.parentId))
          .limit(1);
        parent = parentRow ? summaryOf(parentRow) : null;
        const siblingRows = await tx
          .select()
          .from(issues)
          .where(eq(issues.parentId, ctx.issue.parentId))
          .orderBy(asc(issues.id));
        siblings = siblingRows.filter((r) => r.id !== ctx.issue.id).map(summaryOf);
      }
      const subRows = await tx
        .select({ key: issues.key, title: issues.title, status: issues.status })
        .from(issues)
        .where(eq(issues.parentId, ctx.issue.id))
        .orderBy(asc(issues.id));

      const snapshot = ctx.order.snapshot;
      return {
        ...work,
        family: {
          parent,
          siblings,
          subIssues: subRows.map((r) => ({ key: r.key, title: r.title, status: r.status })),
          subIssueCounts: countSubIssues(subRows.map((r) => r.status)),
        },
        decisions,
        order: {
          kind: ctx.order.kind,
          criteria: snapshot.criteria,
          requiredArtifactRoles: snapshot.requiredArtifactRoles,
          requiresHumanReview: snapshot.requiresHumanReview,
          maxAttempts: snapshot.maxAttempts ?? 3,
          allowedRepositoryIds: snapshot.allowedRepositoryIds ?? [],
        },
      };
    });
  }

  return { acquire, getWorkContext };
}

// Re-exported for callers that only import the queue factory.
export type { RunOwner };
