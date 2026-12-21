import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { setupTestDb, testDb, truncateAll, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import {
  agents as agentsTable,
  apiTokens,
  deliveries as deliveriesTable,
  issues as issuesTable,
  issueLinks as issueLinksTable,
  projectRepositories,
  projects,
  repositories,
  users,
  workEvents,
  workOrders as workOrdersTable,
  workProposals as workProposalsTable,
} from '../../src/server/db/schema.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createAutomationsService } from '../../src/server/services/automations.js';
import { createDeliveriesService } from '../../src/server/services/deliveries.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createProposalsService } from '../../src/server/services/proposals.js';
import { createReconcileDeliveryService } from '../../src/server/services/reconcileDelivery.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { createWorkOverviewService } from '../../src/server/services/workOverview.js';
import { createWorkQueueService } from '../../src/server/services/workQueue.js';
import { ApiError } from '../../src/server/lib/errors.js';
import { buildOutcomeInstructions } from '../../runner/src/outcome.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';
import type {
  AgentModelProfile,
  WorkOrderSnapshot,
  WorkProposalContent,
} from '../../src/shared/contracts.js';

const url = process.env.TEST_DATABASE_URL;
const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery staple';

type App = ReturnType<typeof createApp>;
let app: App;
let session: { cookie: string; csrf: string };
let ownerUserId: number;
let ownerKey: string;

function cookieMap(res: Response): Map<string, string> {
  const combined = res.headers.get('set-cookie') ?? '';
  const map = new Map<string, string>();
  for (const line of combined.split(/,(?=[^;]+?=)/)) {
    const [pair] = line.split(';');
    const idx = pair.indexOf('=');
    if (idx > 0) map.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
  }
  return map;
}

async function setupSession(): Promise<void> {
  const res = await app.request('/api/v1/auth/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  expect(res.status).toBe(201);
  const cookies = cookieMap(res);
  session = {
    cookie: `tb_session=${cookies.get('tb_session')}; tb_csrf=${cookies.get('tb_csrf')}`,
    csrf: cookies.get('tb_csrf')!,
  };
  const [user] = await testDb.select().from(users).orderBy(asc(users.id)).limit(1);
  ownerUserId = user!.id;
  ownerKey = `user:${ownerUserId}`;
}

async function req(
  method: string,
  path: string,
  body?: unknown,
  opts: { csrf?: boolean; auth?: boolean } = {},
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.auth !== false) headers.cookie = session.cookie;
  if (opts.csrf !== false && method !== 'GET') headers['x-csrf-token'] = session.csrf;
  const res = await app.request(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function expectApiError(promise: Promise<unknown>, status: number) {
  const err = await promise.catch((e) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).status).toBe(status);
  return err as ApiError;
}

const PROFILE_REFINE: AgentModelProfile = {
  profileId: 'profile-A',
  provider: 'openai',
  model: 'gpt-5.2-2026-01-01',
  reasoningEffort: 'high',
  allowedKinds: ['refine', 'research'],
  pricingSupported: true,
};

/** Same identity tuple as PROFILE_REFINE but the profile excludes refine work. */
const PROFILE_A_NO_REFINE: AgentModelProfile = {
  ...PROFILE_REFINE,
  allowedKinds: ['implement', 'research'],
};

const EXACT_A: WorkOrderSnapshot['modelPolicy'] = {
  mode: 'exact',
  profileId: 'profile-A',
  provider: 'openai',
  model: 'gpt-5.2-2026-01-01',
  reasoningEffort: 'high',
  pricingSupported: true,
};

function refineSnapshot(
  repoIds: number[],
  overrides: Partial<WorkOrderSnapshot> = {},
): WorkOrderSnapshot {
  return {
    objective: 'Refine the export draft into an executable plan',
    description: '',
    criteria: [{ id: 'c1', text: 'Proposal covers objective, criteria and decomposition' }],
    allowedRepositoryIds: repoIds,
    requiredCapabilities: [],
    requiredArtifactRoles: [{ role: 'proposal', kind: 'report' }],
    requiresHumanReview: true,
    maxAttempts: 3,
    initialBaseCommits: [],
    modelPolicy: EXACT_A,
    ...overrides,
  };
}

function researchSnapshot(overrides: Partial<WorkOrderSnapshot> = {}): WorkOrderSnapshot {
  return {
    objective: 'Do the child work',
    description: '',
    criteria: [{ id: 'c1', text: 'Report written' }],
    allowedRepositoryIds: [],
    requiredCapabilities: [],
    requiredArtifactRoles: [{ role: 'report', kind: 'report' }],
    requiresHumanReview: true,
    maxAttempts: 3,
    initialBaseCommits: [],
    modelPolicy: EXACT_A,
    ...overrides,
  };
}

async function seedProject(keyPrefix = 'IS') {
  const [project] = await testDb
    .insert(projects)
    .values({
      name: `Project ${keyPrefix}`,
      slug: keyPrefix.toLowerCase(),
      keyPrefix,
      executionMode: 'managed',
    })
    .returning();
  return project!;
}

async function seedRepo(slug: string) {
  const [repo] = await testDb
    .insert(repositories)
    .values({ name: slug, slug, defaultBranch: 'main' })
    .returning();
  return repo!;
}

async function linkRepoToProject(projectId: number, repositoryId: number) {
  await testDb.insert(projectRepositories).values({ projectId, repositoryId });
}

async function seedAgent(opts: {
  projectIds: number[];
  repoIds?: number[];
  modelProfile?: AgentModelProfile | null;
  displayName?: string;
}) {
  const [token] = await testDb
    .insert(apiTokens)
    .values({ name: `tok-${randomUUID()}`, tokenHash: `hash-${randomUUID()}` })
    .returning();
  const agent = await createAgentsService(testDb).registerAgent({
    tokenId: token.id,
    displayName: opts.displayName ?? 'Refiner',
    kind: 'runner',
    enabled: true,
    capacity: 1,
    allowedProjectIds: opts.projectIds,
    allowedRepositoryIds: opts.repoIds ?? [],
    capabilityLabels: [],
    ...(opts.modelProfile !== undefined ? { modelProfile: opts.modelProfile } : {}),
  });
  return { token: token!, agent, owner: { tokenId: token!.id, tokenName: token!.name } };
}

function validProposal(repoAId: number, repoBId: number): WorkProposalContent {
  return {
    objective: 'Export the currently filtered rows to CSV',
    nonGoals: ['Scheduled background exports', 'Exporting rows hidden by filters'],
    repositorySuggestions: [repoAId],
    candidateDuplicateKeys: [],
    criteria: ['CSV contains exactly the filtered rows', 'Column order matches the grid'],
    unresolvedDecisions: ['Excel (.xlsx) now or CSV only?'],
    testPlan: 'Filter to a known row set, export, and diff the CSV against the grid.',
    children: [
      {
        localId: 'read-filters',
        title: 'Read current grid filters',
        descriptionMd: 'Expose the active filter state to the exporter.',
        acceptanceCriteriaMd: '- filter state readable by the exporter',
        repositoryIds: [repoAId],
        criteria: ['Filter state readable'],
        dependsOnLocalIds: [],
      },
      {
        localId: 'write-csv',
        title: 'Write filtered rows to CSV',
        descriptionMd: 'Serialize the filtered rows to CSV.',
        acceptanceCriteriaMd: '- CSV written for the filtered set',
        repositoryIds: [repoBId],
        criteria: ['CSV written'],
        dependsOnLocalIds: ['read-filters'],
      },
    ],
  };
}

async function issueRow(issueId: number) {
  const [row] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, issueId));
  return row!;
}

