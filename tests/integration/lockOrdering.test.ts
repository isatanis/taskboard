import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { asc, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schemaDb from '../../src/server/db/schema.js';
import { setupTestDb, testDb, truncateAll, closeTestDb } from '../setup/testDb.js';
import { createDb, type Db } from '../../src/server/db/client.js';
import {
  activities,
  agentRuns,
  apiTokens,
  deliveries,
  deliveryArtifacts,
  issuePullRequests,
  issues as issuesTable,
  projects,
  pullRequests,
  repositories,
  reviewRequests,
  users,
  workOrders,
} from '../../src/server/db/schema.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createDeliveriesService } from '../../src/server/services/deliveries.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createPullRequestsService } from '../../src/server/services/pullRequests.js';
import { createReviewsService, type ReviewRecord } from '../../src/server/services/reviews.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { createWorkQueueService } from '../../src/server/services/workQueue.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';
import type {
  Acquisition,
  AgentModelProfile,
  WorkOrderKind,
  WorkOrderSnapshot,
} from '../../src/shared/contracts.js';

const url = process.env.TEST_DATABASE_URL;
const BASE_MS = Date.parse('2026-01-01T00:00:00.000Z');
const now = () => new Date(BASE_MS);
const HEAD_A = 'a'.repeat(40);

const PROFILE_IMPLEMENTER: AgentModelProfile = {
  profileId: 'profile-A',
  provider: 'openai',
  model: 'gpt-5.2-2026-01-01',
  reasoningEffort: 'high',
  allowedKinds: ['implement', 'research', 'review'],
  pricingSupported: true,
};

