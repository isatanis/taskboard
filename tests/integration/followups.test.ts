import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { setupTestDb, testDb, truncateAll, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import {
  activities,
  agentRuns,
  apiTokens,
  comments,
  followupCaptures,
  issueLinks,
  issueRepositories,
  issues as issuesTable,
  projects,
  repositories,
  users,
  workOrders,
} from '../../src/server/db/schema.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import type { AutomationsService } from '../../src/server/services/automations.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createRunsService } from '../../src/server/services/runs.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { createWorkQueueService } from '../../src/server/services/workQueue.js';
import { ApiError } from '../../src/server/lib/errors.js';
import type { WorkOrderSnapshot } from '../../src/shared/contracts.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';

const url = process.env.TEST_DATABASE_URL;
const BASE_MS = Date.parse('2026-01-01T00:00:00.000Z');
let nowMs = BASE_MS;
const now = () => new Date(nowMs);
function resetClock() {
  nowMs = BASE_MS;
}

async function seedUser() {
  const [user] = await testDb
    .insert(users)
    .values({ email: `owner-${randomUUID()}@example.com`, passwordHash: 'hash' })
    .returning();
  return user;
}

async function seedProject(keyPrefix = 'IS') {
  const [project] = await testDb
    .insert(projects)
    .values({
      name: `Project ${keyPrefix}`,
      slug: `${keyPrefix.toLowerCase()}-${randomUUID().slice(0, 8)}`,
      keyPrefix,
      executionMode: 'managed',
    })
    .returning();
  return project;
}

async function seedRepo(slug: string) {
  const [repo] = await testDb.insert(repositories).values({ name: 'Repo', slug }).returning();
  return repo;
}

async function issueRow(issueId: number) {
  const [row] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, issueId));
  return row;
}

async function orderRow(orderId: number) {
  const [row] = await testDb.select().from(workOrders).where(eq(workOrders.id, orderId));
  return row;
}

function implementSnapshot(repoIds: number[]): WorkOrderSnapshot {
  return {
    objective: 'Ship the thing',
    description: 'Because it matters',
    criteria: [{ id: 'c1', text: 'It works' }],
    allowedRepositoryIds: repoIds,
    requiredCapabilities: [],
    requiredArtifactRoles: [{ role: 'commit-evidence', kind: 'commit', repositoryId: repoIds[0] }],
    requiresHumanReview: true,
    maxAttempts: 3,
    initialBaseCommits: [],
  };
}

async function seedAgent(projectId: number, repoIds: number[], capacity = 2) {
  const raw = `tb_followup-${randomUUID()}`;
  const [token] = await testDb
    .insert(apiTokens)
    .values({ name: `followup-${randomUUID()}`, tokenHash: hashToken(raw) })
    .returning();
  const agent = await createAgentsService(testDb).registerAgent({
    tokenId: token.id,
    displayName: 'Runner',
    kind: 'runner',
    capacity,
    allowedProjectIds: [projectId],
    allowedRepositoryIds: repoIds,
  });
  return { raw, token, agent, owner: { tokenId: token.id, tokenName: token.name } };
}

/** Managed project + approved+acquired live run over two repositories. */
async function liveRun(clock: () => Date = now) {
  const project = await seedProject();
  const repo1 = await seedRepo('repo-one');
  const repo2 = await seedRepo('repo-two');
  const repo3 = await seedRepo('repo-three');
  const issuesSvc = createIssuesService(testDb, { now: clock });
  const issue = await insertUnqueuedIssue(testDb, {
    projectId: project.id,
    title: 'Source task',
    descriptionMd: 'Body',
    repositoryIds: [repo1.id, repo2.id],
  });
  const user = await seedUser();
  const order = await createWorkOrdersService(testDb, { now: clock }).approve(
    issue.id,
    (await issueRow(issue.id)).scopeVersion,
    implementSnapshot([repo1.id, repo2.id]),
    `user:${user.id}`,
    randomUUID(),
  );
  const { raw, token, agent, owner } = await seedAgent(project.id, [repo1.id, repo2.id]);
  const acq = await createWorkQueueService(testDb, { now: clock }).acquire(owner, {
    agentId: agent.id,
    issueKey: issue.key,
    requestId: randomUUID(),
  });
  expect(acq.work).not.toBeNull();
  return { project, repo1, repo2, repo3, issue, order, user, raw, token, agent, owner, work: acq.work! };
}

