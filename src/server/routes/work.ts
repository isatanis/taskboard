import { Hono } from 'hono';
import { requireSession, type AuthContext, type AuthEnv } from '../auth/middleware.js';
import { firstIssueMessage } from '../lib/errors.js';
import { createAgentsService, type Agent, type AgentWithToken } from '../services/agents.js';
import { createSkillPacksService, type SkillPackRow } from '../services/skillPacks.js';
import {
  createFactoryProfilesService,
  type FactoryProfileRow,
} from '../services/factoryProfiles.js';
import { createProjectsService, type Project, type ProjectGuidance } from '../services/projects.js';
import {
  createWorkContextService,
  type IssueDecisionRow,
} from '../services/workContext.js';
import { createRunsService } from '../services/runs.js';
import { createFactoryMergeService, type FactoryMergeGitHubClient } from '../services/factoryMerge.js';
import { createReviewPublishingService } from '../services/reviewPublishing.js';
import type { GitHubAppClient } from '../github/client.js';
import { createQaService } from '../services/qa.js';
import {
  createReconcileDeliveryService,
  type WorkIssueView,
} from '../services/reconcileDelivery.js';
import { createWorkOrdersService, type WorkOrder } from '../services/workOrders.js';
import { queueIssueForOwner } from '../services/autoQueue.js';
import {
  createWorkOverviewService,
  WORK_OVERVIEW_SECTIONS,
  WORK_OVERVIEW_SECTION_LIMIT,
} from '../services/workOverview.js';
import {
  createIssueLinksService,
  type IssueLinkView,
} from '../services/issueLinks.js';
import {
  createProposalsService,
  type ProposalRecord,
} from '../services/proposals.js';
import {
  createReviewsService,
  type ReviewRecord,
} from '../services/reviews.js';
import type { agentRuns } from '../db/schema.js';
import {
  acknowledgeChildrenRequestSchema,
  acceptDeliveryRequestSchema,
  appendIssueDecisionRequestSchema,
  appendProjectGuidanceRequestSchema,
  applyWorkProposalRequestSchema,
  approveWorkOrderRequestSchema,
  cancelReviewRequestSchema,
  createIssueLinkRequestSchema,
  deleteIssueLinkRequestSchema,
  editWorkProposalRequestSchema,
  reconcileProjectWorkRequestSchema,
  registerAgentRequestSchema,
  registerSkillPackRequestSchema,
  rejectWorkProposalRequestSchema,
  requestFullQaRequestSchema,
  requestReviewRequestSchema,
  reviseDeliveryRequestSchema,
  setProjectExecutionModeRequestSchema,
  updateAgentRequestSchema,
  upsertProjectFactoryProfileRequestSchema,
  workOrderActionRequestSchema,
  type AgentRunResponse,
  type ProjectFactoryProfile,
  type SkillPack,
  type WorkAgentResponse,
  type WorkOrderResponse,
} from '../../shared/contracts.js';
import { apiErrorResponse, error, parseJsonBody } from './http.js';

function parseId(c: AuthContext, raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) return null;
  return id;
}

function ownerKeyOf(c: AuthContext): string {
  return `user:${c.get('user').id}`;
}

