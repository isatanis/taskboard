import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { setupTestDb, testDb, truncateAll, closeTestDb } from '../setup/testDb.js';
import {
  agentRuns,
  agents,
  apiTokens,
  issues as issuesTable,
  projects,
  repositories,
  users,
} from '../../src/server/db/schema.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { createWorkQueueService } from '../../src/server/services/workQueue.js';
import { createWorkOverviewService } from '../../src/server/services/workOverview.js';
import { ApiError } from '../../src/server/lib/errors.js';
import type {
  AgentModelProfile,
  WorkOrderSnapshot,
} from '../../src/shared/contracts.js';

const url = process.env.TEST_DATABASE_URL;
const BASE_MS = Date.parse('2026-01-01T00:00:00.000Z');
let nowMs = BASE_MS;
const now = () => new Date(nowMs);
function resetClock() {
  nowMs = BASE_MS;
}

async function seedUser(email = 'owner@example.com') {
  const [user] = await testDb.insert(users).values({ email, passwordHash: 'hash' }).returning();
  return user;
}

async function seedToken(name = 'runner-token') {
  const [token] = await testDb
    .insert(apiTokens)
    .values({ name, tokenHash: `hash-${name}-${randomUUID()}` })
    .returning();
  return token;
}

async function seedProject(keyPrefix = 'IS') {
  const [project] = await testDb
    .insert(projects)
    .values({ name: `Project ${keyPrefix}`, slug: keyPrefix.toLowerCase(), keyPrefix, executionMode: 'managed' })
    .returning();
  return project;
}

async function seedRepo(slug = 'repo') {
  const [repo] = await testDb.insert(repositories).values({ name: 'Repo', slug }).returning();
  return repo;
}

const PROFILE_A: AgentModelProfile = {
  profileId: 'profile-A',
  provider: 'openai',
  model: 'gpt-5.2-2026-01-01',
  reasoningEffort: 'high',
  allowedKinds: ['implement', 'research'],
  pricingSupported: true,
};
const PROFILE_B: AgentModelProfile = {
  profileId: 'profile-B',
  provider: 'anthropic',
  model: 'claude-opus-4-1-2026-01-01',
  allowedKinds: ['implement', 'research'],
};

function researchSnapshot(overrides: Partial<WorkOrderSnapshot> = {}): WorkOrderSnapshot {
  return {
    objective: 'Investigate options',
    description: '',
    criteria: [{ id: 'c1', text: 'Report written' }],
    allowedRepositoryIds: [],
    requiredCapabilities: [],
    requiredArtifactRoles: [{ role: 'report', kind: 'report' }],
    requiresHumanReview: true,
    maxAttempts: 3,
    initialBaseCommits: [],
    ...overrides,
  };
}

async function expectApiError(promise: Promise<unknown>, status: number) {
  const err = await promise.catch((e) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).status).toBe(status);
  return err as ApiError;
}

async function approveIssue(opts: {
  title: string;
  project: typeof projects.$inferSelect;
  parentId?: number;
  priority?: 'urgent' | 'high' | 'medium' | 'low' | 'none';
  snapshot?: WorkOrderSnapshot;
  kind?: 'implement' | 'research';
}) {
  const issuesSvc = createIssuesService(testDb, { now });
  const created = await issuesSvc.createIssue({
    projectId: opts.project.id,
    title: opts.title,
    ...(opts.priority !== undefined ? { priority: opts.priority } : {}),
    ...(opts.parentId !== undefined ? { parentId: opts.parentId } : {}),
  });
  const user = await seedUser(`approver-${randomUUID()}@example.com`);
  const ordersSvc = createWorkOrdersService(testDb, { now });
  const order = await ordersSvc.approve(
    created.id,
    1,
    opts.snapshot ?? researchSnapshot(),
    `user:${user.id}`,
    randomUUID(),
    opts.kind,
  );
  return { issue: created, order, user };
}