const EXACT_A: WorkOrderSnapshot['modelPolicy'] = {
  mode: 'exact',
  profileId: 'profile-A',
  provider: 'openai',
  model: 'gpt-5.2-2026-01-01',
  reasoningEffort: 'high',
  pricingSupported: true,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describeErr(reason: unknown): string {
  const e = reason as { message?: string; code?: string; status?: number; cause?: { code?: string } };
  return `${e?.message ?? String(reason)} [code=${e?.code ?? e?.cause?.code ?? 'n/a'} status=${e?.status ?? 'n/a'}]`;
}

/**
 * Await all promises with a hard bound. A timeout here means the calls
 * are wedged on locks or pool connections (the pre-fix failure mode);
 * terminate the stuck backends so the suite can still clean up, then
 * fail loudly instead of hanging.
 */
async function settleAll<T>(
  promises: Promise<T>[],
  ms = 20_000,
  terminateDb: Db = testDb,
): Promise<PromiseSettledResult<T>[]> {
  const all = Promise.allSettled(promises);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const raced = await Promise.race([
    all.then(() => 'done' as const),
    new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), ms);
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (raced === 'timeout') {
    await terminateDb
      .execute(
        sql`select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()`,
      )
      .catch(() => undefined);
    await Promise.race([all, sleep(3_000)]);
    throw new Error(`concurrent calls did not settle within ${ms}ms (deadlock or pool exhaustion)`);
  }
  return all;
}

function expectFulfilled<T>(settled: PromiseSettledResult<unknown>, label: string): T {
  if (settled.status === 'rejected') {
    throw new Error(`${label} rejected unexpectedly: ${describeErr(settled.reason)}`);
  }
  return settled.value as T;
}

/**
 * Poll until at least `count` backends are queued behind a row lock
 * held on `table`. Two waiter shapes exist in pg_locks: explicit
 * SELECT ... FOR UPDATE waiters sleep on the holder's transactionid
 * (join waiter -> holder xid -> a granted relation lock the holder
 * took with its SELECT on the table), while FK KEY SHARE waiters
 * queue directly on the tuple lock (granted=false tuple rows).
 */
async function waitForTupleWaiters(
  table: string,
  count: number,
  label: string,
  pollDb: Db = testDb,
): Promise<void> {
  const deadline = Date.now() + 15_000;
  let observed = 0;
  while (Date.now() < deadline) {
    const result = await pollDb.execute<{ n: number }>(
      sql`select count(*)::int as n from (
          select w.pid
          from pg_locks w
          join pg_locks h
            on h.locktype = 'transactionid' and h.granted and h.transactionid = w.transactionid and h.pid <> w.pid
          where w.locktype = 'transactionid' and not w.granted
            and exists (
              select 1 from pg_locks r
              where r.pid = h.pid and r.relation = to_regclass(${table}) and r.granted
            )
          union
          select pid from pg_locks
          where locktype = 'tuple' and not granted and relation = to_regclass(${table})
        ) waiters`,
    );
    // Raw execute returns the pg QueryResult object, not a bare array.
    const list = Array.isArray(result)
      ? result
      : (result as unknown as { rows: { n: number }[] }).rows;
    observed = list?.[0]?.n ?? 0;
    if (observed >= count) return;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${count} waiter(s) on ${table} (${label}); observed ${observed}`);
}

interface HeldRowLock {
  commit(): Promise<void>;
  rollbackQuietly(): Promise<void>;
}

/** Hold one row lock on a dedicated connection/pool until released by the test. */
async function holdRowLock(query: string, params: unknown[]): Promise<HeldRowLock> {
  const extra = createDb(url!);
  const client = await extra.pool.connect();
  let open = true;
  let released = false;
  await client.query('begin');
  await client.query(query, params);
  const releaseClient = (): void => {
    if (!released) {
      released = true;
      client.release();
    }
  };
  return {
    async commit() {
      if (open) {
        open = false;
        await client.query('commit');
      }
      releaseClient();
      await extra.pool.end().catch(() => undefined);
    },
    async rollbackQuietly() {
      try {
        if (open) {
          open = false;
          await client.query('rollback');
        }
      } catch {
        // Backend may already be gone after a deadlock abort; cleanup is best-effort.
      }
      releaseClient();
      await extra.pool.end().catch(() => undefined);
    },
  };
}

async function seedProject(keyPrefix = 'IS', executionMode: 'managed' | 'legacy' = 'managed') {
  const [project] = await testDb
    .insert(projects)
    .values({ name: `Project ${keyPrefix}`, slug: keyPrefix.toLowerCase(), keyPrefix, executionMode, onPrMerged: 'done' })
    .returning();
  return project!;
}

async function seedPlainIssue(project: typeof projects.$inferSelect, title: string) {
  return createIssuesService(testDb, { now }).createIssue({ projectId: project.id, title });
}

async function seedRepo(slug = 'repo', githubFullName = 'owner/repo') {
  const [repo] = await testDb
    .insert(repositories)
    .values({ name: 'Repo', slug, githubFullName, defaultBranch: 'main' })
    .returning();
  return repo!;
}

async function seedUser() {
  const [user] = await testDb
    .insert(users)
    .values({ email: `owner-${randomUUID()}@example.com`, passwordHash: 'hash' })
    .returning();
  return user!;
}

function implementSnapshot(repoId: number, overrides: Partial<WorkOrderSnapshot> = {}): WorkOrderSnapshot {
  return {
    objective: 'Ship the fix',
    description: '',
    criteria: [{ id: 'c1', text: 'Fix landed' }],
    allowedRepositoryIds: [repoId],
    requiredCapabilities: [],
    requiredArtifactRoles: [{ role: 'pr', kind: 'pr', repositoryId: repoId }],
    requiresHumanReview: true,
    maxAttempts: 3,
    initialBaseCommits: [],
    ...overrides,
  };
}

function researchSnapshot(overrides: Partial<WorkOrderSnapshot> = {}): WorkOrderSnapshot {
  return {
    objective: 'Investigate the options',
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

async function approvedIssue(opts: {
  title: string;
  project: typeof projects.$inferSelect;
  repoId?: number;
  snapshot: WorkOrderSnapshot;
  kind?: WorkOrderKind;
}) {
  const issuesSvc = createIssuesService(testDb, { now });
  const issue = await insertUnqueuedIssue(testDb, {
    projectId: opts.project.id,
    title: opts.title,
    repositoryIds: opts.repoId !== undefined ? [opts.repoId] : undefined,
  });
  const user = await seedUser();
  const [row] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, issue.id));
  const order = await createWorkOrdersService(testDb, { now }).approve(
    issue.id,
    row!.scopeVersion,
    opts.snapshot,
    `user:${user.id}`,
    randomUUID(),
    opts.kind,
  );
  return { issue, order, user };
}

async function seedAgent(opts: {
  projectIds: number[];
  repoIds?: number[];
  capacity?: number;
  modelProfile?: AgentModelProfile;
}) {
  const [token] = await testDb
    .insert(apiTokens)
    .values({ name: `tok-${randomUUID()}`, tokenHash: hashToken(`tb_${randomUUID()}`) })
    .returning();
  const agent = await createAgentsService(testDb).registerAgent({
    tokenId: token!.id,
    displayName: 'Runner',
    kind: 'runner',
    enabled: true,
    capacity: opts.capacity ?? 1,
    allowedProjectIds: opts.projectIds,
    allowedRepositoryIds: opts.repoIds ?? [],
    capabilityLabels: [],
    ...(opts.modelProfile ? { modelProfile: opts.modelProfile } : {}),
  });
  return { token: token!, agent, owner: { tokenId: token!.id, tokenName: token!.name } };
}

describe.skipIf(!url)('lock ordering regressions (Fix B)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
  });

  it('Fix B I1: concurrent submission vs PR merge application serialize without deadlock', { timeout: 60_000 }, async () => {
    const project = await seedProject();
    const repo = await seedRepo();
    const { issue } = await approvedIssue({
      title: 'Submit versus merge',
      project,
      repoId: repo.id,
      snapshot: implementSnapshot(repo.id),
    });
    const { agent, owner } = await seedAgent({ projectIds: [project.id], repoIds: [repo.id] });
    const acq = await createWorkQueueService(testDb, { now }).acquire(owner, {
      agentId: agent.id,
      issueKey: issue.key,
      requestId: randomUUID(),
    });
    expect(acq.work).not.toBeNull();
    const runId = acq.work!.runId;

    // The PR is already observed merged and linked to the issue: the
    // webhook-side application and the submission's artifact binding
    // now contend for the same project row and PR row.
    const [pr] = await testDb
      .insert(pullRequests)
      .values({
        repositoryId: repo.id,
        number: 12,
        title: 'Fix it',
        url: 'https://github.com/owner/repo/pull/12',
        state: 'merged',
        branch: `${issue.key}-fix`,
        authorLogin: 'dev',
      })
      .returning();
    await testDb.insert(issuePullRequests).values({ issueId: issue.id, pullRequestId: pr!.id });

    // Third connection holds the project lock so both services queue
    // on it in a known order: submission first, merge application
    // second. Releasing the holder must serialize them (whoever takes
    // the project lock finishes its PR work), never deadlock.
    const holder = await holdRowLock('select id from projects where id = $1 for update', [project.id]);
    const other = createDb(url!);
    try {
      const submitPromise = createDeliveriesService(other.db as Db, { now }).submit(
        owner,
        { runId, requestId: randomUUID() },
        {
          summary: 'Fix shipped',
          checks: [{ criterionId: 'c1', result: 'pass', evidence: 'done' }],
          artifacts: [
            {
              role: 'pr',
              kind: 'pr',
              value: 'https://github.com/owner/repo/pull/12',
              repositoryId: repo.id,
              headSha: HEAD_A,
            },
          ],
        },
      );
      await waitForTupleWaiters('projects', 1, 'submission queued on the project lock');
      const applyPromise = createPullRequestsService(testDb).applyPullRequestMerged(pr!.id);
      await waitForTupleWaiters('projects', 2, 'merge application queued on the project lock');
      await holder.commit();

      const settled = await settleAll<unknown>([submitPromise, applyPromise]);
      const submission = expectFulfilled<{ deliveryId: number; issueStatus: string }>(
        settled[0],
        'submission',
      );
      expectFulfilled(settled[1], 'PR merge application');
      expect(submission.issueStatus).toBe('review');

      const deliveryRows = await testDb.select().from(deliveries).orderBy(asc(deliveries.id));
      expect(deliveryRows).toHaveLength(1);
      const artifactRows = await testDb.select().from(deliveryArtifacts);
      expect(artifactRows).toHaveLength(1);
      expect(artifactRows[0].pullRequestId).toBe(pr!.id);
      const mergedActivities = await testDb
        .select()
        .from(activities)
        .where(eq(activities.kind, 'pr_merged'));
      expect(mergedActivities.filter((a) => a.issueId === issue.id)).toHaveLength(1);
      const [issueRow] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, issue.id));
      expect(issueRow!.status).toBe('review');
    } finally {
      await holder.rollbackQuietly();
      await other.pool.end().catch(() => undefined);
    }
  });

  it('Fix B I2: concurrent acquisition vs review creation complete without deadlock', { timeout: 60_000 }, async () => {
    const project = await seedProject();
    const repo = await seedRepo('repo-a', 'owner/repo-a');
    const user = await seedUser();
    const { issue } = await approvedIssue({
      title: 'Source work',
      project,
      repoId: repo.id,
      snapshot: implementSnapshot(repo.id, {
        criteria: [
          { id: 'c1', text: 'Fix landed' },
          { id: 'c2', text: 'Report written' },
        ],
        requiredArtifactRoles: [
          { role: 'patch-a', kind: 'pr', repositoryId: repo.id },
          { role: 'report', kind: 'report' },
        ],
        requiresIndependentReview: false,
        modelPolicy: EXACT_A,
      }),
      kind: 'implement',
    });
    const implementer = await seedAgent({
      projectIds: [project.id],
      repoIds: [repo.id],
      capacity: 2,
      modelProfile: PROFILE_IMPLEMENTER,
    });
    const acq = await createWorkQueueService(testDb, { now }).acquire(implementer.owner, {
      agentId: implementer.agent.id,
      issueKey: issue.key,
      requestId: randomUUID(),
    });
    expect(acq.work).not.toBeNull();
    const submitted = await createDeliveriesService(testDb, { now }).submit(
      implementer.owner,
      { runId: acq.work!.runId, requestId: randomUUID() },
      {
        summary: 'Shipped the fix',
        checks: [
          { criterionId: 'c1', result: 'pass', evidence: 'pr opened' },
          { criterionId: 'c2', result: 'pass', evidence: 'report attached' },
        ],
        artifacts: [
          {
            role: 'patch-a',
            kind: 'pr',
            value: 'https://github.com/owner/repo-a/pull/11',
            repositoryId: repo.id,
            headSha: HEAD_A,
          },
          { role: 'report', kind: 'report', value: 'Report body' },
        ],
      },
    );

    // Second acquirable issue for the same agent in the same project.
    const second = await approvedIssue({ title: 'Follow-up work', project, snapshot: researchSnapshot() });

    // A third connection holds the agent row lock. Acquisition queues
    // on it first (its documented agent-before-project exception);
    // review creation then queues behind it with the FOR KEY SHARE
    // its review_requests insert (implementer FK) takes under the
    // project lock. Releasing the holder must let both complete:
    // review creation holds the project lock and must never wait on
    // the acquirer's agent lock.
    const agentHolder = await holdRowLock('select id from agents where id = $1 for update', [implementer.agent.id]);
    const other = createDb(url!);
    try {
      const acquirePromise = createWorkQueueService(other.db as Db, { now }).acquire(implementer.owner, {
        agentId: implementer.agent.id,
        issueKey: second.issue.key,
        requestId: randomUUID(),
      });
      await waitForTupleWaiters('agents', 1, 'acquisition queued on the agent lock');
      const reviewPromise = createReviewsService(other.db as Db, { now }).requestReview(
        submitted.deliveryId,
        `user:${user.id}`,
        randomUUID(),
        {},
      );
      await waitForTupleWaiters('agents', 2, 'review creation queued on the agent FK');
      await agentHolder.commit();

      const settled = await settleAll<unknown>([acquirePromise, reviewPromise]);
      const acquisition = expectFulfilled<Acquisition>(settled[0], 'acquisition');
      const review = expectFulfilled<ReviewRecord>(settled[1], 'review creation');
      expect(acquisition.work?.issueKey).toBe(second.issue.key);
      expect(review.state).toBe('pending');
      expect(review.implementerAgentId).toBe(implementer.agent.id);

      const reviewRows = await testDb.select().from(reviewRequests);
      expect(reviewRows).toHaveLength(1);
      const runs = await testDb.select().from(agentRuns).where(eq(agentRuns.issueId, second.issue.id));
      expect(runs.filter((r) => r.state === 'running')).toHaveLength(1);
    } finally {
      await agentHolder.rollbackQuietly();
      await other.pool.end().catch(() => undefined);
    }
  });

  it('Fix B I3a: acquisition replay completes on a single-connection pool', { timeout: 60_000 }, async () => {
    const project = await seedProject();
    const { issue } = await approvedIssue({ title: 'Replayable work', project, snapshot: researchSnapshot() });
    const { agent, owner } = await seedAgent({ projectIds: [project.id], capacity: 2 });

    // A one-connection pool makes the nested-transaction defect
    // deterministic: the replay's receipt transaction holds the only
    // connection, so a loader that opens its own transaction can
    // never begin. The replay gate must instead run inside the
    // receipt transaction it was handed.
    const single = new Pool({ connectionString: url!, max: 1 });
    single.on('error', () => undefined);
    const singleDb = drizzle(single, { schema: schemaDb }) as unknown as Db;
    try {
      const queue = createWorkQueueService(singleDb, { now });
      const requestId = randomUUID();
      const first = await queue.acquire(owner, { agentId: agent.id, requestId });
      expect(first.work).not.toBeNull();

      const settled = await settleAll([queue.acquire(owner, { agentId: agent.id, requestId })], 10_000);
      const replay = expectFulfilled(settled[0], 'single-connection replay');
      expect(replay).toEqual(first);
    } finally {
      await Promise.race([single.end().catch(() => undefined), sleep(5_000)]);
    }
    const runs = await testDb.select().from(agentRuns).where(eq(agentRuns.issueId, issue.id));
    expect(runs).toHaveLength(1);
    expect(runs[0].state).toBe('running');
  });

  it('Fix B I3b: concurrent same-UUID acquisition replays all complete with one pooled connection each', { timeout: 60_000 }, async () => {
    const project = await seedProject();
    const { issue } = await approvedIssue({ title: 'Replayable work', project, snapshot: researchSnapshot() });
    const { agent, owner } = await seedAgent({ projectIds: [project.id], capacity: 2 });
    const queue = createWorkQueueService(testDb, { now });
    const requestId = randomUUID();
    const first = await queue.acquire(owner, { agentId: agent.id, requestId });
    expect(first.work).not.toBeNull();

    // 12 parallel replays of the recorded acquisition on the default
    // pool (max 10 connections): each replay must run inside its own
    // receipt transaction's single connection and return the identical
    // acquisition — no pool exhaustion, no timeout.
    const replays = Array.from({ length: 12 }, () =>
      queue.acquire(owner, { agentId: agent.id, requestId }),
    );
    const settled = await settleAll(replays, 20_000);
    const values = settled.map((s, i) => expectFulfilled(s, `replay ${i}`));
    for (const value of values) {
      expect(value).toEqual(first);
    }
    const runs = await testDb.select().from(agentRuns).where(eq(agentRuns.issueId, issue.id));
    expect(runs).toHaveLength(1);
    expect(runs[0].state).toBe('running');
    const orderRows = await testDb.select().from(workOrders).where(eq(workOrders.issueId, issue.id));
    expect(orderRows).toHaveLength(1);
  });

  it('Fix B I1-growth (upsert): link committed in a new project while upsert waits is retried and included', { timeout: 60_000 }, async () => {
    const repo = await seedRepo();
    const projectA = await seedProject('GA');
    const projectB = await seedProject('GB');
    const issueA = await seedPlainIssue(projectA, 'First project issue');
    const issueB = await seedPlainIssue(projectB, 'Second project issue');
    const prUrl = 'https://github.com/owner/repo/pull/21';
    const [pr] = await testDb
      .insert(pullRequests)
      .values({
        repositoryId: repo.id,
        number: 21,
        title: 'Old title',
        url: prUrl,
        state: 'open',
        branch: 'old-branch',
        authorLogin: 'dev',
      })
      .returning();
    await testDb.insert(issuePullRequests).values({ issueId: issueA.id, pullRequestId: pr!.id });

    // Holder locks only project A. The upsert peeks linked projects
    // ({A}), then queues on A's lock holding no PR lock. While it
    // waits, a link commits in the NEW project B on a separate
    // connection. Releasing A must retry with the grown set {A, B}:
    // the PR update lands once and each linked issue bumps once.
    const holder = await holdRowLock('select id from projects where id = $1 for update', [projectA.id]);
    let holderB: HeldRowLock | undefined;
    const other = createDb(url!);
    try {
      const opPromise = createPullRequestsService(testDb).upsertGithubPullRequest({
        repositoryId: repo.id,
        number: 21,
        title: 'New title',
        url: prUrl,
        state: 'open',
        branch: 'new-branch',
        authorLogin: 'dev',
      });
      await waitForTupleWaiters('projects', 1, 'upsert queued on first project lock');
      await createPullRequestsService(other.db as Db).linkPullRequest(issueB.key, {
        repositoryId: repo.id,
        number: 21,
        title: 'Old title',
        url: prUrl,
        state: 'open',
        branch: 'old-branch',
        authorLogin: 'dev',
        actorKind: 'github',
      });
      const [bBefore] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, issueB.id));
      expect(bBefore!.contextVersion).toBe(2);
      const [aBefore] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, issueA.id));
      expect(aBefore!.contextVersion).toBe(1);
      // Hold B's project lock before releasing A: completion must
      // pass through a retry that re-peeks {A, B} and queues on B —
      // a first attempt that merely re-read the linked set without
      // retrying would finish without ever waiting on B.
      holderB = await holdRowLock('select id from projects where id = $1 for update', [projectB.id]);
      await holder.commit();
      await waitForTupleWaiters('projects', 1, 'upsert retry queued on new project lock');
      await holderB.commit();

      const settled = await settleAll([opPromise], 20_000);
      expectFulfilled(settled[0], 'upsert after linked-set growth');

      const [prRow] = await testDb.select().from(pullRequests).where(eq(pullRequests.id, pr!.id));
      expect(prRow!.title).toBe('New title');
      expect(prRow!.branch).toBe('new-branch');
      expect(prRow!.state).toBe('open');
      const links = await testDb
        .select()
        .from(issuePullRequests)
        .where(eq(issuePullRequests.pullRequestId, pr!.id));
      expect(new Set(links.map((l) => l.issueId))).toEqual(new Set([issueA.id, issueB.id]));
      const [aAfter] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, issueA.id));
      expect(aAfter!.contextVersion).toBe(2);
      const [bAfter] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, issueB.id));
      expect(bAfter!.contextVersion).toBe(3);
    } finally {
      await holder.rollbackQuietly();
      await holderB?.rollbackQuietly();
      await other.pool.end().catch(() => undefined);
    }
  });

  it('Fix B I1-growth (apply): link committed in a new project while merge application waits is retried and included', { timeout: 60_000 }, async () => {
    const repo = await seedRepo();
    const projectA = await seedProject('GA', 'legacy');
    const projectB = await seedProject('GB', 'legacy');
    const issueA = await seedPlainIssue(projectA, 'First project issue');
    const issueB = await seedPlainIssue(projectB, 'Second project issue');
    const prUrl = 'https://github.com/owner/repo/pull/22';
    const branch = `${issueA.key}-fix`;
    const [pr] = await testDb
      .insert(pullRequests)
      .values({
        repositoryId: repo.id,
        number: 22,
        title: 'Fix',
        url: prUrl,
        state: 'merged',
        branch,
        authorLogin: 'dev',
      })
      .returning();
    await testDb.insert(issuePullRequests).values({ issueId: issueA.id, pullRequestId: pr!.id });

    // Same growth interleaving as the upsert case: the application
    // peeks {A}, queues on A's lock holding no PR lock, and a link
    // commits in new project B meanwhile. The retry must apply the
    // merge to BOTH issues exactly once, with no partial writes
    // from the rolled-back first attempt.
    const holder = await holdRowLock('select id from projects where id = $1 for update', [projectA.id]);
    let holderB: HeldRowLock | undefined;
    const other = createDb(url!);
    try {
      const opPromise = createPullRequestsService(testDb).applyPullRequestMerged(pr!.id);
      await waitForTupleWaiters('projects', 1, 'merge application queued on first project lock');
      await createPullRequestsService(other.db as Db).linkPullRequest(issueB.key, {
        repositoryId: repo.id,
        number: 22,
        title: 'Fix',
        url: prUrl,
        state: 'merged',
        branch,
        authorLogin: 'dev',
        actorKind: 'github',
      });
      // Hold B's project lock before releasing A: completion must
      // pass through a retry that re-peeks {A, B} and queues on B —
      // a first attempt that merely re-read the linked set without
      // retrying would finish without ever waiting on B.
      holderB = await holdRowLock('select id from projects where id = $1 for update', [projectB.id]);
      await holder.commit();
      await waitForTupleWaiters('projects', 1, 'merge application retry queued on new project lock');
      await holderB.commit();

      const settled = await settleAll([opPromise], 20_000);
      expectFulfilled(settled[0], 'merge application after linked-set growth');

      const links = await testDb
        .select()
        .from(issuePullRequests)
        .where(eq(issuePullRequests.pullRequestId, pr!.id));
      expect(new Set(links.map((l) => l.issueId))).toEqual(new Set([issueA.id, issueB.id]));
      const allActivities = await testDb.select().from(activities);
      for (const issueId of [issueA.id, issueB.id]) {
        const [row] = await testDb.select().from(issuesTable).where(eq(issuesTable.id, issueId));
        expect(row!.status).toBe('done');
        expect(
          allActivities.filter((a) => a.issueId === issueId && a.kind === 'pr_merged'),
        ).toHaveLength(1);
        expect(
          allActivities.filter((a) => a.issueId === issueId && a.kind === 'status_changed'),
        ).toHaveLength(1);
      }
      const [prRow] = await testDb.select().from(pullRequests).where(eq(pullRequests.id, pr!.id));
      expect(prRow!.state).toBe('merged');
    } finally {
      await holder.rollbackQuietly();
      await holderB?.rollbackQuietly();
      await other.pool.end().catch(() => undefined);
    }
  });
});