function iso(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

function agentOut(agent: Agent, tokenName: string | null, tokenRevoked: boolean): WorkAgentResponse {
  return {
    id: agent.id,
    tokenId: agent.tokenId,
    displayName: agent.displayName,
    enabled: agent.enabled,
    kind: agent.kind,
    capacity: agent.capacity,
    allowedProjectIds: [...agent.allowedProjectIds],
    allowedRepositoryIds: [...agent.allowedRepositoryIds],
    capabilityLabels: [...agent.capabilityLabels],
    modelProfile: agent.modelProfile ?? null,
    factoryRole: agent.factoryRole ?? null,
    modelProfileRevision: agent.modelProfileRevision,
    runnerLabel: agent.runnerLabel,
    lastSeenAt: iso(agent.lastSeenAt),
    createdAt: agent.createdAt.toISOString(),
    updatedAt: agent.updatedAt.toISOString(),
    tokenName,
    tokenRevoked,
  };
}

function agentWithTokenOut(agent: AgentWithToken): WorkAgentResponse {
  return agentOut(agent, agent.tokenName, agent.tokenRevoked);
}

function skillPackOut(pack: SkillPackRow): SkillPack {
  return {
    id: pack.id,
    name: pack.name,
    gitUrl: pack.gitUrl,
    pinSha: pack.pinSha,
    createdAt: pack.createdAt.toISOString(),
    updatedAt: pack.updatedAt.toISOString(),
  };
}

function factoryProfileOut(row: FactoryProfileRow): ProjectFactoryProfile {
  return {
    projectId: row.projectId,
    skillPackId: row.skillPackId,
    skillPinSha: row.skillPinSha,
    alwaysOnRulePath: row.alwaysOnRulePath,
    roleSkillIds: row.roleSkillIds,
    defaultStartMode: row.defaultStartMode,
    defaultModelPolicy: row.defaultModelPolicy ?? null,
    refineModelPolicy: row.refineModelPolicy ?? null,
    reviewModelPolicy: row.reviewModelPolicy ?? null,
    cycleCap: row.cycleCap,
    wallTimeCapMs: row.wallTimeCapMs,
    requiresIndependentReview: row.requiresIndependentReview,
    autoMerge: row.autoMerge,
    qaProfile: row.qaProfile ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function orderOut(order: WorkOrder): WorkOrderResponse {
  return {
    id: order.id,
    issueId: order.issueId,
    state: order.state,
    kind: order.kind,
    scopeVersion: order.scopeVersion,
    snapshot: order.snapshot,
    consecutiveFailures: order.consecutiveFailures,
    retryAt: iso(order.retryAt),
    holdReason: order.holdReason,
    approvedAt: order.approvedAt.toISOString(),
    submittedAt: iso(order.submittedAt),
    acceptedAt: iso(order.acceptedAt),
    endedAt: iso(order.endedAt),
    createdAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString(),
  };
}

type AgentRunRow = typeof agentRuns.$inferSelect;

function runOut(run: AgentRunRow): AgentRunResponse {
  return {
    id: run.id,
    orderId: run.orderId,
    issueId: run.issueId,
    agentId: run.agentId,
    ownerTokenId: run.ownerTokenId,
    attempt: run.attempt,
    state: run.state,
    startedAt: run.startedAt.toISOString(),
    heartbeatAt: iso(run.heartbeatAt),
    expiresAt: iso(run.expiresAt),
    finishedAt: iso(run.finishedAt),
    failureCode: run.failureCode,
    handoffMd: run.handoffMd,
    progressMd: run.progressMd,
    agentDisplayName: run.agentDisplayName,
    runnerLabel: run.runnerLabel,
    requestedModelProfileId: run.requestedModelProfileId,
    observedModelProfileId: run.observedModelProfileId,
    createdAt: run.createdAt.toISOString(),
    updatedAt: run.updatedAt.toISOString(),
  };
}

function issueViewOut(view: WorkIssueView) {
  return {
    issue: {
      id: view.issue.id,
      key: view.issue.key,
      title: view.issue.title,
      descriptionMd: view.issue.descriptionMd,
      acceptanceCriteriaMd: view.issue.acceptanceCriteriaMd,
      status: view.issue.status,
      assigneeKind: view.issue.assigneeKind,
      scopeVersion: view.issue.scopeVersion,
      contextVersion: view.issue.contextVersion,
      executionMode: view.issue.executionMode,
    },
    project: view.project,
    currentOrder: view.currentOrder ? orderOut(view.currentOrder) : null,
    lastRun: view.lastRun ? runOut(view.lastRun) : null,
    delivery: view.delivery
      ? {
          id: view.delivery.id,
          runId: view.delivery.runId,
          orderId: view.delivery.orderId,
          scopeVersion: view.delivery.scopeVersion,
          summary: view.delivery.summary,
          checks: view.delivery.checks,
          artifacts: view.delivery.artifacts.map((a) => ({
            role: a.role,
            kind: a.kind,
            value: a.value,
            repositoryId: a.repositoryId,
            pullRequestId: a.pullRequestId,
            headSha: a.headSha,
          })),
          createdAt: view.delivery.createdAt.toISOString(),
        }
      : null,
    openQuestion: view.openQuestion
      ? {
          id: view.openQuestion.id,
          issueId: view.openQuestion.issueId,
          authorKind: view.openQuestion.authorKind,
          questionMd: view.openQuestion.questionMd,
          options: [...view.openQuestion.options],
          recommendedDefaultMd: view.openQuestion.recommendedDefaultMd,
          answerMd: view.openQuestion.answerMd,
          answeredByKind: view.openQuestion.answeredByKind,
          answeredAt: iso(view.openQuestion.answeredAt),
          status: view.openQuestion.status,
          runId: view.openQuestion.runId,
          createdAt: view.openQuestion.createdAt.toISOString(),
          updatedAt: view.openQuestion.updatedAt.toISOString(),
        }
      : null,
    blockedReasons: view.blockedReasons,
    acceptBlockedReasons: view.acceptBlockedReasons,
    mergeWaitReason: view.mergeWaitReason,
    availableActions: view.availableActions,
    children: view.children,
    subIssueCounts: view.subIssueCounts,
    independentReview: view.independentReview ? reviewOut(view.independentReview) : null,
    independentReviewManualRequired: view.independentReviewManualRequired,
    mergedPullRequests: view.mergedPullRequests,
    markedShipped: view.markedShipped,
    queueBlockedReason: view.queueBlockedReason,
    waiting: view.waiting,
    steps: view.steps,
    canRequestFullQa: view.canRequestFullQa,
  };
}

function linkOut(link: IssueLinkView) {
  return {
    id: link.id,
    kind: link.kind,
    sourceId: link.sourceId,
    targetId: link.targetId,
    sourceKey: link.sourceKey,
    targetKey: link.targetKey,
    sourceTitle: link.sourceTitle,
    targetTitle: link.targetTitle,
    sourceStatus: link.sourceStatus,
    targetStatus: link.targetStatus,
    createdAt: link.createdAt.toISOString(),
  };
}

function guidanceOut(guidance: ProjectGuidance) {
  return {
    id: guidance.id,
    projectId: guidance.projectId,
    revision: guidance.revision,
    bodyMd: guidance.bodyMd,
    approvedAt: guidance.approvedAt.toISOString(),
  };
}

function decisionOut(decision: IssueDecisionRow) {
  return {
    id: decision.id,
    issueId: decision.issueId,
    workOrderId: decision.workOrderId,
    scopeVersion: decision.scopeVersion,
    questionId: decision.questionId,
    sourceKind: decision.sourceKind,
    bodyMd: decision.bodyMd,
    supersedesId: decision.supersedesId,
    createdAt: decision.createdAt.toISOString(),
  };
}

function reviewOut(record: ReviewRecord) {
  return {
    id: record.id,
    deliveryId: record.deliveryId,
    revisionDigest: record.revisionDigest,
    sourceIssueId: record.sourceIssueId,
    sourceKey: record.sourceKey,
    sourceOrderId: record.sourceOrderId,
    reviewIssueId: record.reviewIssueId,
    reviewKey: record.reviewKey,
    reviewOrderId: record.reviewOrderId,
    implementerAgentId: record.implementerAgentId,
    reviewerAgentId: record.reviewerAgentId,
    state: record.state,
    verdict: record.verdict,
    summary: record.summary,
    findings: record.findings,
    authorization: record.authorization,
    decidedAt: iso(record.decidedAt),
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

function proposalOut(record: ProposalRecord) {
  return {
    id: record.id,
    deliveryId: record.deliveryId,
    orderId: record.orderId,
    issueId: record.issueId,
    sourceKey: record.sourceKey,
    state: record.state,
    revision: record.revision,
    sourceScopeVersion: record.sourceScopeVersion,
    content: record.content,
    childIds: [...record.appliedChildIds],
    childKeys: [...record.childKeys],
    appliedAt: iso(record.appliedAt),
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

function projectOut(project: Project) {
  return {
    id: project.id,
    name: project.name,
    slug: project.slug,
    descriptionMd: project.descriptionMd,
    keyPrefix: project.keyPrefix,
    issueCounter: project.issueCounter,
    onPrMerged: project.onPrMerged,
    executionMode: project.executionMode,
    defaultRepositoryIds: project.defaultRepositoryIds,
    createdAt: project.createdAt.toISOString(),
    updatedAt: project.updatedAt.toISOString(),
  };
}

/**
 * Human work controls (4C). Mounted at `/api/v1/work` after
 * `csrfProtection` in `createApp`, so every route requires a session
 * and mutations additionally require the CSRF header. Handlers are
 * thin adapters: parse with the shared schemas, derive the owner key
 * from the session (`user:<id>` — token owners are refused by the
 * services), delegate to the services, serialize. No destructive
 * action is reachable via GET; reconcile never launches work.
 */
export function createWorkRoutes(
  githubClient?: Pick<GitHubAppClient, 'createPullRequestReview'> &
    Partial<FactoryMergeGitHubClient> &
    Partial<Pick<GitHubAppClient, 'listPullRequestFiles'>>,
): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  // Operator overview (6A): one derived primary location per issue in
  // bounded sections. Read-only — it never claims, accepts or expires
  // work; every action lives behind the issue page's existing surfaces.
  routes.get('/overview', requireSession, async (c) => {
    const parseNonNegativeInt = (raw: string | undefined): number | null => {
      if (raw === undefined) return 0;
      if (!/^\d+$/.test(raw)) return null;
      return Number(raw);
    };
    const limitRaw = c.req.query('limit');
    let limit = WORK_OVERVIEW_SECTION_LIMIT;
    if (limitRaw !== undefined) {
      if (!/^\d+$/.test(limitRaw)) {
        return error(c, 400, 'limit must be a non-negative integer');
      }
      limit = Math.min(WORK_OVERVIEW_SECTION_LIMIT, Math.max(1, Number(limitRaw)));
    }
    const offsets: Partial<Record<(typeof WORK_OVERVIEW_SECTIONS)[number], number>> = {};
    for (const section of WORK_OVERVIEW_SECTIONS) {
      const parsed = parseNonNegativeInt(c.req.query(`${section}Offset`));
      if (parsed === null) {
        return error(c, 400, `${section}Offset must be a non-negative integer`);
      }
      offsets[section] = parsed;
    }
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      return c.json(await createWorkOverviewService(db).getOverview({ limit, offsets }));
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/agents', requireSession, async (c) => {
    const parsed = registerAgentRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const svc = createAgentsService(db);
      const agent = await svc.registerAgent(parsed.data);
      const listed = await svc.listAgents();
      const paired = listed.find((a) => a.id === agent.id);
      return c.json(
        paired ? agentWithTokenOut(paired) : agentOut(agent, null, false),
        201,
      );
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.get('/agents', requireSession, async (c) => {
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const agents = await createAgentsService(db).listAgents();
      return c.json(agents.map(agentWithTokenOut));
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.patch('/agents/:id', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 400, 'Agent id must be a positive integer');
    const parsed = updateAgentRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const svc = createAgentsService(db);
      const agent = await svc.updateAgent(id, parsed.data);
      const listed = await svc.listAgents();
      const paired = listed.find((a) => a.id === agent.id);
      return c.json(paired ? agentWithTokenOut(paired) : agentOut(agent, null, false));
    } catch (err) {
      const mapped = apiErrorResponse(c, err);
      if (mapped) return mapped;
      throw err;
    }
  });

  // Factory workspace settings: skill packs and per-project profiles.
  // Session + CSRF only (mounted after csrfProtection); tokens cannot
  // register packs or write profiles.
  routes.post('/skill-packs', requireSession, async (c) => {
    const parsed = registerSkillPackRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const pack = await createSkillPacksService(db).register(parsed.data);
      return c.json(skillPackOut(pack), 201);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.get('/skill-packs', requireSession, async (c) => {
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const packs = await createSkillPacksService(db).list();
      return c.json(packs.map(skillPackOut));
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.put('/projects/:id/factory-profile', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const parsed = upsertProjectFactoryProfileRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const profile = await createFactoryProfilesService(db).upsert(id, parsed.data);
      return c.json(factoryProfileOut(profile));
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.get('/projects/:id/factory-profile', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const profile = await createFactoryProfilesService(db).get(id);
      return c.json(factoryProfileOut(profile));
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/projects/:id/mode', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const parsed = setProjectExecutionModeRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const project = await createProjectsService(db).setExecutionMode(
        id,
        parsed.data,
        ownerKeyOf(c),
      );
      return c.json(projectOut(project));
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/projects/:id/reconcile', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const parsed = reconcileProjectWorkRequestSchema.safeParse(
      (await parseJsonBody(c)) ?? {},
    );
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const limit = parsed.data.limit ?? 25;
      // Bounded expiry first (the service's own batch cap applies),
      // then submitted-delivery reconciliation with the same guards
      // as the webhook/submission paths. Neither launches work. The
      // scan is resumable (I7): `afterOrderId` continues after the
      // previous page's last scanned order; `nextCursor` resumes it.
      const expiredRuns = await createRunsService(db).expireDue(id, limit);
      const result = await createReconcileDeliveryService(db, { githubClient }).reconcileProject(
        id,
        limit,
        parsed.data.afterOrderId ?? null,
      );
      // Converges verdicts whose GitHub review post failed earlier;
      // best-effort and bounded, never part of the reconcile result.
      await createReviewPublishingService(db, { githubClient }).publishPendingForProject(
        id,
        limit,
      );
      // Bounded merge/CI-repair sweep for submitted deliveries whose webhook
      // trigger was missed or whose earlier merge attempt errored.
      await createFactoryMergeService(db, { githubClient }).sweepProject(id, limit);
      return c.json({
        expiredRuns,
        scanned: result.scanned,
        accepted: result.accepted,
        nextCursor: result.nextCursor,
      });
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  // Project guidance (5B): owner-only immutable revisions. Append is
  // receipted by request UUID; listing is newest-pin order (revision
  // ascending). Token owners are refused by the service — guidance is a
  // human fact, never a machine-written one.
  routes.get('/projects/:id/guidance', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const guidance = await createProjectsService(db).listGuidance(id, ownerKeyOf(c));
      return c.json(guidance.map(guidanceOut));
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/projects/:id/guidance', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const parsed = appendProjectGuidanceRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const guidance = await createProjectsService(db).appendGuidance(
        id,
        ownerKeyOf(c),
        parsed.data.requestId,
        parsed.data.bodyMd,
      );
      return c.json(guidanceOut(guidance), 201);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  // Reviewed issue decisions (5B): owner-only concise facts, keyed to
  // order/scope, corrections superseding by id. Same receipted shape.
  routes.get('/issues/:id/decisions', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const decisions = await createWorkContextService(db).listDecisions(id, ownerKeyOf(c));
      return c.json(decisions.map(decisionOut));
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/issues/:id/decisions', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const parsed = appendIssueDecisionRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const decision = await createWorkContextService(db).appendDecision(
        id,
        ownerKeyOf(c),
        parsed.data.requestId,
        {
          bodyMd: parsed.data.bodyMd,
          questionId: parsed.data.questionId,
          supersedesId: parsed.data.supersedesId,
          workOrderId: parsed.data.workOrderId,
        },
      );
      return c.json(decisionOut(decision), 201);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.get('/issues/:id', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const view = await createReconcileDeliveryService(db, { githubClient }).getIssueWork(id);
      return c.json(issueViewOut(view));
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.get('/issues/:id/links', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const links = await createIssueLinksService(db).listLinks(id, ownerKeyOf(c));
      return c.json(links.map(linkOut));
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/issues/:id/links', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const parsed = createIssueLinkRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const link = await createIssueLinksService(db).createLink(
        id,
        ownerKeyOf(c),
        parsed.data.requestId,
        { otherIssueId: parsed.data.otherIssueId, relation: parsed.data.relation },
      );
      return c.json(linkOut(link), 201);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.delete('/issues/:id/links/:linkId', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    const linkId = parseId(c, c.req.param('linkId'));
    if (id === null || linkId === null) return error(c, 404, 'Not found');
    const parsed = deleteIssueLinkRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const result = await createIssueLinksService(db).deleteLink(
        id,
        linkId,
        ownerKeyOf(c),
        parsed.data.requestId,
        { confirmUnresolved: parsed.data.confirmUnresolved ?? false },
      );
      return c.json(result);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/issues/:id/approve', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const parsed = approveWorkOrderRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const order = await createWorkOrdersService(db).approve(
        id,
        parsed.data.expectedScopeVersion,
        parsed.data.snapshot,
        ownerKeyOf(c),
        parsed.data.requestId,
        parsed.data.kind,
      );
      return c.json(orderOut(order), 201);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/issues/:id/queue', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const parsed = workOrderActionRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const order = await queueIssueForOwner(db, id, ownerKeyOf(c), parsed.data.requestId);
      return c.json(orderOut(order), 201);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/issues/:id/mark-shipped', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const parsed = workOrderActionRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      return c.json(
        await createWorkOrdersService(db).markShipped(id, ownerKeyOf(c), parsed.data.requestId),
      );
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/issues/:id/acknowledge-children', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const parsed = acknowledgeChildrenRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const result = await createWorkOrdersService(db).acknowledgeChildren(
        id,
        ownerKeyOf(c),
        parsed.data.requestId,
        {
          childIds: parsed.data.childIds,
          cancelledChildIds: parsed.data.cancelledChildIds,
        },
      );
      return c.json(result);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  const orderAction =
    (action: 'stop' | 'cancel' | 'retry' | 'supersede') =>
    async (c: AuthContext) => {
      const id = parseId(c, c.req.param('id'));
      if (id === null) return error(c, 404, 'Not found');
      const parsed = workOrderActionRequestSchema.safeParse(await parseJsonBody(c));
      if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
      const db = c.get('db');
      if (!db) return error(c, 500, 'Internal server error');
      try {
        const svc = createWorkOrdersService(db);
        const order = await svc[action](id, ownerKeyOf(c), parsed.data.requestId);
        return c.json(orderOut(order));
      } catch (err) {
        const response = apiErrorResponse(c, err);
        if (response) return response;
        throw err;
      }
    };

  routes.post('/orders/:id/stop', requireSession, orderAction('stop'));
  routes.post('/orders/:id/cancel', requireSession, orderAction('cancel'));
  routes.post('/orders/:id/retry', requireSession, orderAction('retry'));
  routes.post('/orders/:id/supersede', requireSession, orderAction('supersede'));

  routes.post('/orders/:id/accept', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const parsed = acceptDeliveryRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const result = await createReconcileDeliveryService(db, { githubClient }).acceptDelivery({
        orderId: id,
        ownerKey: ownerKeyOf(c),
        requestId: parsed.data.requestId,
        expectedDeliveryId: parsed.data.expectedDeliveryId,
      });
      return c.json(result);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/orders/:id/revise', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const parsed = reviseDeliveryRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const order = await createWorkOrdersService(db).revise(
        id,
        ownerKeyOf(c),
        parsed.data.requestId,
        {
          feedbackMd: parsed.data.feedbackMd,
          expectedScopeVersion: parsed.data.expectedScopeVersion,
          expectedDeliveryId: parsed.data.expectedDeliveryId,
          snapshot: parsed.data.snapshot,
          kind: parsed.data.kind,
        },
      );
      return c.json(orderOut(order), 201);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  // Refinement proposals (7B): owner-only preview/edit/apply/reject.
  // The submitting agent's proposal is data until one of these owner
  // acts finishes it — applying never counts as implementation
  // acceptance, and child approvals stay separate approve calls.
  routes.get('/proposals/:id', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const preview = await createProposalsService(db).getPreview(id, ownerKeyOf(c));
      return c.json({
        proposal: proposalOut(preview.proposal),
        sourceIssue: preview.sourceIssue,
        diff: preview.diff,
        applyBlockers: preview.applyBlockers,
      });
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.get('/issues/:id/proposals', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const records = await createProposalsService(db).listForIssue(id, ownerKeyOf(c));
      return c.json(records.map(proposalOut));
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/proposals/:id/edit', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const parsed = editWorkProposalRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const record = await createProposalsService(db).editProposal(
        id,
        ownerKeyOf(c),
        parsed.data.requestId,
        { expectedRevision: parsed.data.expectedRevision, content: parsed.data.content },
      );
      return c.json(proposalOut(record));
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/proposals/:id/apply', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const parsed = applyWorkProposalRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const result = await createProposalsService(db).applyProposal(
        id,
        ownerKeyOf(c),
        parsed.data.requestId,
        {
          expectedScopeVersion: parsed.data.expectedScopeVersion,
          expectedRevision: parsed.data.expectedRevision,
        },
      );
      return c.json(result);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/proposals/:id/reject', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const parsed = rejectWorkProposalRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const result = await createProposalsService(db).rejectProposal(
        id,
        ownerKeyOf(c),
        parsed.data.requestId,
        { expectedRevision: parsed.data.expectedRevision },
      );
      return c.json(result);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  // Independent review requests (7C): owner authorization at
  // submission review (or the snapshotted preapproval) creates the
  // distinct review issue/order bound to the exact revision digest.
  // Cancellation is likewise owner-only and receipted; the recorded
  // verdict itself arrives through the review run's submit_work.
  routes.post('/deliveries/:id/review-requests', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const parsed = requestReviewRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const record = await createReviewsService(db).requestReview(
        id,
        ownerKeyOf(c),
        parsed.data.requestId,
        { modelPolicy: parsed.data.modelPolicy },
      );
      return c.json(reviewOut(record), 201);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/issues/:id/full-qa', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const parsed = requestFullQaRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const created = await createQaService(db, { githubClient }).requestFullQa(
        id,
        ownerKeyOf(c),
        parsed.data.requestId,
      );
      return c.json(created, 201);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/review-requests/:id/cancel', requireSession, async (c) => {
    const id = parseId(c, c.req.param('id'));
    if (id === null) return error(c, 404, 'Not found');
    const parsed = cancelReviewRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    try {
      const record = await createReviewsService(db).cancelReview(
        id,
        ownerKeyOf(c),
        parsed.data.requestId,
      );
      return c.json(reviewOut(record));
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  return routes;
}