async function seedAgent(opts: {
  projectIds: number[];
  repoIds?: number[];
  capabilities?: string[];
  kind?: 'runner' | 'interactive';
  modelProfile?: AgentModelProfile | null;
  displayName?: string;
}) {
  const token = await seedToken(`tok-${randomUUID()}`);
  const agent = await createAgentsService(testDb).registerAgent({
    tokenId: token.id,
    displayName: opts.displayName ?? 'Runner',
    kind: opts.kind ?? 'runner',
    enabled: true,
    capacity: 1,
    allowedProjectIds: opts.projectIds,
    allowedRepositoryIds: opts.repoIds ?? [],
    capabilityLabels: opts.capabilities ?? [],
    ...(opts.modelProfile !== undefined ? { modelProfile: opts.modelProfile } : {}),
  });
  return { token, agent, owner: { tokenId: token.id, tokenName: token.name } };
}

describe.skipIf(!url)('strict model profile routing (7A)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    resetClock();
    await truncateAll(testDb);
  });

  it('an important child order requiring exact inheritance never reaches a different profile', async () => {
    const project = await seedProject();
    const parentSvc = createIssuesService(testDb, { now });
    const parent = await parentSvc.createIssue({ projectId: project.id, title: 'Parent', priority: 'urgent' });
    // Important child work: an urgent-priority child inheriting the controller's profile-A exactly.
    const { issue, order } = await approveIssue({
      title: 'Important child',
      project,
      priority: 'urgent',
      parentId: parent.id,
      snapshot: researchSnapshot({
        modelPolicy: { mode: 'inherit', parent: 'profile-A' },
      }),
    });
    expect(order.snapshot.modelPolicy).toEqual({ mode: 'inherit', parent: 'profile-A' });

    // Only a different profile is online: it must idle, never take the work.
    const { agent: agentB, owner: ownerB } = await seedAgent({
      projectIds: [project.id],
      modelProfile: PROFILE_B,
      displayName: 'Profile B runner',
    });
    const queue = createWorkQueueService(testDb, { now });
    const empty = await queue.acquire(ownerB, { agentId: agentB.id, requestId: randomUUID() });
    expect(empty.work).toBeNull();

    // A named start by the wrong profile is a conflict naming the requirement.
    const namedErr = await expectApiError(
      queue.acquire(ownerB, {
        agentId: agentB.id,
        issueKey: issue.key,
        requestId: randomUUID(),
      }),
      409,
    );
    expect(namedErr.message).toContain('profile-A');

    // No run was created for the wrong profile.
    const runs = await testDb.select().from(agentRuns).where(eq(agentRuns.orderId, order.id));
    expect(runs).toHaveLength(0);

    // The matching profile acquires, with requested/observed identities recorded.
    const { agent: agentA, owner: ownerA } = await seedAgent({
      projectIds: [project.id],
      modelProfile: PROFILE_A,
      displayName: 'Profile A runner',
    });
    const acq = await queue.acquire(ownerA, { agentId: agentA.id, requestId: randomUUID() });
    expect(acq.work?.issueKey).toBe(issue.key);
    expect(acq.work?.requiredModelProfileId).toBe('profile-A');
    const [run] = await testDb.select().from(agentRuns).where(eq(agentRuns.orderId, order.id));
    expect(run.requestedModelProfileId).toBe('profile-A');
    expect(run.observedModelProfileId).toBe('profile-A');
  });

  it('child approval requires inherit-with-parent or exact — never absent or allowed', async () => {
    const project = await seedProject();
    const parentSvc = createIssuesService(testDb, { now });
    const parent = await parentSvc.createIssue({ projectId: project.id, title: 'Parent', priority: 'urgent' });
    const user = await seedUser();
    const ordersSvc = createWorkOrdersService(testDb, { now });
    const issuesSvc = createIssuesService(testDb, { now });

    const childAbsent = await issuesSvc.createIssue({
      projectId: project.id,
      title: 'Child absent policy',
      priority: 'urgent',
      parentId: parent.id,
    });
    await expectApiError(
      ordersSvc.approve(childAbsent.id, 1, researchSnapshot(), `user:${user.id}`, randomUUID()),
      409,
    );

    const childAllowed = await issuesSvc.createIssue({
      projectId: project.id,
      title: 'Child allowed policy',
      priority: 'urgent',
      parentId: parent.id,
    });
    await expectApiError(
      ordersSvc.approve(
        childAllowed.id,
        1,
        researchSnapshot({ modelPolicy: { mode: 'allowed', profileIds: ['profile-A', 'profile-B'] } }),
        `user:${user.id}`,
        randomUUID(),
      ),
      409,
    );

    // No parent identity named: an explicit exact profile is the fallback.
    const childExact = await issuesSvc.createIssue({
      projectId: project.id,
      title: 'Child exact policy',
      priority: 'urgent',
      parentId: parent.id,
    });
    const order = await ordersSvc.approve(
      childExact.id,
      1,
      researchSnapshot({ modelPolicy: { mode: 'exact', profileId: 'profile-A' } }),
      `user:${user.id}`,
      randomUUID(),
    );
    expect(order.snapshot.modelPolicy).toEqual({ mode: 'exact', profileId: 'profile-A' });
  });

  it('exact policy refuses profile-less and kind-ineligible agents, and records allowed-mode matches', async () => {
    const project = await seedProject();
    const { order } = await approveIssue({
      title: 'Exact profile work',
      project,
      snapshot: researchSnapshot({
        modelPolicy: { mode: 'allowed', profileIds: ['profile-A', 'profile-B'] },
      }),
    });
    const queue = createWorkQueueService(testDb, { now });

    // A registered agent with no model profile declared is unverified: never matches.
    const noProfile = await seedAgent({ projectIds: [project.id], modelProfile: null });
    expect(noProfile.agent.modelProfile).toBeNull();
    const none = await queue.acquire(noProfile.owner, {
      agentId: noProfile.agent.id,
      requestId: randomUUID(),
    });
    expect(none.work).toBeNull();

    // Right profile id, wrong allowed kinds: still ineligible.
    const wrongKind = await seedAgent({
      projectIds: [project.id],
      modelProfile: { ...PROFILE_A, allowedKinds: ['implement'] },
    });
    const stillNone = await queue.acquire(wrongKind.owner, {
      agentId: wrongKind.agent.id,
      requestId: randomUUID(),
    });
    expect(stillNone.work).toBeNull();

    // A listed profile acquires; requested identity is the matched list entry.
    const agentB = await seedAgent({ projectIds: [project.id], modelProfile: PROFILE_B });
    const acq = await queue.acquire(agentB.owner, { agentId: agentB.agent.id, requestId: randomUUID() });
    expect(acq.work?.orderId).toBe(order.id);
    expect(acq.work?.requiredModelProfileId).toBe('profile-B');
    const [run] = await testDb.select().from(agentRuns).where(eq(agentRuns.orderId, order.id));
    expect(run.requestedModelProfileId).toBe('profile-B');
    expect(run.observedModelProfileId).toBe('profile-B');
  });

  it('matches interactive agents too (named start_work path)', async () => {
    const project = await seedProject();
    const { issue } = await approveIssue({
      title: 'Interactive exact work',
      project,
      snapshot: researchSnapshot({ modelPolicy: { mode: 'exact', profileId: 'profile-A' } }),
    });
    const queue = createWorkQueueService(testDb, { now });
    const wrong = await seedAgent({
      projectIds: [project.id],
      kind: 'interactive',
      modelProfile: PROFILE_B,
    });
    await expectApiError(
      queue.acquire(wrong.owner, { agentId: wrong.agent.id, issueKey: issue.key, requestId: randomUUID() }),
      409,
    );
    const right = await seedAgent({
      projectIds: [project.id],
      kind: 'interactive',
      modelProfile: PROFILE_A,
    });
    const acq = await queue.acquire(right.owner, {
      agentId: right.agent.id,
      issueKey: issue.key,
      requestId: randomUUID(),
    });
    expect(acq.work?.issueKey).toBe(issue.key);
  });

  it('a replayed acquisition whose registered profile drifted is stale, never re-served', async () => {
    const project = await seedProject();
    const { order } = await approveIssue({
      title: 'Replay drift work',
      project,
      snapshot: researchSnapshot({ modelPolicy: { mode: 'exact', profileId: 'profile-A' } }),
    });
    const queue = createWorkQueueService(testDb, { now });
    const agentA = await seedAgent({ projectIds: [project.id], modelProfile: PROFILE_A });
    const requestId = randomUUID();
    const first = await queue.acquire(agentA.owner, { agentId: agentA.agent.id, requestId });
    expect(first.work?.orderId).toBe(order.id);

    // The local mapping changed under the live run (simulated by direct row
    // update: registration itself is immutable through the service).
    await testDb.update(agents).set({ modelProfile: PROFILE_B }).where(eq(agents.id, agentA.agent.id));
    const err = await expectApiError(
      queue.acquire(agentA.owner, { agentId: agentA.agent.id, requestId }),
      409,
    );
    expect((err as ApiError & { code?: string }).code ?? err.message).toContain('STALE_RUN');
  });

  it('orders without a model policy keep legacy eligibility for profile-less agents', async () => {
    const project = await seedProject();
    const { order } = await approveIssue({ title: 'Legacy policy work', project });
    const queue = createWorkQueueService(testDb, { now });
    const plain = await seedAgent({ projectIds: [project.id], modelProfile: null });
    const acq = await queue.acquire(plain.owner, { agentId: plain.agent.id, requestId: randomUUID() });
    expect(acq.work?.orderId).toBe(order.id);
    expect(acq.work?.requiredModelProfileId).toBeNull();
    const [run] = await testDb.select().from(agentRuns).where(eq(agentRuns.orderId, order.id));
    expect(run.requestedModelProfileId).toBeNull();
    expect(run.observedModelProfileId).toBeNull();
  });

  it('a monetary ceiling without supported preflight pricing requires owner action at approval', async () => {
    const project = await seedProject();
    const issuesSvc = createIssuesService(testDb, { now });
    const user = await seedUser();
    const ordersSvc = createWorkOrdersService(testDb, { now });
    const issue = await issuesSvc.createIssue({ projectId: project.id, title: 'Priced work' });

    const err = await expectApiError(
      ordersSvc.approve(
        issue.id,
        1,
        researchSnapshot({
          cycleLimits: { maxCostMicros: 500_000, currency: 'USD' },
        }),
        `user:${user.id}`,
        randomUUID(),
      ),
      409,
    );
    expect(err.message).toContain('pricing');

    const order = await ordersSvc.approve(
      issue.id,
      1,
      researchSnapshot({
        cycleLimits: {
          maxWallTimeMs: 3_600_000,
          maxCostMicros: 500_000,
          currency: 'USD',
          pricingSupported: true,
        },
      }),
      `user:${user.id}`,
      randomUUID(),
    );
    expect(order.snapshot.cycleLimits).toEqual({
      maxWallTimeMs: 3_600_000,
      maxCostMicros: 500_000,
      currency: 'USD',
      pricingSupported: true,
    });

    const [issueRow] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, issue.id));
    expect(issueRow.status).toBe('todo');
  });

  it('the operator overview shows why strict work waits when no matching profile is registered', async () => {
    const project = await seedProject();
    const { issue } = await approveIssue({
      title: 'Waiting for profile-A',
      project,
      snapshot: researchSnapshot({ modelPolicy: { mode: 'exact', profileId: 'profile-A' } }),
    });
    const overview = createWorkOverviewService(testDb, { now });

    let view = await overview.getOverview();
    const waiting = view.sections.needsAttention.items.find((i) => i.issueId === issue.id);
    expect(waiting?.attentionKind).toBe('model_profile_unavailable');
    expect(waiting?.blocker).toContain('profile-A');

    // Registering (only) the wrong profile does not clear the wait.
    await seedAgent({ projectIds: [project.id], modelProfile: PROFILE_B });
    view = await overview.getOverview();
    expect(
      view.sections.needsAttention.items.find((i) => i.issueId === issue.id)?.attentionKind,
    ).toBe('model_profile_unavailable');

    // The matching profile makes the item structurally ready again.
    await seedAgent({ projectIds: [project.id], modelProfile: PROFILE_A });
    view = await overview.getOverview();
    expect(view.sections.ready.items.map((i) => i.issueId)).toContain(issue.id);
  });

  it('registration stores the immutable profile and derives its capability label', async () => {
    const project = await seedProject();
    const { agent } = await seedAgent({
      projectIds: [project.id],
      modelProfile: PROFILE_A,
      capabilities: ['git'],
    });
    expect(agent.modelProfile).toEqual(PROFILE_A);
    expect(agent.capabilityLabels).toContain('model-profile:profile-A');
    expect(agent.capabilityLabels).toContain('git');

    // A profile without an exact model is not a registrable identity.
    const token = await seedToken();
    await expectApiError(
      createAgentsService(testDb).registerAgent({
        tokenId: token.id,
        displayName: 'Alias runner',
        kind: 'runner',
        modelProfile: { profileId: 'profile-C', provider: 'openai', model: '' },
      } as never),
      400,
    );
  });
});
