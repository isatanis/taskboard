import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createHmac, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { setupTestDb, testDb, truncateAll, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import {
  activities,
  apiTokens,
  issues as issuesTable,
  projectFactoryProfiles,
  projectRepositories,
  projects,
  repositories,
  workOrders,
} from '../../src/server/db/schema.js';
import { requeueIssueTx } from '../../src/server/services/autoQueue.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createWorkQueueService } from '../../src/server/services/workQueue.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { createDeliveriesService } from '../../src/server/services/deliveries.js';
import { createReconcileDeliveryService } from '../../src/server/services/reconcileDelivery.js';
import { createProjectsService } from '../../src/server/services/projects.js';
import { users } from '../../src/server/db/schema.js';
import { runLegacyBackfill } from '../../src/server/services/legacyBackfill.js';
import { ApiError } from '../../src/server/lib/errors.js';

const url = process.env.TEST_DATABASE_URL;

async function seedManagedProjectWithRepo(keyPrefix = 'AQ') {
  const [project] = await testDb
    .insert(projects)
    .values({
      name: `Project ${keyPrefix}`,
      slug: `${keyPrefix.toLowerCase()}-${randomUUID().slice(0, 8)}`,
      keyPrefix,
      executionMode: 'managed',
    })
    .returning();
  const [repo] = await testDb
    .insert(repositories)
    .values({
      name: 'Repo A',
      slug: `repo-${randomUUID().slice(0, 8)}`,
      githubFullName: 'owner/repo-a',
      githubRepoId: 111_001,
      defaultBranch: 'main',
    })
    .returning();
  await testDb.insert(projectRepositories).values({
    projectId: project!.id,
    repositoryId: repo!.id,
  });
  return { project: project!, repo: repo! };
}

async function liveOrders(issueId: number) {
  const rows = await testDb.select().from(workOrders).where(eq(workOrders.issueId, issueId));
  return rows.filter((row) => !['accepted', 'superseded', 'cancelled'].includes(row.state));
}

describe.skipIf(!url)('auto-queue eligible backlog leaves', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
  });

  it('queues a created leaf and leaves it in backlog', async () => {
    const { project } = await seedManagedProjectWithRepo();
    const issue = await createIssuesService(testDb).createIssue({
      projectId: project.id,
      title: 'Add markdown editor',
      assigneeKind: 'user',
    });
    expect(issue.status).toBe('backlog');
    expect(issue.assigneeKind).toBe('agent');
    const [order] = await testDb.select().from(workOrders).where(eq(workOrders.issueId, issue.id));
    expect(order?.state).toBe('queued');
    expect(order?.snapshot.requiresHumanReview).toBe(false);
    expect(order?.snapshot.requiresIndependentReview).toBe(false);
    expect(order?.kind).toBe('implement');
  });

  it('snapshots the factory independent-review flag and default model policy', async () => {
    const { project } = await seedManagedProjectWithRepo('IR');
    await testDb.insert(projectFactoryProfiles).values({
      projectId: project.id,
      roleSkillIds: { implementer: [], reviewer: [], qa: [] },
      requiresIndependentReview: true,
      defaultModelPolicy: {
        mode: 'exact',
        profileId: 'grok-4.7',
        provider: 'grok',
        model: 'grok-4.7',
      },
    });
    const issue = await createIssuesService(testDb).createIssue({
      projectId: project.id,
      title: 'Needs independent review',
    });
    const [refine] = await liveOrders(issue.id);
    expect(refine?.kind).toBe('refine');
    expect(refine?.snapshot.requiresIndependentReview).toBe(false);

    await testDb.update(issuesTable).set({ refinedAt: new Date() }).where(eq(issuesTable.id, issue.id));
    await testDb.transaction((tx) => requeueIssueTx(tx, issue.id));
    const [order] = await liveOrders(issue.id);
    expect(order?.kind).toBe('implement');
    expect(order?.snapshot.requiresIndependentReview).toBe(true);
    expect(order?.snapshot.modelPolicy).toEqual({
      mode: 'exact',
      profileId: 'grok-4.7',
      provider: 'grok',
      model: 'grok-4.7',
    });
  });

  it('keeps independent review off when the factory profile disables it', async () => {
    const { project } = await seedManagedProjectWithRepo('IF');
    await testDb.insert(projectFactoryProfiles).values({
      projectId: project.id,
      roleSkillIds: { implementer: [], reviewer: [], qa: [] },
      requiresIndependentReview: false,
    });
    const issue = await createIssuesService(testDb).createIssue({
      projectId: project.id,
      title: 'No independent review',
    });
    const [order] = await liveOrders(issue.id);
    expect(order?.snapshot.requiresIndependentReview).toBe(false);
  });

  it('does not queue a parent issue', async () => {
    const { project } = await seedManagedProjectWithRepo('AP');
    const issuesSvc = createIssuesService(testDb);
    const parent = await issuesSvc.createIssue({
      projectId: project.id,
      title: 'Planning container',
    });
    const child = await issuesSvc.createIssue({
      projectId: project.id,
      title: 'Leaf work',
      parentId: parent.id,
    });
    expect(await liveOrders(parent.id)).toHaveLength(0);
    const childOrders = await liveOrders(child.id);
    expect(childOrders).toHaveLength(1);
    expect(childOrders[0]?.state).toBe('queued');
    const [parentRow] = await testDb
      .select()
      .from(issuesTable)
      .where(eq(issuesTable.id, parent.id));
    expect(parentRow?.status).toBe('backlog');
  });

  it('rebuilds the queued snapshot after a title edit', async () => {
    const { project } = await seedManagedProjectWithRepo('ED');
    const issuesSvc = createIssuesService(testDb);
    const issue = await issuesSvc.createIssue({ projectId: project.id, title: 'Old' });
    const updated = await issuesSvc.updateIssue(issue.id, { title: 'New' });
    expect(updated.scopeVersion).toBe(issue.scopeVersion + 1);
    const live = await liveOrders(issue.id);
    expect(live).toHaveLength(1);
    expect(live[0]?.snapshot.objective).toBe('New');
    expect(live[0]?.scopeVersion).toBe(updated.scopeVersion);
  });

  it('refuses a title edit during a live run', async () => {
    const { project, repo } = await seedManagedProjectWithRepo('RN');
    const issuesSvc = createIssuesService(testDb);
    const issue = await issuesSvc.createIssue({ projectId: project.id, title: 'Running' });
    const [token] = await testDb
      .insert(apiTokens)
      .values({ name: `tok-${randomUUID()}`, tokenHash: `hash-${randomUUID()}` })
      .returning();
    const agent = await createAgentsService(testDb).registerAgent({
      tokenId: token!.id,
      displayName: 'Runner',
      kind: 'runner',
      allowedProjectIds: [project.id],
      allowedRepositoryIds: [repo.id],
      capabilityLabels: [],
    });
    await createWorkQueueService(testDb).acquire(
      { tokenId: token!.id, tokenName: token!.name },
      { agentId: agent.id, requestId: randomUUID() },
    );
    const err = await issuesSvc.updateIssue(issue.id, { title: 'Nope' }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(409);
  });

  it('auto-accepts a complete auto-queued delivery on an onPrMerged review project', async () => {
    const { project, repo } = await seedManagedProjectWithRepo('AA');
    await testDb.update(projects).set({ onPrMerged: 'review' }).where(eq(projects.id, project.id));
    const issue = await createIssuesService(testDb).createIssue({
      projectId: project.id,
      title: 'Ship editor',
    });
    const [token] = await testDb
      .insert(apiTokens)
      .values({ name: `tok-${randomUUID()}`, tokenHash: `hash-${randomUUID()}` })
      .returning();
    const agent = await createAgentsService(testDb).registerAgent({
      tokenId: token!.id,
      displayName: 'Runner',
      kind: 'interactive',
      allowedProjectIds: [project.id],
      allowedRepositoryIds: [repo.id],
      capabilityLabels: [],
    });
    const claimed = await createWorkQueueService(testDb).acquire(
      { tokenId: token!.id, tokenName: token!.name },
      { agentId: agent.id, requestId: randomUUID() },
    );
    const [order] = await liveOrders(issue.id);
    const headSha = 'a'.repeat(40);
    await createDeliveriesService(testDb).submit(
      { tokenId: token!.id, tokenName: token!.name },
      { runId: claimed.work!.runId, requestId: randomUUID() },
      {
        summary: 'Shipped',
        checks: [{ criterionId: 'c1', result: 'pass', evidence: 'ok' }],
        artifacts: [
          {
            role: 'pr',
            kind: 'pr',
            value: `https://github.com/${repo.githubFullName}/pull/11`,
            repositoryId: repo.id,
            headSha,
          },
        ],
      },
    );
    const secret = 'test-webhook-secret';
    const app = createApp({ db: testDb, githubWebhookSecret: secret });
    const payload = {
      action: 'closed',
      repository: { id: repo.githubRepoId, full_name: repo.githubFullName },
      pull_request: {
        number: 11,
        title: `Fixes ${issue.key}`,
        body: `Fixes ${issue.key}`,
        html_url: `https://github.com/${repo.githubFullName}/pull/11`,
        state: 'closed',
        merged: true,
        merge_commit_sha: 'e'.repeat(40),
        head: { ref: `${issue.key}-ship`, sha: headSha },
        user: { login: 'dev' },
      },
    };
    const raw = JSON.stringify(payload);
    const merged = await app.request('/webhooks/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-hub-signature-256':
          'sha256=' + createHmac('sha256', secret).update(Buffer.from(raw, 'utf8')).digest('hex'),
      },
      body: raw,
    });
    expect(merged.status).toBe(200);
    await createReconcileDeliveryService(testDb).reconcileDelivery(order!.id);
    const [orderAfter] = await testDb.select().from(workOrders).where(eq(workOrders.id, order!.id));
    const [issueAfter] = await testDb
      .select()
      .from(issuesTable)
      .where(eq(issuesTable.id, issue.id));
    expect(orderAfter?.state).toBe('accepted');
    expect(issueAfter?.status).toBe('done');
  });

  it('leaves a failing-check delivery in review', async () => {
    const { project, repo } = await seedManagedProjectWithRepo('AF');
    const issue = await createIssuesService(testDb).createIssue({
      projectId: project.id,
      title: 'Broken checks',
    });
    const [token] = await testDb
      .insert(apiTokens)
      .values({ name: `tok-${randomUUID()}`, tokenHash: `hash-${randomUUID()}` })
      .returning();
    const agent = await createAgentsService(testDb).registerAgent({
      tokenId: token!.id,
      displayName: 'Runner',
      kind: 'interactive',
      allowedProjectIds: [project.id],
      allowedRepositoryIds: [repo.id],
      capabilityLabels: [],
    });
    const claimed = await createWorkQueueService(testDb).acquire(
      { tokenId: token!.id, tokenName: token!.name },
      { agentId: agent.id, requestId: randomUUID() },
    );
    const [order] = await liveOrders(issue.id);
    await createDeliveriesService(testDb).submit(
      { tokenId: token!.id, tokenName: token!.name },
      { runId: claimed.work!.runId, requestId: randomUUID() },
      {
        summary: 'Not done',
        checks: [{ criterionId: 'c1', result: 'fail', evidence: 'no' }],
        artifacts: [
          {
            role: 'pr',
            kind: 'pr',
            value: `https://github.com/${repo.githubFullName}/pull/12`,
            repositoryId: repo.id,
            headSha: 'b'.repeat(40),
          },
        ],
      },
    );
    await createReconcileDeliveryService(testDb).reconcileDelivery(order!.id);
    const [orderAfter] = await testDb.select().from(workOrders).where(eq(workOrders.id, order!.id));
    const [issueAfter] = await testDb
      .select()
      .from(issuesTable)
      .where(eq(issuesTable.id, issue.id));
    expect(orderAfter?.state).toBe('submitted');
    expect(issueAfter?.status).toBe('review');
  });

  it('does not queue while paused and queues on resume', async () => {
    const { project } = await seedManagedProjectWithRepo('PZ');
    const [user] = await testDb
      .insert(users)
      .values({ email: `owner-${randomUUID()}@example.com`, passwordHash: 'hash' })
      .returning();
    const projectsSvc = createProjectsService(testDb);
    await projectsSvc.setExecutionMode(
      project.id,
      { mode: 'paused', confirm: true, requestId: randomUUID() },
      `user:${user!.id}`,
    );
    const issue = await createIssuesService(testDb).createIssue({
      projectId: project.id,
      title: 'Paused capture',
    });
    expect(await liveOrders(issue.id)).toHaveLength(0);
    await projectsSvc.setExecutionMode(
      project.id,
      { mode: 'managed', confirm: true, requestId: randomUUID() },
      `user:${user!.id}`,
    );
    const live = await liveOrders(issue.id);
    expect(live).toHaveLength(1);
    expect(live[0]?.state).toBe('queued');
  });

  it('does not requeue a superseded backlog issue when a paused project resumes', async () => {
    const { project } = await seedManagedProjectWithRepo('SR');
    const issue = await createIssuesService(testDb).createIssue({
      projectId: project.id,
      title: 'Stopped before pause',
    });
    const [user] = await testDb
      .insert(users)
      .values({ email: `owner-${randomUUID()}@example.com`, passwordHash: 'hash' })
      .returning();
    const [order] = await liveOrders(issue.id);
    await createWorkOrdersService(testDb).supersede(order!.id, `user:${user!.id}`, randomUUID());
    const projectsSvc = createProjectsService(testDb);
    await projectsSvc.setExecutionMode(
      project.id,
      { mode: 'paused', confirm: true, requestId: randomUUID() },
      `user:${user!.id}`,
    );
    await projectsSvc.setExecutionMode(
      project.id,
      { mode: 'managed', confirm: true, requestId: randomUUID() },
      `user:${user!.id}`,
    );
    expect(await liveOrders(issue.id)).toHaveLength(0);
    const [after] = await testDb
      .select()
      .from(issuesTable)
      .where(eq(issuesTable.id, issue.id));
    expect(after?.status).toBe('backlog');
    expect(after?.assigneeKind).toBe('unassigned');
  });

  it('backfills leftover in-progress claims into queued backlog work', async () => {
    const { project } = await seedManagedProjectWithRepo('BF');
    const [issue] = await testDb
      .insert(issuesTable)
      .values({
        projectId: project.id,
        key: 'BF-1',
        title: 'Leftover claim',
        status: 'in_progress',
        assigneeKind: 'agent',
        claimedAt: new Date(),
        heartbeatAt: new Date(),
      })
      .returning();
    await runLegacyBackfill(testDb);
    const [after] = await testDb
      .select()
      .from(issuesTable)
      .where(eq(issuesTable.id, issue!.id));
    expect(after?.status).toBe('backlog');
    expect(after?.claimedAt).toBeNull();
    expect(after?.assigneeKind).toBe('agent');
    const live = await liveOrders(issue!.id);
    expect(live).toHaveLength(1);
    expect(live[0]?.state).toBe('queued');
  });

  it('does not requeue a superseded backlog issue on boot backfill', async () => {
    const { project } = await seedManagedProjectWithRepo('SB');
    const issue = await createIssuesService(testDb).createIssue({
      projectId: project.id,
      title: 'Owner stopped this',
    });
    const [user] = await testDb
      .insert(users)
      .values({ email: `owner-${randomUUID()}@example.com`, passwordHash: 'hash' })
      .returning();
    const [order] = await liveOrders(issue.id);
    await createWorkOrdersService(testDb).supersede(order!.id, `user:${user!.id}`, randomUUID());
    await runLegacyBackfill(testDb);
    const [after] = await testDb
      .select()
      .from(issuesTable)
      .where(eq(issuesTable.id, issue.id));
    expect(after?.status).toBe('backlog');
    expect(after?.assigneeKind).toBe('unassigned');
    expect(await liveOrders(issue.id)).toHaveLength(0);
  });

  it('does not reset a previously ordered issue that the owner moved to in_progress', async () => {
    const { project } = await seedManagedProjectWithRepo('SO');
    const issuesSvc = createIssuesService(testDb);
    const issue = await issuesSvc.createIssue({
      projectId: project.id,
      title: 'Owner resumed manually',
    });
    const [user] = await testDb
      .insert(users)
      .values({ email: `owner-${randomUUID()}@example.com`, passwordHash: 'hash' })
      .returning();
    const [order] = await liveOrders(issue.id);
    await createWorkOrdersService(testDb).supersede(order!.id, `user:${user!.id}`, randomUUID());
    const moved = await issuesSvc.updateIssue(issue.id, {
      status: 'in_progress',
      assigneeKind: 'user',
    });
    expect(moved.status).toBe('in_progress');
    await runLegacyBackfill(testDb);
    const [after] = await testDb
      .select()
      .from(issuesTable)
      .where(eq(issuesTable.id, issue.id));
    expect(after?.status).toBe('in_progress');
    expect(after?.assigneeKind).toBe('user');
    expect(await liveOrders(issue.id)).toHaveLength(0);
  });

  it('does not reset a leftover in-progress parent that has children', async () => {
    const { project } = await seedManagedProjectWithRepo('PP');
    const [parent] = await testDb
      .insert(issuesTable)
      .values({
        projectId: project.id,
        key: 'PP-1',
        title: 'Planning container',
        status: 'in_progress',
        assigneeKind: 'unassigned',
      })
      .returning();
    await testDb.insert(issuesTable).values({
      projectId: project.id,
      key: 'PP-2',
      title: 'Child leaf',
      status: 'backlog',
      assigneeKind: 'unassigned',
      parentId: parent!.id,
    });
    await runLegacyBackfill(testDb);
    const [after] = await testDb
      .select()
      .from(issuesTable)
      .where(eq(issuesTable.id, parent!.id));
    expect(after?.status).toBe('in_progress');
  });

  it('acquires queued backlog work after the owner assigns it to a user', async () => {
    const { project, repo } = await seedManagedProjectWithRepo('UA');
    const issuesSvc = createIssuesService(testDb);
    const issue = await issuesSvc.createIssue({
      projectId: project.id,
      title: 'Still queued',
    });
    const updated = await issuesSvc.updateIssue(issue.id, { assigneeKind: 'user' });
    expect(updated.assigneeKind).toBe('user');
    expect(updated.status).toBe('backlog');
    expect(await liveOrders(issue.id)).toHaveLength(1);
    const [token] = await testDb
      .insert(apiTokens)
      .values({ name: `tok-${randomUUID()}`, tokenHash: `hash-${randomUUID()}` })
      .returning();
    const agent = await createAgentsService(testDb).registerAgent({
      tokenId: token!.id,
      displayName: 'Runner',
      kind: 'runner',
      allowedProjectIds: [project.id],
      allowedRepositoryIds: [repo.id],
      capabilityLabels: [],
    });
    const claimed = await createWorkQueueService(testDb).acquire(
      { tokenId: token!.id, tokenName: token!.name },
      { agentId: agent.id, requestId: randomUUID() },
    );
    expect(claimed.work?.issueKey).toBe(issue.key);
    const [after] = await testDb
      .select()
      .from(issuesTable)
      .where(eq(issuesTable.id, issue.id));
    expect(after?.status).toBe('in_progress');
    expect(after?.assigneeKind).toBe('agent');
  });

  it('does not reset an unstamped in-progress leaf that never had a claim', async () => {
    const { project } = await seedManagedProjectWithRepo('UM');
    const [issue] = await testDb
      .insert(issuesTable)
      .values({
        projectId: project.id,
        key: 'UM-1',
        title: 'Owner working manually',
        status: 'in_progress',
        assigneeKind: 'user',
      })
      .returning();
    await runLegacyBackfill(testDb);
    const [after] = await testDb
      .select()
      .from(issuesTable)
      .where(eq(issuesTable.id, issue!.id));
    expect(after?.status).toBe('in_progress');
    expect(after?.assigneeKind).toBe('user');
    expect(await liveOrders(issue!.id)).toHaveLength(0);
  });

  it('does not requeue when repository links are saved unchanged', async () => {
    const { project, repo } = await seedManagedProjectWithRepo('NR');
    const issuesSvc = createIssuesService(testDb);
    const issue = await issuesSvc.createIssue({
      projectId: project.id,
      title: 'Same repos',
    });
    const [before] = await liveOrders(issue.id);
    const actsBefore = await testDb
      .select()
      .from(activities)
      .where(eq(activities.issueId, issue.id));
    const saved = await issuesSvc.setIssueRepositories(issue.id, [repo.id]);
    expect(saved.scopeVersion).toBe(issue.scopeVersion);
    const live = await liveOrders(issue.id);
    expect(live).toHaveLength(1);
    expect(live[0]?.id).toBe(before?.id);
    const actsAfter = await testDb
      .select()
      .from(activities)
      .where(eq(activities.issueId, issue.id));
    expect(actsAfter).toHaveLength(actsBefore.length);
  });

  it('revises a child order from the current issue when snapshot is omitted', async () => {
    const { project, repo } = await seedManagedProjectWithRepo('CR');
    await testDb.insert(projectFactoryProfiles).values({
      projectId: project.id,
      roleSkillIds: { implementer: [], reviewer: [], qa: [] },
      defaultModelPolicy: { mode: 'allowed', profileIds: ['p1'] },
    });
    const issuesSvc = createIssuesService(testDb);
    const parent = await issuesSvc.createIssue({
      projectId: project.id,
      title: 'Parent container',
    });
    const child = await issuesSvc.createIssue({
      projectId: project.id,
      title: 'Child work',
      parentId: parent.id,
    });
    const [token] = await testDb
      .insert(apiTokens)
      .values({ name: `tok-${randomUUID()}`, tokenHash: `hash-${randomUUID()}` })
      .returning();
    const agent = await createAgentsService(testDb).registerAgent({
      tokenId: token!.id,
      displayName: 'Runner',
      kind: 'interactive',
      allowedProjectIds: [project.id],
      allowedRepositoryIds: [repo.id],
      capabilityLabels: [],
    });
    const claimed = await createWorkQueueService(testDb).acquire(
      { tokenId: token!.id, tokenName: token!.name },
      { agentId: agent.id, requestId: randomUUID() },
    );
    expect(claimed.work?.issueKey).toBe(child.key);
    const [order] = await liveOrders(child.id);
    const submitted = await createDeliveriesService(testDb).submit(
      { tokenId: token!.id, tokenName: token!.name },
      { runId: claimed.work!.runId, requestId: randomUUID() },
      {
        summary: 'Needs another pass',
        checks: [{ criterionId: 'c1', result: 'fail', evidence: 'no' }],
        artifacts: [
          {
            role: 'pr',
            kind: 'pr',
            value: `https://github.com/${repo.githubFullName}/pull/21`,
            repositoryId: repo.id,
            headSha: 'c'.repeat(40),
          },
        ],
      },
    );
    const [user] = await testDb
      .insert(users)
      .values({ email: `owner-${randomUUID()}@example.com`, passwordHash: 'hash' })
      .returning();
    const [childNow] = await testDb
      .select()
      .from(issuesTable)
      .where(eq(issuesTable.id, child.id));
    const revised = await createWorkOrdersService(testDb).revise(
      order!.id,
      `user:${user!.id}`,
      randomUUID(),
      {
        feedbackMd: 'Rebuild from the current child issue.',
        expectedScopeVersion: childNow!.scopeVersion,
        expectedDeliveryId: submitted.deliveryId,
      },
    );
    expect(revised.state).toBe('queued');
    expect(revised.snapshot.objective).toBe('Child work');
    expect(revised.id).not.toBe(order!.id);
  });
});