async function relatedLinksBetween(aId: number, bId: number) {
  const rows = await testDb.select().from(issueLinks);
  return rows.filter(
    (l) =>
      (l.sourceId === aId && l.targetId === bId) || (l.sourceId === bId && l.targetId === aId),
  );
}

describe.skipIf(!url)('follow-ups (5C)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    resetClock();
    await truncateAll(testDb);
  });

  it('live attempt creates a linked unassigned backlog follow-up exactly once on replay, with no scope/queue change and one post-commit hook', async () => {
    const { project, repo1, repo2, issue: source, order, agent, owner, work } = await liveRun();
    const hookEvents: Array<Record<string, unknown>> = [];
    const fakeAutomations = {
      runForEvent: async (event: Record<string, unknown>) => {
        hookEvents.push(event);
      },
    } as unknown as AutomationsService;
    const runsSvc = createRunsService(testDb, { now, automations: fakeAutomations });

    const orderBefore = await orderRow(order.id);
    const sourceBefore = await issueRow(source.id);
    const requestId = randomUUID();

    const created = await runsSvc.createFollowup(owner, { runId: work.runId, requestId }, {
      title: 'Fix unrelated defect',
      descriptionMd: 'Found while shipping the source task',
    });
    expect(created.key).not.toBe(source.key);
    expect(created.status).toBe('backlog');
    expect(created.projectId).toBe(project.id);
    expect(created.sourceKey).toBe(source.key);
    expect(created.outcome).toBe('created');
    // Default repositories come from the approved scope.
    expect([...created.repositoryIds].sort((a, b) => a - b)).toEqual(
      [repo1.id, repo2.id].sort((a, b) => a - b),
    );

    const followup = await issueRow(created.issueId);
    expect(followup.assigneeKind).toBe('agent');
    expect(followup.parentId).toBeNull();
    expect(followup.title).toBe('Fix unrelated defect');
    expect(followup.descriptionMd).toBe('Found while shipping the source task');

    const links = await relatedLinksBetween(source.id, created.issueId);
    expect(links).toHaveLength(1);
    expect(links[0]!.kind).toBe('related_to');
    expect(created.linkId).toBe(links[0]!.id);

    // No change to the source approval: snapshot + scope version
    // untouched and the source order still running. The follow-up is
    // auto-queued as its own backlog work.
    const orderAfter = await orderRow(order.id);
    expect(orderAfter.snapshot).toEqual(orderBefore.snapshot);
    expect(orderAfter.state).toBe('running');
    expect((await issueRow(source.id)).scopeVersion).toBe(sourceBefore.scopeVersion);
    // The source context advanced exactly once for the new related fact.
    expect((await issueRow(source.id)).contextVersion).toBe(sourceBefore.contextVersion + 1);
    const followupOrders = await testDb
      .select()
      .from(workOrders)
      .where(eq(workOrders.issueId, created.issueId));
    expect(followupOrders).toHaveLength(1);
    expect(followupOrders[0]!.state).toBe('queued');
    expect(followupOrders[0]!.state).toBe('queued');

    // Actor metadata rides on the created activity, and the standard
    // issue_created hook fired exactly once.
    const createdActs = await testDb
      .select()
      .from(activities)
      .where(and(eq(activities.issueId, created.issueId), eq(activities.kind, 'created')));
    expect(createdActs).toHaveLength(1);
    expect(createdActs[0]!.actorKind).toBe('agent');
    expect(createdActs[0]!.payload).toMatchObject({
      agentTokenId: owner.tokenId,
      agentTokenName: owner.tokenName,
    });
    expect(hookEvents).toEqual([{ type: 'issue_created', issueId: created.issueId }]);

    // Replay: same request id + body returns the one new key, linked
    // once, with no new issue, version bump, or hook.
    const replayed = await runsSvc.createFollowup(owner, { runId: work.runId, requestId }, {
      title: 'Fix unrelated defect',
      descriptionMd: 'Found while shipping the source task',
    });
    expect(replayed.issueId).toBe(created.issueId);
    expect(replayed.key).toBe(created.key);
    expect(replayed.outcome).toBe('created');
    expect(await relatedLinksBetween(source.id, created.issueId)).toHaveLength(1);
    expect(
      await testDb
        .select()
        .from(issuesTable)
        .where(eq(issuesTable.title, 'Fix unrelated defect')),
    ).toHaveLength(1);
    expect((await issueRow(source.id)).contextVersion).toBe(sourceBefore.contextVersion + 1);
    expect(hookEvents).toHaveLength(1);
  });

  it('honours an explicit in-scope repository subset and rejects ids outside the approved scope', async () => {
    const { repo2, repo3, owner, work } = await liveRun();
    const runsSvc = createRunsService(testDb, { now });

    const err = await runsSvc
      .createFollowup(owner, { runId: work.runId, requestId: randomUUID() }, {
        title: 'Out of scope suggestion',
        descriptionMd: 'Needs a repository outside the approval',
        repositoryIds: [repo3.id],
      })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe('INVALID_RESULT');
    expect((err as ApiError).message).toContain(String(repo3.id));
    expect(
      await testDb
        .select()
        .from(issuesTable)
        .where(eq(issuesTable.title, 'Out of scope suggestion')),
    ).toEqual([]);

    const subset = await runsSvc.createFollowup(owner, { runId: work.runId, requestId: randomUUID() }, {
      title: 'Subset suggestion',
      descriptionMd: 'Only in the UI repository',
      repositoryIds: [repo2.id],
    });
    expect(subset.repositoryIds).toEqual([repo2.id]);
    const linkedRepos = await testDb
      .select()
      .from(issueRepositories)
      .where(eq(issueRepositories.issueId, subset.issueId));
    expect(linkedRepos.map((r) => r.repositoryId)).toEqual([repo2.id]);
  });

  it('rejects a non-owner and a stale (released) attempt with no issue created', async () => {
    const { project, repo1, repo2, owner, work } = await liveRun();
    const runsSvc = createRunsService(testDb, { now });
    const other = await seedAgent(project.id, [repo1.id, repo2.id], 1);

    const notOwner = await runsSvc
      .createFollowup(other.owner, { runId: work.runId, requestId: randomUUID() }, {
        title: 'Not mine',
        descriptionMd: 'Wrong token',
      })
      .catch((e) => e);
    expect(notOwner).toBeInstanceOf(ApiError);
    expect((notOwner as ApiError).status).toBe(403);
    expect((notOwner as ApiError).code).toBe('NOT_OWNER');

    await runsSvc.release(owner, { runId: work.runId, requestId: randomUUID() }, 'voluntary', false);
    const stale = await runsSvc
      .createFollowup(owner, { runId: work.runId, requestId: randomUUID() }, {
        title: 'Too late',
        descriptionMd: 'The attempt already ended',
      })
      .catch((e) => e);
    expect(stale).toBeInstanceOf(ApiError);
    expect((stale as ApiError).status).toBe(409);
    expect((stale as ApiError).code).toBe('STALE_RUN');
    expect(
      await testDb.select().from(issuesTable).where(eq(issuesTable.title, 'Too late')),
    ).toEqual([]);
  });

  it('merges a matching follow-up into an open issue with one comment and no new issue', async () => {
    const { project, issue: source, owner, work } = await liveRun();
    const existing = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Save button does nothing',
      descriptionMd: 'Click save on the issue page. Expected saved. Actual nothing happens.',
    });
    const hookEvents: Array<Record<string, unknown>> = [];
    const fakeAutomations = {
      runForEvent: async (event: Record<string, unknown>) => {
        hookEvents.push(event);
      },
    } as unknown as AutomationsService;
    const runsSvc = createRunsService(testDb, { now, automations: fakeAutomations });
    const requestId = randomUUID();
    const body = {
      title: 'Save button does nothing',
      descriptionMd: 'Click save on the issue page. Expected saved. Actual nothing happens.',
    };

    const merged = await runsSvc.createFollowup(owner, { runId: work.runId, requestId }, body);
    expect(merged.outcome).toBe('merged');
    expect(merged.issueId).toBe(existing.id);
    expect(merged.key).toBe(existing.key);
    expect(
      await testDb.select().from(issuesTable).where(eq(issuesTable.title, 'Save button does nothing')),
    ).toHaveLength(1);
    const mergeComments = await testDb
      .select()
      .from(comments)
      .where(and(eq(comments.issueId, existing.id), eq(comments.authorKind, 'agent')));
    expect(mergeComments).toHaveLength(1);
    expect(mergeComments[0]!.bodyMd).toContain(source.key);
    expect(mergeComments[0]!.bodyMd).toContain('Save button does nothing');
    expect(mergeComments[0]!.bodyMd).toContain('Actual nothing happens');
    expect(await relatedLinksBetween(source.id, existing.id)).toHaveLength(1);
    expect(hookEvents).toEqual([
      { type: 'agent_comment', issueId: existing.id, commentId: mergeComments[0]!.id },
    ]);
    expect((await issueRow(existing.id)).status).toBe(existing.status);

    const replayed = await runsSvc.createFollowup(owner, { runId: work.runId, requestId }, body);
    expect(replayed).toEqual(merged);
    expect(
      await testDb
        .select()
        .from(comments)
        .where(and(eq(comments.issueId, existing.id), eq(comments.authorKind, 'agent'))),
    ).toHaveLength(1);
    expect(await relatedLinksBetween(source.id, existing.id)).toHaveLength(1);
    expect(hookEvents).toHaveLength(1);
    expect(await testDb.select().from(followupCaptures)).toHaveLength(1);
  });

  it('creates a new issue when the same title has a clearly different description', async () => {
    const { project, issue: source, owner, work } = await liveRun();
    await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Save button does nothing',
      descriptionMd: 'Click save on the issue page. Expected saved. Actual nothing happens.',
    });
    const created = await createRunsService(testDb, { now }).createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      {
        title: 'Save button does nothing',
        descriptionMd: 'Open the reports page and export CSV. Expected a download. Actual an empty file.',
      },
    );
    expect(created.outcome).toBe('created');
    expect(created.key).not.toBe(source.key);
    expect(
      await testDb.select().from(issuesTable).where(eq(issuesTable.title, 'Save button does nothing')),
    ).toHaveLength(2);
  });

  it('matches a recently closed issue and ignores one closed more than 30 days ago', async () => {
    const { project, owner, work } = await liveRun();
    const recent = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Login form rejects valid passwords',
      descriptionMd: 'Sign in with a known account. Expected the issue list. Actual an error.',
    });
    const old = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Board card drag fails',
      descriptionMd: 'Drag a card to Done. Expected the card to move. Actual it snaps back.',
    });
    await testDb.update(issuesTable).set({ status: 'done' }).where(eq(issuesTable.id, recent.id));
    await testDb.update(issuesTable).set({ status: 'cancelled' }).where(eq(issuesTable.id, old.id));
    await testDb.insert(activities).values([
      {
        issueId: recent.id,
        kind: 'status_changed',
        payload: { from: 'todo', to: 'done' },
        createdAt: new Date(BASE_MS - 10 * 24 * 60 * 60 * 1000),
      },
      {
        issueId: old.id,
        kind: 'status_changed',
        payload: { from: 'todo', to: 'cancelled' },
        createdAt: new Date(BASE_MS - 31 * 24 * 60 * 60 * 1000),
      },
    ]);
    const runsSvc = createRunsService(testDb, { now });
    const merged = await runsSvc.createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      {
        title: 'Login form rejects valid passwords',
        descriptionMd: 'Sign in with a known account. Expected the issue list. Actual an error.',
      },
    );
    expect(merged).toMatchObject({ outcome: 'merged', issueId: recent.id });
    expect((await issueRow(recent.id)).status).toBe('done');

    const created = await runsSvc.createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      {
        title: 'Board card drag fails',
        descriptionMd: 'Drag a card to Done. Expected the card to move. Actual it snaps back.',
      },
    );
    expect(created.outcome).toBe('created');
    expect(created.issueId).not.toBe(old.id);
  });

  it('does not match the source issue, a parent issue, or a review step', async () => {
    const { project, issue: source, owner, work } = await liveRun();
    const parent = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Parent container defect',
      descriptionMd: 'Parent description of the container.',
    });
    await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Child of container',
      parentId: parent.id,
    });
    await testDb.insert(issuesTable).values({
      projectId: project.id,
      key: `${source.key}-R1`,
      kind: 'review_step',
      sourceIssueId: source.id,
      title: 'Step lookalike defect',
      descriptionMd: 'Found on the review step.',
    });
    const runsSvc = createRunsService(testDb, { now });

    const againstSource = await runsSvc.createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      { title: source.title, descriptionMd: source.descriptionMd },
    );
    expect(againstSource.outcome).toBe('created');
    expect(againstSource.issueId).not.toBe(source.id);

    const againstParent = await runsSvc.createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      { title: parent.title, descriptionMd: parent.descriptionMd },
    );
    expect(againstParent.outcome).toBe('created');
    expect(againstParent.issueId).not.toBe(parent.id);

    const againstStep = await runsSvc.createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      { title: 'Step lookalike defect', descriptionMd: 'Found on the review step.' },
    );
    expect(againstStep.outcome).toBe('created');
  });

  it('two equivalent creates from one run produce one issue', async () => {
    const { owner, work } = await liveRun();
    const runsSvc = createRunsService(testDb, { now });
    const body = {
      title: 'Sidebar collapse loses the filter',
      descriptionMd: 'Collapse the sidebar. Expected the filter to stay. Actual the filter resets.',
    };
    const first = await runsSvc.createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      body,
    );
    const second = await runsSvc.createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      body,
    );
    expect(first.outcome).toBe('created');
    expect(second).toMatchObject({ outcome: 'merged', issueId: first.issueId });
    expect(
      await testDb.select().from(issuesTable).where(eq(issuesTable.title, body.title)),
    ).toHaveLength(1);
    expect(await testDb.select().from(followupCaptures)).toHaveLength(1);
  });

  it('two equivalent follow-ups from one run produce one issue and one comment', async () => {
    const { project, owner, work } = await liveRun();
    const existing = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Filter chips stay selected',
      descriptionMd: 'Clear the status filter. Expected all issues. Actual the chip stays selected.',
    });
    const runsSvc = createRunsService(testDb, { now });
    const body = {
      title: 'Filter chips stay selected',
      descriptionMd: 'Clear the status filter. Expected all issues. Actual the chip stays selected.',
    };
    const first = await runsSvc.createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      body,
    );
    const second = await runsSvc.createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      body,
    );
    expect(first).toMatchObject({ outcome: 'merged', issueId: existing.id });
    expect(second).toMatchObject({ outcome: 'merged', issueId: existing.id });
    expect(
      await testDb
        .select()
        .from(comments)
        .where(and(eq(comments.issueId, existing.id), eq(comments.authorKind, 'agent'))),
    ).toHaveLength(1);
    expect(
      await testDb.select().from(issuesTable).where(eq(issuesTable.title, body.title)),
    ).toHaveLength(1);
  });

  it('keeps a later same-title report that is a different defect after merging into an empty issue', async () => {
    const { project, issue: source, owner, work } = await liveRun();
    const existing = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Export fails',
      descriptionMd: '',
    });
    const runsSvc = createRunsService(testDb, { now });
    const first = await runsSvc.createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      {
        title: 'Export fails',
        descriptionMd: 'CSV download from reports page is an empty file.',
      },
    );
    const second = await runsSvc.createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      {
        title: 'Export fails',
        descriptionMd: 'PDF invoice button throws 500 for archived customers.',
      },
    );
    expect(first).toMatchObject({ outcome: 'merged', issueId: existing.id });
    expect(second).toMatchObject({ outcome: 'merged', issueId: existing.id });
    const mergeComments = await testDb
      .select()
      .from(comments)
      .where(and(eq(comments.issueId, existing.id), eq(comments.authorKind, 'agent')));
    expect(mergeComments).toHaveLength(2);
    expect(mergeComments.some((row) => row.bodyMd.includes('CSV download from reports page'))).toBe(
      true,
    );
    expect(mergeComments.some((row) => row.bodyMd.includes('PDF invoice button throws 500'))).toBe(
      true,
    );
    expect(mergeComments.every((row) => row.bodyMd.includes(source.key))).toBe(true);
    expect(await testDb.select().from(followupCaptures)).toHaveLength(2);
    expect(
      await testDb.select().from(issuesTable).where(eq(issuesTable.title, 'Export fails')),
    ).toHaveLength(1);
  });

  it('keeps a later same-run report that differs only inside a fenced block', async () => {
    const { owner, work } = await liveRun();
    const runsSvc = createRunsService(testDb, { now });
    const firstBody = {
      title: 'Export crashes',
      descriptionMd: [
        'Run the command and read the error:',
        '```',
        'export --csv',
        'TypeError: rows undefined',
        '```',
      ].join('\n'),
    };
    const secondBody = {
      title: 'Export crashes',
      descriptionMd: [
        'Run the command and read the error:',
        '```',
        'export --pdf',
        'ECONNREFUSED renderer 9000',
        '```',
      ].join('\n'),
    };
    const first = await runsSvc.createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      firstBody,
    );
    const second = await runsSvc.createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      secondBody,
    );
    expect(first.outcome).toBe('created');
    expect(second.issueId).not.toBe(first.issueId);
    expect(second.outcome).toBe('created');
    expect(
      await testDb.select().from(issuesTable).where(eq(issuesTable.title, 'Export crashes')),
    ).toHaveLength(2);
    expect(await testDb.select().from(followupCaptures)).toHaveLength(2);
  });

  it('keeps a later same-run report that shares prose but names a different failure', async () => {
    const { owner, work } = await liveRun();
    const runsSvc = createRunsService(testDb, { now });
    const shared =
      'Open the reports page, choose the current filter, click export, wait for the download, then inspect the response.';
    const first = await runsSvc.createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      { title: 'Export crashes', descriptionMd: `${shared} HTTP 500 for CSV.` },
    );
    const second = await runsSvc.createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      { title: 'Export crashes', descriptionMd: `${shared} HTTP 404 for PDF.` },
    );
    expect(first.outcome).toBe('created');
    expect(second).toMatchObject({ outcome: 'merged', issueId: first.issueId });
    const mergeComments = await testDb
      .select()
      .from(comments)
      .where(and(eq(comments.issueId, first.issueId), eq(comments.authorKind, 'agent')));
    expect(mergeComments).toHaveLength(1);
    expect(mergeComments[0]!.bodyMd).toContain('HTTP 404 for PDF');
    expect(await testDb.select().from(followupCaptures)).toHaveLength(2);
    expect(
      await testDb.select().from(issuesTable).where(eq(issuesTable.title, 'Export crashes')),
    ).toHaveLength(1);
  });

  it('keeps a later same-run report that differs only by a one-character exit code', async () => {
    const { owner, work } = await liveRun();
    const runsSvc = createRunsService(testDb, { now });
    const first = await runsSvc.createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      { title: 'Export crashes', descriptionMd: '```\nexit 1\n```' },
    );
    const second = await runsSvc.createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      { title: 'Export crashes', descriptionMd: '```\nexit 2\n```' },
    );
    expect(first.outcome).toBe('created');
    expect(second.issueId).not.toBe(first.issueId);
    expect(
      await testDb.select().from(issuesTable).where(eq(issuesTable.title, 'Export crashes')),
    ).toHaveLength(2);
    expect(await testDb.select().from(followupCaptures)).toHaveLength(2);
  });

  it('two identical fence-only follow-ups from one run produce one issue', async () => {
    const { owner, work } = await liveRun();
    const runsSvc = createRunsService(testDb, { now });
    const body = {
      title: 'Export crashes',
      descriptionMd: ['```', 'TypeError: rows undefined', '    at exportCsv (export.ts:12)', '```'].join(
        '\n',
      ),
    };
    const first = await runsSvc.createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      body,
    );
    const second = await runsSvc.createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      body,
    );
    expect(first.outcome).toBe('created');
    expect(second).toMatchObject({ outcome: 'merged', issueId: first.issueId });
    expect(
      await testDb.select().from(issuesTable).where(eq(issuesTable.title, body.title)),
    ).toHaveLength(1);
    expect(await testDb.select().from(followupCaptures)).toHaveLength(1);
  });

  it('merges an identical fence-only follow-up into an open issue', async () => {
    const { project, owner, work } = await liveRun();
    const descriptionMd = ['```', 'TypeError: rows undefined', '    at exportCsv (export.ts:12)', '```'].join(
      '\n',
    );
    const existing = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Export crashes',
      descriptionMd,
    });
    const merged = await createRunsService(testDb, { now }).createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      { title: 'Export crashes', descriptionMd },
    );
    expect(merged).toMatchObject({ outcome: 'merged', issueId: existing.id });
    expect(
      await testDb.select().from(issuesTable).where(eq(issuesTable.title, 'Export crashes')),
    ).toHaveLength(1);
    const mergeComments = await testDb
      .select()
      .from(comments)
      .where(and(eq(comments.issueId, existing.id), eq(comments.authorKind, 'agent')));
    expect(mergeComments).toHaveLength(1);
  });

  it('keeps a detailed later report when the same run first created an empty issue', async () => {
    const { owner, work } = await liveRun();
    const runsSvc = createRunsService(testDb, { now });
    const first = await runsSvc.createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      { title: 'Export fails', descriptionMd: '' },
    );
    const second = await runsSvc.createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      {
        title: 'Export fails',
        descriptionMd: 'PDF invoice button throws 500 for archived customers.',
      },
    );
    expect(first.outcome).toBe('created');
    expect(second).toMatchObject({ outcome: 'merged', issueId: first.issueId });
    expect(
      await testDb.select().from(issuesTable).where(eq(issuesTable.title, 'Export fails')),
    ).toHaveLength(1);
    const mergeComments = await testDb
      .select()
      .from(comments)
      .where(and(eq(comments.issueId, first.issueId), eq(comments.authorKind, 'agent')));
    expect(mergeComments).toHaveLength(1);
    expect(mergeComments[0]!.bodyMd).toContain('PDF invoice button throws 500');
    expect(await testDb.select().from(followupCaptures)).toHaveLength(2);
  });

  it('records an implement follow-up on the source timeline', async () => {
    const { project, issue: source, owner, work } = await liveRun();
    const created = await createRunsService(testDb, { now }).createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      { title: 'Timeline defect', descriptionMd: 'Shown on the source timeline.' },
    );
    const existing = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Merged timeline defect',
      descriptionMd: 'Shown on the source timeline after a merge.',
    });
    const merged = await createRunsService(testDb, { now }).createFollowup(
      owner,
      { runId: work.runId, requestId: randomUUID() },
      {
        title: 'Merged timeline defect',
        descriptionMd: 'Shown on the source timeline after a merge.',
      },
    );
    expect(merged).toMatchObject({ outcome: 'merged', issueId: existing.id });
    const timeline = await testDb
      .select()
      .from(comments)
      .where(and(eq(comments.issueId, source.id), eq(comments.authorKind, 'system')));
    expect(timeline.some((row) => row.bodyMd.includes(`Created follow-up ${created.key}`))).toBe(true);
    expect(timeline.some((row) => row.bodyMd.includes(`Merged follow-up into ${existing.key}`))).toBe(
      true,
    );
  });

  it('records a review follow-up even when the source already has sub-issues', async () => {
    const { project, issue: source, agent, owner, token } = await liveRun();
    const child = await insertUnqueuedIssue(testDb, {
      projectId: project.id,
      title: 'Child of source',
    });
    // The live source order refuses a normal attach; set the parent
    // directly so the follow-up path sees a planning-container source.
    await testDb.update(issuesTable).set({ parentId: source.id }).where(eq(issuesTable.id, child.id));
    const [step] = await testDb
      .insert(issuesTable)
      .values({
        projectId: project.id,
        key: `${source.key}-R1`,
        kind: 'review_step',
        sourceIssueId: source.id,
        title: `Review ${source.key}`,
        descriptionMd: '',
      })
      .returning();
    const [order] = await testDb
      .insert(workOrders)
      .values({
        issueId: step.id,
        state: 'running',
        kind: 'review',
        scopeVersion: (await issueRow(step.id)).scopeVersion,
        snapshot: {
          objective: 'Review',
          description: '',
          criteria: [{ id: 'c1', text: 'Reviewed' }],
          allowedRepositoryIds: [],
          requiredCapabilities: [],
          requiredArtifactRoles: [{ role: 'verdict', kind: 'report' }],
          requiresHumanReview: false,
          maxAttempts: 3,
          initialBaseCommits: [],
        },
      })
      .returning();
    const [run] = await testDb
      .insert(agentRuns)
      .values({
        orderId: order.id,
        issueId: step.id,
        agentId: agent.id,
        ownerTokenId: token.id,
        attempt: 1,
        state: 'running',
        expiresAt: new Date(BASE_MS + 15 * 60_000),
        agentDisplayName: 'Runner',
      })
      .returning();

    const created = await createRunsService(testDb, { now }).createFollowup(
      owner,
      { runId: run.id, requestId: randomUUID() },
      { title: 'Review defect on a parent source', descriptionMd: 'Found while reviewing.' },
    );
    expect(created.outcome).toBe('created');
    expect(created.sourceIssueId).toBe(source.id);
    expect(await relatedLinksBetween(source.id, created.issueId)).toHaveLength(1);
  });

  it('create_followup is exposed over MCP and replays to the same key', async () => {
    const app = createApp({ db: testDb });
    const { raw, issue: source, work } = await liveRun(() => new Date());
    let nextId = 1;
    async function rpc(method: string, params: Record<string, unknown>) {
      const id = nextId++;
      const res = await app.request('/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${raw}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      const text = await res.text();
      let parsed: any = null;
      for (const line of text.split('\n')) {
        const trimmed = line.startsWith('data:') ? line.slice(5).trim() : line.trim();
        if (!trimmed || trimmed === '[DONE]') continue;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          // ignore keep-alive lines
        }
      }
      return parsed;
    }

    const listed = await rpc('tools/list', {});
    const names = ((listed?.result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name);
    expect(names).toContain('create_followup');

    const requestId = randomUUID();
    const args = {
      run_id: work.runId,
      request_id: requestId,
      title: 'MCP follow-up',
      description_md: 'Proposed over the wire',
    };
    const firstCall = await rpc('tools/call', { name: 'create_followup', arguments: args });
    const first = firstCall?.result?.structuredContent;
    expect(firstCall?.result?.isError).not.toBe(true);
    expect(first.sourceKey).toBe(source.key);
    expect(first.key).not.toBe(source.key);
    expect(first.status).toBe('backlog');
    expect(first.outcome).toBe('created');

    const replayCall = await rpc('tools/call', { name: 'create_followup', arguments: args });
    const replayed = replayCall?.result?.structuredContent;
    expect(replayed.issueId).toBe(first.issueId);
    expect(replayed.key).toBe(first.key);
    expect(await relatedLinksBetween(source.id, first.issueId)).toHaveLength(1);

    // A different body under the same request id is a mismatch, and a
    // call for an unknown run never creates anything.
    const mismatch = await rpc('tools/call', {
      name: 'create_followup',
      arguments: { ...args, title: 'Different title' },
    });
    expect(mismatch?.result?.isError).toBe(true);
    expect(mismatch?.result?._meta?.errorCode).toBe('REQUEST_MISMATCH');
  });
  it('(gate M-1) follow-up capture refuses a planning-container source endpoint', async () => {
    const project = await seedProject();
    const issuesSvc = createIssuesService(testDb, { now });
    const parent = await issuesSvc.createIssue({ projectId: project.id, title: 'Container source' });
    await issuesSvc.createIssue({ projectId: project.id, title: 'Child', parentId: parent.id });
    const { agent, owner, token } = await seedAgent(project.id, [], 1);

    // Seed a running order+run directly: approval refuses containers,
    // so only a hand-built row can present this shape — exactly the
    // defense-in-depth case the container assert exists for.
    const [order] = await testDb
      .insert(workOrders)
      .values({
        issueId: parent.id,
        state: 'running',
        kind: 'research',
        scopeVersion: (await issueRow(parent.id)).scopeVersion,
        snapshot: {
          objective: 'Investigate',
          description: '',
          criteria: [{ id: 'c1', text: 'Report written' }],
          allowedRepositoryIds: [],
          requiredCapabilities: [],
          requiredArtifactRoles: [{ role: 'report', kind: 'report' }],
          requiresHumanReview: true,
          maxAttempts: 3,
          initialBaseCommits: [],
        },
      })
      .returning();
    const [run] = await testDb
      .insert(agentRuns)
      .values({
        orderId: order.id,
        issueId: parent.id,
        agentId: agent.id,
        ownerTokenId: token.id,
        attempt: 1,
        state: 'running',
        expiresAt: new Date(BASE_MS + 15 * 60_000),
        agentDisplayName: 'Runner',
      })
      .returning();

    const err = await createRunsService(testDb, { now })
      .createFollowup(owner, { runId: run.id, requestId: randomUUID() }, {
        title: 'From a container',
        descriptionMd: 'Should be refused',
      })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(409);
    expect((err as ApiError).message).toContain('planning container');
    expect(
      await testDb.select().from(issuesTable).where(eq(issuesTable.title, 'From a container')),
    ).toEqual([]);
  });

});