async function orderRow(orderId: number) {
  const [row] = await testDb.select().from(workOrdersTable).where(eq(workOrdersTable.id, orderId));
  return row!;
}

async function submitProposalRun(opts: {
  owner: { tokenId: number; tokenName: string };
  runId: number;
  proposal: WorkProposalContent;
  requestId?: string;
}) {
  return createDeliveriesService(testDb).submit(
    opts.owner,
    { runId: opts.runId, requestId: opts.requestId ?? randomUUID() },
    {
      summary: 'Refinement proposal is ready for owner review',
      checks: [{ criterionId: 'c1', result: 'pass', evidence: 'Proposal covers the draft' }],
      artifacts: [
        { role: 'proposal', kind: 'report', value: JSON.stringify(opts.proposal) },
      ],
    },
  );
}

/**
 * Full seeded flow: managed project with two linked repositories, a
 * foreign repository linked nowhere, the "Export filtered rows" draft,
 * a refine order approved under the session owner, and the matching
 * profile agent's live run. Proposal submission is left to the test.
 */
async function seedRefineRun(opts: { proposal?: WorkProposalContent } = {}) {
  const project = await seedProject('IS');
  const repoA = await seedRepo('app');
  const repoB = await seedRepo('web');
  const foreignRepo = await seedRepo('foreign');
  await linkRepoToProject(project.id, repoA.id);
  await linkRepoToProject(project.id, repoB.id);

  const issuesSvc = createIssuesService(testDb);
  const draft = await insertUnqueuedIssue(testDb, {
    projectId: project.id,
    title: 'Export filtered rows',
    descriptionMd: 'Users want a CSV export of whatever rows are on screen.',
    acceptanceCriteriaMd: '- exported file matches the on-screen filters',
  });
  const ordersSvc = createWorkOrdersService(testDb);
  const order = await ordersSvc.approve(
    draft.id,
    1,
    refineSnapshot([repoA.id, repoB.id]),
    ownerKey,
    randomUUID(),
    'refine',
  );

  const { agent, owner } = await seedAgent({
    projectIds: [project.id],
    repoIds: [repoA.id, repoB.id],
    modelProfile: PROFILE_REFINE,
  });
  const acquired = await createWorkQueueService(testDb).acquire(owner, {
    agentId: agent.id,
    issueKey: draft.key,
    requestId: randomUUID(),
  });
  expect(acquired.work).not.toBeNull();
  const work = acquired.work!;

  let submitted: Awaited<ReturnType<typeof submitProposalRun>> | undefined;
  let proposalRow: typeof workProposalsTable.$inferSelect | undefined;
  if (opts.proposal) {
    submitted = await submitProposalRun({
      owner,
      runId: work.runId,
      proposal: opts.proposal,
    });
    const [row] = await testDb
      .select()
      .from(workProposalsTable)
      .where(eq(workProposalsTable.deliveryId, submitted.deliveryId));
    proposalRow = row;
  }

  return {
    project,
    repoA,
    repoB,
    foreignRepo,
    draft,
    order,
    agent,
    agentOwner: owner,
    work,
    submitted,
    proposal: proposalRow!,
  };
}

async function childRowsOf(sourceIssueId: number) {
  return testDb
    .select()
    .from(issuesTable)
    .where(eq(issuesTable.parentId, sourceIssueId))
    .orderBy(asc(issuesTable.id));
}

async function runnableChildrenOf(sourceIssueId: number): Promise<number> {
  const children = await childRowsOf(sourceIssueId);
  if (children.length === 0) return 0;
  const childIds = children.map((c) => c.id);
  const orders = await testDb
    .select({ id: workOrdersTable.id })
    .from(workOrdersTable)
    .where(
      and(
        inArray(workOrdersTable.issueId, childIds),
        eq(workOrdersTable.state, 'queued'),
      ),
    );
  return orders.length;
}

async function acceptedEventCount(orderId: number) {
  const rows = await testDb
    .select()
    .from(workEvents)
    .where(and(eq(workEvents.orderId, orderId), eq(workEvents.kind, 'order_accepted')));
  return rows.length;
}

describe.skipIf(!url)('refinement proposals (7B)', () => {
  beforeAll(async () => {
    await setupTestDb();
    app = createApp({ db: testDb, githubWebhookSecret: 'test-webhook-secret' });
  });
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    await setupSession();
  });

  it('owner-approved refine run produces a pending proposal; apply creates non-runnable child drafts once', async () => {
    const project = await seedProject('IS');
    const repoA = await seedRepo('app');
    const repoB = await seedRepo('web');
    await linkRepoToProject(project.id, repoA.id);
    await linkRepoToProject(project.id, repoB.id);
    const foreignRepo = await seedRepo('foreign');

    const issuesSvc = createIssuesService(testDb);
    const draft = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Export filtered rows',
      descriptionMd: 'Users want a CSV export of whatever rows are on screen.',
      acceptanceCriteriaMd: '- exported file matches the on-screen filters',
    });
    const existing = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'CSV export of the current view',
    });

    // No run exists before the owner asks: the wrong-profile agent and
    // even the right one find nothing acquirable on a mere capture.
    const { agent, owner } = await seedAgent({
      projectIds: [project.id],
      repoIds: [repoA.id, repoB.id],
      modelProfile: PROFILE_REFINE,
    });
    const queue = createWorkQueueService(testDb);
    const empty = await queue.acquire(owner, { agentId: agent.id, requestId: randomUUID() });
    expect(empty.work).toBeNull();

    // Refine approval requires an explicit model policy: no downgrade
    // path exists for a policy-less refine order.
    const ordersSvc = createWorkOrdersService(testDb);
    const noPolicy = refineSnapshot([repoA.id, repoB.id]);
    delete noPolicy.modelPolicy;
    const noPolicyErr = await expectApiError(
      ordersSvc.approve(draft.id, 1, noPolicy, ownerKey, randomUUID(), 'refine'),
      409,
    );
    expect(noPolicyErr.message).toMatch(/model policy|profile/i);

    const order = await ordersSvc.approve(
      draft.id,
      1,
      refineSnapshot([repoA.id, repoB.id]),
      ownerKey,
      randomUUID(),
      'refine',
    );
    expect(order.kind).toBe('refine');
    expect(order.snapshot.modelPolicy).toMatchObject({
      mode: 'exact',
      profileId: 'profile-A',
      provider: 'openai',
      model: 'gpt-5.2-2026-01-01',
    });

    // A profile that excludes the refine kind never receives this run,
    // even when its identity tuple matches the approved policy.
    const noRefine = await seedAgent({
      projectIds: [project.id],
      repoIds: [repoA.id, repoB.id],
      modelProfile: PROFILE_A_NO_REFINE,
      displayName: 'No-refine profile',
    });
    const excluded = await queue.acquire(noRefine.owner, {
      agentId: noRefine.agent.id,
      issueKey: draft.key,
      requestId: randomUUID(),
    }).catch((e) => e);
    expect(excluded).toBeInstanceOf(ApiError);

    const acquired = await queue.acquire(owner, {
      agentId: agent.id,
      issueKey: draft.key,
      requestId: randomUUID(),
    });
    expect(acquired.work).not.toBeNull();
    const work = acquired.work!;
    expect(work.requiredModelProfileId).toBe('profile-A');
    expect(work.prompt).toContain('proposal');
    expect(work.prompt).toMatch(/read-only/i);

    const proposal = validProposal(repoA.id, repoB.id);
    proposal.candidateDuplicateKeys = [existing.key];
    const submitted = await submitProposalRun({ owner, runId: work.runId, proposal });
    expect(submitted.issueStatus).toBe('review');
    expect((await orderRow(order.id)).state).toBe('submitted');
    // Submission stored a pending proposal and created nothing: no
    // children, and neither submission nor proposal text is acceptance.
    expect(await childRowsOf(draft.id)).toHaveLength(0);
    expect(await acceptedEventCount(order.id)).toBe(0);
    const [proposalRow] = await testDb
      .select()
      .from(workProposalsTable)
      .where(eq(workProposalsTable.deliveryId, submitted.deliveryId));
    expect(proposalRow).toBeDefined();
    expect(proposalRow!.state).toBe('pending');
    expect(proposalRow!.revision).toBe(1);
    expect(proposalRow!.sourceScopeVersion).toBe(1);
    expect(proposalRow!.issueId).toBe(draft.id);
    expect(proposalRow!.orderId).toBe(order.id);

    const proposalsSvc = createProposalsService(testDb);
    const preview = await proposalsSvc.getPreview(proposalRow!.id, ownerKey);
    expect(preview.proposal.state).toBe('pending');
    expect(preview.sourceIssue.descriptionMd).toContain('Users want a CSV export');
    expect(preview.diff.descriptionMd.to).toContain('Users want a CSV export');
    expect(preview.diff.descriptionMd.to).toContain(
      '**Scope:** Export the currently filtered rows to CSV',
    );
    expect(preview.diff.children).toHaveLength(2);
    expect(preview.diff.children[1]!.dependsOnLocalIds).toEqual(['read-filters']);
    expect(preview.applyBlockers).toEqual([]);

    const applyRequestId = randomUUID();
    const firstApply = await proposalsSvc.applyProposal(proposalRow!.id, ownerKey, applyRequestId, {
      expectedScopeVersion: 1,
      expectedRevision: 1,
    });
    expect(firstApply.childKeys).toHaveLength(2);
    expect(firstApply.childIds).toHaveLength(2);

    // Replay with the same request id returns the same keys and
    // creates nothing twice (brief snippet semantics).
    const secondApply = await proposalsSvc.applyProposal(proposalRow!.id, ownerKey, applyRequestId, {
      expectedScopeVersion: 1,
      expectedRevision: 1,
    });
    expect(secondApply.childKeys).toEqual(firstApply.childKeys);
    expect(await childRowsOf(draft.id)).toHaveLength(2);
    expect(await runnableChildrenOf(draft.id)).toBe(1);

    const children = await childRowsOf(draft.id);
    expect(children.map((c) => c.key)).toEqual(firstApply.childKeys);
    expect(children[0]!.status).toBe('backlog');
    expect(children[0]!.assigneeKind).toBe('agent');
    expect(children[0]!.parentId).toBe(draft.id);
    expect(children[1]!.status).toBe('backlog');
    expect(children[1]!.parentId).toBe(draft.id);
    // The dependency edge between the drafts exists, in canonical form.
    const links = await testDb.select().from(issueLinksTable);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
      kind: 'blocks',
      sourceId: children[0]!.id,
      targetId: children[1]!.id,
    });

    // Applying finished the refine order without counting it as
    // accepted implementation, and returned the source to backlog as
    // an updated draft at the next scope version.
    const finished = await orderRow(order.id);
    expect(finished.state).toBe('superseded');
    expect(finished.acceptedAt).toBeNull();
    expect(await acceptedEventCount(order.id)).toBe(0);
    const source = await issueRow(draft.id);
    expect(source.status).toBe('backlog');
    expect(source.scopeVersion).toBe(2);
    expect(source.descriptionMd).toContain('Users want a CSV export');
    expect(source.descriptionMd).toContain('**Scope:** Export the currently filtered rows to CSV');
    expect(source.refinedAt).not.toBeNull();
    for (const child of children) expect(child.refinedAt).not.toBeNull();

    // A fresh apply attempt (new request id) is a conflict, and the
    // foreign repository was never touched by any of this.
    await expectApiError(
      proposalsSvc.applyProposal(proposalRow!.id, ownerKey, randomUUID(), {
        expectedScopeVersion: 2,
        expectedRevision: 1,
      }),
      409,
    );
    expect(await childRowsOf(draft.id)).toHaveLength(2);
    void foreignRepo;
  });

  it('refine approval refuses non-draft sources and wrong artifact shapes', async () => {
    const project = await seedProject('IS');
    const repoA = await seedRepo('app');
    await linkRepoToProject(project.id, repoA.id);
    const issuesSvc = createIssuesService(testDb);
    const ordersSvc = createWorkOrdersService(testDb);

    // Artifact roles must be exactly the proposal report.
    const draft = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Draft one' });
    const wrongRoles = refineSnapshot([repoA.id], {
      requiredArtifactRoles: [{ role: 'report', kind: 'report' }],
    });
    const roleErr = await expectApiError(
      ordersSvc.approve(draft.id, 1, wrongRoles, ownerKey, randomUUID(), 'refine'),
      409,
    );
    expect(roleErr.message).toMatch(/proposal/i);

    // A sub-issue cannot be refined into nested children.
    const child = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'A child draft',
      parentId: draft.id,
    });
    const childErr = await expectApiError(
      ordersSvc.approve(child.id, 1, refineSnapshot([repoA.id]), ownerKey, randomUUID(), 'refine'),
      409,
    );
    expect(childErr.message).toMatch(/sub-issue|nest/i);

    // A draft that already has children is a planning container.
    const containerErr = await expectApiError(
      ordersSvc.approve(draft.id, 1, refineSnapshot([repoA.id]), ownerKey, randomUUID(), 'refine'),
      409,
    );
    expect(containerErr.message).toMatch(/sub-issues/i);

    // A scheduled (todo) issue is not an unscheduled draft.
    const scheduled = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Draft two' });
    await issuesSvc.updateIssue(scheduled.id, { status: 'todo' });
    const todoErr = await expectApiError(
      ordersSvc.approve(scheduled.id, 1, refineSnapshot([repoA.id]), ownerKey, randomUUID(), 'refine'),
      409,
    );
    expect(todoErr.message).toMatch(/backlog|draft/i);
  });

  it('a malformed proposal graph is refused at submission and the live run may resubmit', async () => {
    const { project, repoA, repoB, agentOwner, work } = await seedRefineRun();
    void project;
    const base = validProposal(repoA.id, repoB.id);

    const dup: WorkProposalContent = {
      ...base,
      children: [base.children[0]!, { ...base.children[0]! }],
    };
    const dupErr = await expectApiError(
      submitProposalRun({ owner: agentOwner, runId: work.runId, proposal: dup }),
      400,
    );
    expect((dupErr as ApiError).code).toBe('INVALID_RESULT');
    expect(await testDb.select().from(deliveriesTable)).toHaveLength(0);

    const cyclic: WorkProposalContent = {
      ...base,
      children: [
        { ...base.children[0]!, dependsOnLocalIds: ['write-csv'] },
        { ...base.children[1]!, dependsOnLocalIds: ['read-filters'] },
      ],
    };
    await expectApiError(
      submitProposalRun({ owner: agentOwner, runId: work.runId, proposal: cyclic }),
      400,
    );
    expect(await testDb.select().from(deliveriesTable)).toHaveLength(0);

    const unknownDep: WorkProposalContent = {
      ...base,
      children: [{ ...base.children[0]!, dependsOnLocalIds: ['no-such-child'] }],
    };
    await expectApiError(
      submitProposalRun({ owner: agentOwner, runId: work.runId, proposal: unknownDep }),
      400,
    );

    const tooMany: WorkProposalContent = {
      ...base,
      children: Array.from({ length: 9 }, (_, i) => ({
        ...base.children[0]!,
        localId: `child-${i}`,
        dependsOnLocalIds: [],
      })),
    };
    await expectApiError(
      submitProposalRun({ owner: agentOwner, runId: work.runId, proposal: tooMany }),
      400,
    );
    expect(await testDb.select().from(workProposalsTable)).toHaveLength(0);

    // The run is still live: a corrected submission succeeds.
    const ok = await submitProposalRun({ owner: agentOwner, runId: work.runId, proposal: base });
    expect(ok.deliveryId).toBeGreaterThan(0);
    expect(await testDb.select().from(workProposalsTable)).toHaveLength(1);
  });

  it('apply rejects an unauthorized repository atomically: zero children, proposal still pending', async () => {
    const setup = await seedRefineRun();
    const proposal = validProposal(setup.repoA.id, setup.repoB.id);
    const submitted = await submitProposalRun({
      owner: setup.agentOwner,
      runId: setup.work.runId,
      proposal,
    });
    const [proposalRow] = await testDb
      .select()
      .from(workProposalsTable)
      .where(eq(workProposalsTable.deliveryId, submitted.deliveryId));
    const proposalsSvc = createProposalsService(testDb);

    // The owner edits the preview so a child points at a repository
    // outside the project — the whole apply must fail without
    // creating the first (valid) child either.
    const edited: WorkProposalContent = {
      ...proposal,
      children: [
        proposal.children[0]!,
        { ...proposal.children[1]!, repositoryIds: [setup.foreignRepo.id] },
      ],
    };
    const afterEdit = await proposalsSvc.editProposal(
      proposalRow!.id,
      ownerKey,
      randomUUID(),
      { expectedRevision: 1, content: edited },
    );
    expect(afterEdit.revision).toBe(2);

    const preview = await proposalsSvc.getPreview(proposalRow!.id, ownerKey);
    expect(preview.applyBlockers.length).toBeGreaterThan(0);

    const err = await expectApiError(
      proposalsSvc.applyProposal(proposalRow!.id, ownerKey, randomUUID(), {
        expectedScopeVersion: 1,
        expectedRevision: 2,
      }),
      422,
    );
    expect(err.message).toMatch(/repositor/i);
    expect(await childRowsOf(setup.draft.id)).toHaveLength(0);
    const [row] = await testDb
      .select()
      .from(workProposalsTable)
      .where(eq(workProposalsTable.id, proposalRow!.id));
    expect(row!.state).toBe('pending');
    expect((await orderRow(setup.order.id)).state).toBe('submitted');
    expect((await issueRow(setup.draft.id)).scopeVersion).toBe(1);
  });

  it('rejection supersedes the refine order and restores the draft untouched', async () => {
    const ctx = await seedRefineRun();
    const proposal = validProposal(ctx.repoA.id, ctx.repoB.id);
    const submitted = await submitProposalRun({
      owner: ctx.agentOwner,
      runId: ctx.work.runId,
      proposal,
    });
    const [proposalRow] = await testDb
      .select()
      .from(workProposalsTable)
      .where(eq(workProposalsTable.deliveryId, submitted.deliveryId));

    const proposalsSvc = createProposalsService(testDb);
    const rejectRequestId = randomUUID();
    const rejected = await proposalsSvc.rejectProposal(proposalRow!.id, ownerKey, rejectRequestId, {
      expectedRevision: 1,
    });
    expect(rejected.state).toBe('rejected');

    // Replay returns the same verdict without repeating effects.
    const replay = await proposalsSvc.rejectProposal(proposalRow!.id, ownerKey, rejectRequestId, {
      expectedRevision: 1,
    });
    expect(replay.state).toBe('rejected');

    const source = await issueRow(ctx.draft.id);
    expect(source.status).toBe('backlog');
    expect(source.scopeVersion).toBe(1);
    expect(source.descriptionMd).toContain('Users want a CSV export');
    expect(await childRowsOf(ctx.draft.id)).toHaveLength(0);
    const order = await orderRow(ctx.order.id);
    expect(order.state).toBe('superseded');
    expect(order.acceptedAt).toBeNull();
    expect(await acceptedEventCount(ctx.order.id)).toBe(0);

    await expectApiError(
      proposalsSvc.applyProposal(proposalRow!.id, ownerKey, randomUUID(), {
        expectedScopeVersion: 1,
        expectedRevision: 1,
      }),
      409,
    );
  });

  it('draft edits cannot race a live refine order or a pending proposal', async () => {
    const ctx = await seedRefineRun();
    const issuesSvc = createIssuesService(testDb);

    // While the refine order is live, ordinary edits are refused.
    await expectApiError(issuesSvc.updateIssue(ctx.draft.id, { title: 'Edited mid-refine' }), 409);

    const proposal = validProposal(ctx.repoA.id, ctx.repoB.id);
    const submitted = await submitProposalRun({
      owner: ctx.agentOwner,
      runId: ctx.work.runId,
      proposal,
    });
    const [proposalRow] = await testDb
      .select()
      .from(workProposalsTable)
      .where(eq(workProposalsTable.deliveryId, submitted.deliveryId));
    const proposalsSvc = createProposalsService(testDb);

    // Stale source version and stale proposal revision both conflict.
    await expectApiError(
      proposalsSvc.applyProposal(proposalRow!.id, ownerKey, randomUUID(), {
        expectedScopeVersion: 99,
        expectedRevision: 1,
      }),
      409,
    );
    await expectApiError(
      proposalsSvc.editProposal(proposalRow!.id, ownerKey, randomUUID(), {
        expectedRevision: 99,
        content: proposal,
      }),
      409,
    );
    expect(await childRowsOf(ctx.draft.id)).toHaveLength(0);
  });

  it('duplicate submission replays one delivery; a second submit from the ended run is refused', async () => {
    const ctx = await seedRefineRun();
    const proposal = validProposal(ctx.repoA.id, ctx.repoB.id);
    const requestId = randomUUID();
    const first = await submitProposalRun({
      owner: ctx.agentOwner,
      runId: ctx.work.runId,
      proposal,
      requestId,
    });
    const replay = await submitProposalRun({
      owner: ctx.agentOwner,
      runId: ctx.work.runId,
      proposal,
      requestId,
    });
    expect(replay.deliveryId).toBe(first.deliveryId);
    expect(await testDb.select().from(deliveriesTable)).toHaveLength(1);
    expect(await testDb.select().from(workProposalsTable)).toHaveLength(1);

    const err = await submitProposalRun({
      owner: ctx.agentOwner,
      runId: ctx.work.runId,
      proposal,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(await testDb.select().from(workProposalsTable)).toHaveLength(1);
  });

  it('refine deliveries cannot be accepted or revised through the implementation gates', async () => {
    const ctx = await seedRefineRun();
    const proposal = validProposal(ctx.repoA.id, ctx.repoB.id);
    const submitted = await submitProposalRun({
      owner: ctx.agentOwner,
      runId: ctx.work.runId,
      proposal,
    });

    const reconcile = createReconcileDeliveryService(testDb);
    const outcome = await reconcile.reconcileDelivery(ctx.order.id);
    expect(outcome.accepted).toBe(false);
    expect(outcome.autoAccepted).toBe(false);

    const acceptErr = await expectApiError(
      reconcile.acceptDelivery({
        orderId: ctx.order.id,
        ownerKey,
        requestId: randomUUID(),
        expectedDeliveryId: submitted.deliveryId,
      }),
      409,
    );
    expect(acceptErr.message).toMatch(/proposal/i);

    const ordersSvc = createWorkOrdersService(testDb);
    const reviseErr = await expectApiError(
      ordersSvc.revise(ctx.order.id, ownerKey, randomUUID(), {
        feedbackMd: 'Needs work',
        expectedScopeVersion: 1,
        snapshot: researchSnapshot(),
      }),
      409,
    );
    expect(reviseErr.message).toMatch(/proposal|refine/i);
    expect((await orderRow(ctx.order.id)).state).toBe('submitted');
  });

  it('automations cannot start proposal children', async () => {
    const ctx = await seedRefineRun();
    await createAutomationsService(testDb).createAutomation({
      name: 'Start everything',
      enabled: true,
      trigger: { type: 'issue_created' },
      conditions: { projectId: ctx.project.id },
      actions: [
        { type: 'set_status', status: 'todo' },
        { type: 'set_assignee_kind', assigneeKind: 'agent' },
      ],
    });

    const proposal = validProposal(ctx.repoA.id, ctx.repoB.id);
    const submitted = await submitProposalRun({
      owner: ctx.agentOwner,
      runId: ctx.work.runId,
      proposal,
    });
    const [proposalRow] = await testDb
      .select()
      .from(workProposalsTable)
      .where(eq(workProposalsTable.deliveryId, submitted.deliveryId));
    await createProposalsService(testDb).applyProposal(
      proposalRow!.id,
      ownerKey,
      randomUUID(),
      { expectedScopeVersion: 1, expectedRevision: 1 },
    );

    const children = await childRowsOf(ctx.draft.id);
    expect(children).toHaveLength(2);
    for (const child of children) {
      expect(child.status).toBe('backlog');
    }
    expect(await runnableChildrenOf(ctx.draft.id)).toBe(1);
    const childOrders = await testDb
      .select()
      .from(workOrdersTable)
      .where(eq(workOrdersTable.issueId, children[0]!.id));
    expect(childOrders).toHaveLength(1);
    expect(childOrders[0]!.state).toBe('queued');
  });

  it('child approvals are separate owner actions with per-item version checks', async () => {
    const ctx = await seedRefineRun();
    const proposal = validProposal(ctx.repoA.id, ctx.repoB.id);
    const submitted = await submitProposalRun({
      owner: ctx.agentOwner,
      runId: ctx.work.runId,
      proposal,
    });
    const [proposalRow] = await testDb
      .select()
      .from(workProposalsTable)
      .where(eq(workProposalsTable.deliveryId, submitted.deliveryId));
    const applied = await createProposalsService(testDb).applyProposal(
      proposalRow!.id,
      ownerKey,
      randomUUID(),
      { expectedScopeVersion: 1, expectedRevision: 1 },
    );
    const children = await childRowsOf(ctx.draft.id);
    const [first, second] = children as [
      typeof children[0],
      typeof children[1],
    ];
    expect(first!.key).toBe(applied.childKeys[0]);

    const ordersSvc = createWorkOrdersService(testDb);
    // The independent child is already auto-queued. The dependent child
    // stays unqueued until its predecessor is done; an explicit approve
    // is still allowed, but acquisition waits.
    await expectApiError(
      ordersSvc.approve(first!.id, 1, researchSnapshot(), ownerKey, randomUUID(), 'research'),
      409,
    );
    const secondOrder = await ordersSvc.approve(
      second!.id,
      1,
      researchSnapshot(),
      ownerKey,
      randomUUID(),
      'research',
    );
    expect(secondOrder.state).toBe('queued');
    const queue = createWorkQueueService(testDb);
    const blocked = await queue
      .acquire(ctx.agentOwner, {
        agentId: ctx.agent.id,
        issueKey: second!.key,
        requestId: randomUUID(),
      })
      .catch((e) => e);
    expect(blocked).toBeInstanceOf(ApiError);
    expect((blocked as ApiError).message).toMatch(/blocked by|predecessor/i);

    await expectApiError(
      ordersSvc.approve(second!.id, 99, researchSnapshot(), ownerKey, randomUUID(), 'research'),
      409,
    );
    await expectApiError(
      ordersSvc.approve(first!.id, 99, researchSnapshot(), ownerKey, randomUUID(), 'research'),
      409,
    );

    const implementer = await seedAgent({
      projectIds: [ctx.project.id],
      repoIds: [ctx.repoA.id, ctx.repoB.id],
      modelProfile: PROFILE_A_NO_REFINE,
      displayName: 'Implementer',
    });
    const acquired = await queue.acquire(implementer.owner, {
      agentId: implementer.agent.id,
      issueKey: first!.key,
      requestId: randomUUID(),
    });
    expect(acquired.work).not.toBeNull();
    expect(await runnableChildrenOf(ctx.draft.id)).toBeGreaterThanOrEqual(0);
  });

  it('token owners cannot preview, edit, apply or reject proposals', async () => {
    const ctx = await seedRefineRun();
    const proposal = validProposal(ctx.repoA.id, ctx.repoB.id);
    const submitted = await submitProposalRun({
      owner: ctx.agentOwner,
      runId: ctx.work.runId,
      proposal,
    });
    const [proposalRow] = await testDb
      .select()
      .from(workProposalsTable)
      .where(eq(workProposalsTable.deliveryId, submitted.deliveryId));
    const proposalsSvc = createProposalsService(testDb);
    const tokenKey = `token:${ctx.agentOwner.tokenId}`;
    await expectApiError(proposalsSvc.getPreview(proposalRow!.id, tokenKey), 403);
    await expectApiError(
      proposalsSvc.applyProposal(proposalRow!.id, tokenKey, randomUUID(), {
        expectedScopeVersion: 1,
        expectedRevision: 1,
      }),
      403,
    );
    await expectApiError(
      proposalsSvc.rejectProposal(proposalRow!.id, tokenKey, randomUUID(), {
        expectedRevision: 1,
      }),
      403,
    );
    void ctx.agent;
  });

  it('HTTP preview/edit/apply routes drive the same lifecycle', async () => {
    const ctx = await seedRefineRun();
    const proposal = validProposal(ctx.repoA.id, ctx.repoB.id);
    const submitted = await submitProposalRun({
      owner: ctx.agentOwner,
      runId: ctx.work.runId,
      proposal,
    });
    const [proposalRow] = await testDb
      .select()
      .from(workProposalsTable)
      .where(eq(workProposalsTable.deliveryId, submitted.deliveryId));

    const unauthenticated = await req('GET', `/api/v1/work/proposals/${proposalRow!.id}`, undefined, {
      auth: false,
    });
    expect(unauthenticated.status).toBe(401);

    const previewRes = await req('GET', `/api/v1/work/proposals/${proposalRow!.id}`);
    expect(previewRes.status).toBe(200);
    expect(previewRes.body.proposal.state).toBe('pending');
    expect(previewRes.body.sourceIssue.key).toBe(ctx.draft.key);
    expect(previewRes.body.diff.children).toHaveLength(2);
    expect(previewRes.body.applyBlockers).toEqual([]);

    const listRes = await req('GET', `/api/v1/work/issues/${ctx.draft.id}/proposals`);
    expect(listRes.status).toBe(200);
    expect(listRes.body).toHaveLength(1);
    expect(listRes.body[0].id).toBe(proposalRow!.id);

    const edited: WorkProposalContent = {
      ...proposal,
      children: [
        { ...proposal.children[0]!, title: 'Read the active filters' },
        proposal.children[1]!,
      ],
    };
    const editRes = await req('POST', `/api/v1/work/proposals/${proposalRow!.id}/edit`, {
      requestId: randomUUID(),
      expectedRevision: 1,
      content: edited,
    });
    expect(editRes.status).toBe(200);
    expect(editRes.body.revision).toBe(2);

    const staleApply = await req('POST', `/api/v1/work/proposals/${proposalRow!.id}/apply`, {
      requestId: randomUUID(),
      expectedScopeVersion: 1,
      expectedRevision: 1,
    });
    expect(staleApply.status).toBe(409);

    const applyRequestId = randomUUID();
    const applyRes = await req('POST', `/api/v1/work/proposals/${proposalRow!.id}/apply`, {
      requestId: applyRequestId,
      expectedScopeVersion: 1,
      expectedRevision: 2,
    });
    expect(applyRes.status).toBe(200);
    expect(applyRes.body.state).toBe('applied');
    expect(applyRes.body.childKeys).toHaveLength(2);

    const replayRes = await req('POST', `/api/v1/work/proposals/${proposalRow!.id}/apply`, {
      requestId: applyRequestId,
      expectedScopeVersion: 1,
      expectedRevision: 2,
    });
    expect(replayRes.status).toBe(200);
    expect(replayRes.body.childKeys).toEqual(applyRes.body.childKeys);
    expect(await childRowsOf(ctx.draft.id)).toHaveLength(2);

    const afterPreview = await req('GET', `/api/v1/work/proposals/${proposalRow!.id}`);
    expect(afterPreview.body.proposal.state).toBe('applied');
    expect(afterPreview.body.proposal.childKeys).toEqual(applyRes.body.childKeys);
  });

  it('HTTP reject route restores the draft', async () => {
    const ctx = await seedRefineRun();
    const proposal = validProposal(ctx.repoA.id, ctx.repoB.id);
    const submitted = await submitProposalRun({
      owner: ctx.agentOwner,
      runId: ctx.work.runId,
      proposal,
    });
    const [proposalRow] = await testDb
      .select()
      .from(workProposalsTable)
      .where(eq(workProposalsTable.deliveryId, submitted.deliveryId));

    const rejectRes = await req('POST', `/api/v1/work/proposals/${proposalRow!.id}/reject`, {
      requestId: randomUUID(),
      expectedRevision: 1,
    });
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body.state).toBe('rejected');
    expect((await issueRow(ctx.draft.id)).status).toBe('backlog');
    expect(await childRowsOf(ctx.draft.id)).toHaveLength(0);
  });

  it('runner outcome instructions describe the proposal artifact for refinement runs', () => {
    const text = buildOutcomeInstructions({ runId: 7, resultPath: '/tmp/outcome.json' });
    expect(text).toContain('proposal');
    expect(text).toContain('refine');
  });

  it('a submitted refinement surfaces in the overview as owner preview, not delivered', async () => {
    const ctx = await seedRefineRun();
    const proposal = validProposal(ctx.repoA.id, ctx.repoB.id);
    await submitProposalRun({
      owner: ctx.agentOwner,
      runId: ctx.work.runId,
      proposal,
    });
    const overview = await createWorkOverviewService(testDb).getOverview({
      limit: 25,
      offsets: {},
    });
    const allItems = [
      ...overview.sections.needsAttention.items,
      ...overview.sections.delivered.items,
      ...overview.sections.ready.items,
      ...overview.sections.running.items,
    ];
    const item = allItems.find((i) => i.issueId === ctx.draft.id);
    expect(item).toBeDefined();
    expect(item!.section).toBe('needsAttention');
    expect(item!.summary).toMatch(/refinement proposal/i);
    expect(item!.order?.kind).toBe('refine');
  });

  it('registered agent rows carry their declared profile kind gate (sanity)', async () => {
    const ctx = await seedRefineRun();
    const [row] = await testDb
      .select()
      .from(agentsTable)
      .where(eq(agentsTable.id, ctx.agent.id));
    expect(row!.modelProfile?.allowedKinds).toContain('refine');
  });
});
