import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import {
  activities,
  comments,
  issuePullRequests,
  issues,
  projects,
  pullRequests,
  repositories,
} from '../../src/server/db/schema.js';
import { createInsightsService } from '../../src/server/services/insights.js';
import { createPullRequestsService } from '../../src/server/services/pullRequests.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';

const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery staple';
const DAY_MS = 24 * 60 * 60 * 1000;
// Fixed "now" for service-level assertions: every seeded timestamp below
// is an exact day offset from noon UTC on this date, so expected counts
// and durations are exact integers.
const NOW = new Date('2026-06-15T12:00:00.000Z');

type App = ReturnType<typeof createApp>;
let app: App;

function setCookies(res: Response): string[] {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  const combined = res.headers.get('set-cookie');
  return combined ? [combined] : [];
}

function cookieMap(res: Response): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of setCookies(res)) {
    const [pair] = line.split(';');
    const eqIdx = pair.indexOf('=');
    if (eqIdx > 0) map.set(pair.slice(0, eqIdx).trim(), pair.slice(eqIdx + 1).trim());
  }
  return map;
}

function cookieHeader(map: Map<string, string>): string {
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

interface Session {
  cookie: string;
  csrfToken: string;
}

async function setupSession(): Promise<Session> {
  const res = await app.request('/api/v1/auth/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  expect(res.status).toBe(201);
  const cookies = cookieMap(res);
  return { cookie: cookieHeader(cookies), csrfToken: cookies.get('tb_csrf')! };
}

function authHeaders(session: Session): Record<string, string> {
  return {
    'content-type': 'application/json',
    cookie: session.cookie,
    'x-csrf-token': session.csrfToken,
  };
}

function at(isoDay: string): Date {
  return new Date(`${isoDay}T12:00:00.000Z`);
}

async function insertProject(name: string, slug: string, keyPrefix: string) {
  const [row] = await testDb
    .insert(projects)
    .values({ name, slug, keyPrefix })
    .returning();
  return row;
}

async function insertIssue(input: {
  projectId: number;
  key: string;
  title: string;
  status: 'backlog' | 'todo' | 'in_progress' | 'review' | 'done';
  priority: 'urgent' | 'high' | 'medium' | 'low' | 'none';
  labels: string[];
  assigneeKind: 'unassigned' | 'user' | 'agent';
  createdAt: Date;
}) {
  const [row] = await testDb
    .insert(issues)
    .values({
      projectId: input.projectId,
      key: input.key,
      title: input.title,
      status: input.status,
      priority: input.priority,
      labels: input.labels,
      assigneeKind: input.assigneeKind,
      createdAt: input.createdAt,
    })
    .returning();
  await testDb.insert(activities).values({
    issueId: row.id,
    kind: 'created',
    payload: {},
    createdAt: input.createdAt,
  });
  return row;
}

async function insertTransition(
  issueId: number,
  from: string,
  to: string,
  when: Date,
) {
  await testDb.insert(activities).values({
    issueId,
    kind: 'status_changed',
    payload: { from, to },
    createdAt: when,
  });
}

async function insertComment(
  issueId: number,
  authorKind: 'user' | 'agent',
  when: Date,
  bodyMd = 'note',
) {
  await testDb.insert(comments).values({
    issueId,
    authorKind,
    bodyMd,
    createdAt: when,
  });
}

/**
 * Seeded scenario (all timestamps at noon UTC, NOW = 2026-06-15):
 * - IS-1 agent/high [backend,api]: created 06-01, todo 06-02, in_progress
 *   06-04 (claim), review 06-09, done 06-11. Lead 10d, claim->done 7d,
 *   PR merged 06-10 (merged->done 1d), 2 agent comments in range.
 * - IS-2 agent/urgent [backend]: created 06-05, in_progress 06-06 (claim),
 *   done 06-09. Lead 4d, claim->done 3d, 1 agent comment.
 * - IS-3 user/medium [api]: created 06-01, todo 06-03, in_progress 06-05,
 *   review 06-07 (stuck 8d).
 * - IS-4 unassigned/low []: created 06-14, still backlog.
 * - IS-5 agent/high [backend]: created 06-04, in_progress 06-11 (stuck 4d).
 * - AB-1 user/none [docs]: created 06-10, todo 06-11.
 * - AB-2 user/low [docs]: created 06-13, done 06-14. Lead 1d.
 */
async function seedScenario() {
  const infra = await insertProject('Infra', 'infra', 'IS');
  const product = await insertProject('Product', 'product', 'AB');
  const [repo] = await testDb
    .insert(repositories)
    .values({ name: 'API', slug: 'api', githubFullName: 'acme/api' })
    .returning();

  const is1 = await insertIssue({
    projectId: infra.id, key: 'IS-1', title: 'Pipeline work',
    status: 'done', priority: 'high', labels: ['backend', 'api'],
    assigneeKind: 'agent', createdAt: at('2026-06-01'),
  });
  await insertTransition(is1.id, 'backlog', 'todo', at('2026-06-02'));
  await insertTransition(is1.id, 'todo', 'in_progress', at('2026-06-04'));
  await insertTransition(is1.id, 'in_progress', 'review', at('2026-06-09'));
  await insertTransition(is1.id, 'review', 'done', at('2026-06-11'));

  const is2 = await insertIssue({
    projectId: infra.id, key: 'IS-2', title: 'Hotfix',
    status: 'done', priority: 'urgent', labels: ['backend'],
    assigneeKind: 'agent', createdAt: at('2026-06-05'),
  });
  await insertTransition(is2.id, 'backlog', 'in_progress', at('2026-06-06'));
  await insertTransition(is2.id, 'in_progress', 'done', at('2026-06-09'));

  const is3 = await insertIssue({
    projectId: infra.id, key: 'IS-3', title: 'Waiting on review',
    status: 'review', priority: 'medium', labels: ['api'],
    assigneeKind: 'user', createdAt: at('2026-06-01'),
  });
  await insertTransition(is3.id, 'backlog', 'todo', at('2026-06-03'));
  await insertTransition(is3.id, 'todo', 'in_progress', at('2026-06-05'));
  await insertTransition(is3.id, 'in_progress', 'review', at('2026-06-07'));

  const is4 = await insertIssue({
    projectId: infra.id, key: 'IS-4', title: 'Fresh idea',
    status: 'backlog', priority: 'low', labels: [],
    assigneeKind: 'unassigned', createdAt: at('2026-06-14'),
  });

  const is5 = await insertIssue({
    projectId: infra.id, key: 'IS-5', title: 'Long running',
    status: 'in_progress', priority: 'high', labels: ['backend'],
    assigneeKind: 'agent', createdAt: at('2026-06-04'),
  });
  await insertTransition(is5.id, 'backlog', 'in_progress', at('2026-06-11'));

  const ab1 = await insertIssue({
    projectId: product.id, key: 'AB-1', title: 'Docs sweep',
    status: 'todo', priority: 'none', labels: ['docs'],
    assigneeKind: 'user', createdAt: at('2026-06-10'),
  });
  await insertTransition(ab1.id, 'backlog', 'todo', at('2026-06-11'));

  const ab2 = await insertIssue({
    projectId: product.id, key: 'AB-2', title: 'Quick win',
    status: 'done', priority: 'low', labels: ['docs'],
    assigneeKind: 'user', createdAt: at('2026-06-13'),
  });
  await insertTransition(ab2.id, 'backlog', 'done', at('2026-06-14'));

  await insertComment(is1.id, 'agent', at('2026-06-05'));
  await insertComment(is1.id, 'agent', at('2026-06-10'));
  await insertComment(is1.id, 'user', at('2026-06-06'));
  await insertComment(is1.id, 'agent', at('2026-05-01'), 'before the 30d window');
  await insertComment(is2.id, 'agent', at('2026-06-07'));
  await insertComment(is5.id, 'agent', at('2026-06-12'));

  const [mergedPr] = await testDb
    .insert(pullRequests)
    .values({
      repositoryId: repo.id, number: 1, title: 'Pipeline PR',
      url: 'https://github.com/acme/api/pull/1', state: 'merged',
      createdAt: at('2026-06-01'),
    })
    .returning();
  await testDb.insert(issuePullRequests).values({
    issueId: is1.id, pullRequestId: mergedPr.id,
  });
  await testDb.insert(activities).values({
    issueId: is1.id, kind: 'pr_merged',
    payload: { pullRequestId: mergedPr.id, url: mergedPr.url },
    createdAt: at('2026-06-10'),
  });

  const [oldOpenPr] = await testDb
    .insert(pullRequests)
    .values({
      repositoryId: repo.id, number: 2, title: 'Stale PR',
      url: 'https://github.com/acme/api/pull/2', state: 'open',
      createdAt: at('2026-06-01'),
    })
    .returning();
  await testDb.insert(issuePullRequests).values({
    issueId: is5.id, pullRequestId: oldOpenPr.id,
  });

  const [youngOpenPr] = await testDb
    .insert(pullRequests)
    .values({
      repositoryId: repo.id, number: 3, title: 'Fresh PR',
      url: 'https://github.com/acme/api/pull/3', state: 'open',
      createdAt: at('2026-06-13'),
    })
    .returning();
  await testDb.insert(issuePullRequests).values({
    issueId: is2.id, pullRequestId: youngOpenPr.id,
  });

  // Open but never linked to an issue: must not count as a linked PR.
  await testDb.insert(pullRequests).values({
    repositoryId: repo.id, number: 4, title: 'Unlinked PR',
    url: 'https://github.com/acme/api/pull/4', state: 'open',
    createdAt: at('2026-06-01'),
  });

  return { infra, product, is1, is2, is3, is5 };
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('insights (TB-5)', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    app = createApp({ db: testDb });
  });

  it('30d: exact flow, lead-time (avg != median), time-in-status, stuck, PR handoff, agent throughput, breakdowns', async () => {
    const { infra, product } = await seedScenario();
    const insights = await createInsightsService(testDb).getInsights('30d', NOW);

    expect(insights.range).toBe('30d');
    expect(insights.rangeStart).toBe('2026-05-16T12:00:00.000Z');
    expect(insights.generatedAt).toBe(NOW.toISOString());
    expect(insights.createdInRange).toBe(7);
    expect(insights.completedInRange).toBe(3);

    expect(insights.flow).toEqual([
      { weekStart: '2026-05-16T12:00:00.000Z', created: 0, completed: 0 },
      { weekStart: '2026-05-23T12:00:00.000Z', created: 0, completed: 0 },
      { weekStart: '2026-05-30T12:00:00.000Z', created: 4, completed: 0 },
      { weekStart: '2026-06-06T12:00:00.000Z', created: 1, completed: 2 },
      { weekStart: '2026-06-13T12:00:00.000Z', created: 2, completed: 1 },
    ]);

    // Lead durations 10d, 4d, 1d: mean 5d, median 4d (distinct on purpose).
    expect(insights.leadTime).toEqual({
      basis: 'legacy_proxy',
      averageMs: 5 * DAY_MS,
      medianMs: 4 * DAY_MS,
      sampleCount: 3,
    });

    expect(insights.timeInStatus).toEqual([
      // backlog: 1+1+2+1(open IS-4)+7+1+1 = 14d over 7 intervals
      { status: 'backlog', averageMs: 2 * DAY_MS, sampleCount: 7 },
      // todo: 2 + 2 + 4(open AB-1) = 8d over 3 intervals
      { status: 'todo', averageMs: (8 * DAY_MS) / 3, sampleCount: 3 },
      // in_progress: 5 + 3 + 2 + 4(open IS-5) = 14d over 4 intervals
      { status: 'in_progress', averageMs: 3.5 * DAY_MS, sampleCount: 4 },
      { status: 'blocked', averageMs: null, sampleCount: 0 },
      // review: 2 + 8(open IS-3) = 10d over 2 intervals
      { status: 'review', averageMs: 5 * DAY_MS, sampleCount: 2 },
    ]);

    expect(insights.stuck).toEqual([
      {
        issueKey: 'IS-3', title: 'Waiting on review', status: 'review',
        priority: 'medium', since: '2026-06-07T12:00:00.000Z',
        ageMs: 8 * DAY_MS, olderThan7d: true,
      },
      {
        issueKey: 'IS-5', title: 'Long running', status: 'in_progress',
        priority: 'high', since: '2026-06-11T12:00:00.000Z',
        ageMs: 4 * DAY_MS, olderThan7d: false,
      },
    ]);
    expect(insights.stuckOlderThan3d).toBe(2);
    expect(insights.stuckOlderThan7d).toBe(1);

    expect(insights.prHandoff).toEqual({
      basis: 'legacy_proxy',
      averageMergedToDoneMs: DAY_MS,
      sampleCount: 1,
      openLinkedOlderThan7dCount: 1,
    });

    // Agent completions IS-1 (claim->done 7d) and IS-2 (3d); the 2026-05-01
    // agent comment falls before the 30d window and is excluded.
    expect(insights.agentThroughput).toEqual({
      basis: 'legacy_proxy',
      completedInRange: 2,
      averageClaimToCompletionMs: 5 * DAY_MS,
      claimDurationSampleCount: 2,
      agentCommentsInRange: 4,
    });
    // No managed orders in the legacy scenario: honest empty block.
    expect(insights.managed.coverageStart).toBeNull();
    expect(insights.managed.acceptedCycles).toBe(0);
    expect(insights.managed.firstPass).toEqual({
      numerator: 0,
      denominator: 0,
      rate: null,
    });

    expect(insights.byPriority).toEqual([
      { priority: 'urgent', count: 1 },
      { priority: 'high', count: 2 },
      { priority: 'medium', count: 1 },
      { priority: 'low', count: 2 },
      { priority: 'none', count: 1 },
    ]);
    expect(insights.topLabels).toEqual([
      { label: 'backend', count: 3 },
      { label: 'api', count: 2 },
      { label: 'docs', count: 2 },
    ]);
    expect(insights.byProject).toEqual([
      { projectId: infra.id, projectName: 'Infra', projectKey: 'IS', count: 5 },
      { projectId: product.id, projectName: 'Product', projectKey: 'AB', count: 2 },
    ]);
  });

  it('range changes the numbers: 7d clips intervals and counts, all anchors at the earliest creation', async () => {
    await seedScenario();
    const service = createInsightsService(testDb);

    const week = await service.getInsights('7d', NOW);
    expect(week.rangeStart).toBe('2026-06-08T12:00:00.000Z');
    expect(week.createdInRange).toBe(3);
    expect(week.completedInRange).toBe(3);
    expect(week.flow).toEqual([
      { weekStart: '2026-06-08T12:00:00.000Z', created: 3, completed: 3 },
    ]);
    expect(week.agentThroughput.agentCommentsInRange).toBe(2);
    expect(week.byPriority).toEqual([
      { priority: 'urgent', count: 0 },
      { priority: 'high', count: 0 },
      { priority: 'medium', count: 0 },
      { priority: 'low', count: 2 },
      { priority: 'none', count: 1 },
    ]);
    expect(week.topLabels).toEqual([{ label: 'docs', count: 2 }]);
    // Review intervals clipped to the window: IS-1 2d + IS-3 7d
    // (06-07T12 clipped to the 06-08T12 window start, through 06-15T12).
    const reviewWeek = week.timeInStatus.find((r) => r.status === 'review')!;
    expect(reviewWeek).toEqual({
      status: 'review', averageMs: 4.5 * DAY_MS, sampleCount: 2,
    });
    // Stuck is current-state, so it does not narrow with the range.
    expect(week.stuckOlderThan3d).toBe(2);

    const all = await service.getInsights('all', NOW);
    expect(all.rangeStart).toBeNull();
    expect(all.createdInRange).toBe(7);
    expect(all.completedInRange).toBe(3);
    expect(all.flow).toEqual([
      { weekStart: '2026-06-01T12:00:00.000Z', created: 4, completed: 0 },
      { weekStart: '2026-06-08T12:00:00.000Z', created: 3, completed: 3 },
    ]);
    // The pre-window agent comment counts under `all`.
    expect(all.agentThroughput.agentCommentsInRange).toBe(5);
    const backlogAll = all.timeInStatus.find((r) => r.status === 'backlog')!;
    expect(backlogAll.averageMs).toBe(2 * DAY_MS);
  });

  it('empty database: clean nulls/zeros/empties, no NaN-shaped surprises', async () => {
    const insights = await createInsightsService(testDb).getInsights('30d', NOW);
    expect(insights.createdInRange).toBe(0);
    expect(insights.completedInRange).toBe(0);
    expect(insights.flow).toEqual([]);
    expect(insights.leadTime).toEqual({
      basis: 'legacy_proxy',
      averageMs: null, medianMs: null, sampleCount: 0,
    });
    expect(insights.timeInStatus).toEqual(
      ['backlog', 'todo', 'in_progress', 'blocked', 'review'].map((status) => ({
        status, averageMs: null, sampleCount: 0,
      })),
    );
    expect(insights.stuck).toEqual([]);
    expect(insights.stuckOlderThan3d).toBe(0);
    expect(insights.stuckOlderThan7d).toBe(0);
    expect(insights.prHandoff).toEqual({
      basis: 'legacy_proxy',
      averageMergedToDoneMs: null, sampleCount: 0, openLinkedOlderThan7dCount: 0,
    });
    expect(insights.agentThroughput).toEqual({
      basis: 'legacy_proxy',
      completedInRange: 0,
      averageClaimToCompletionMs: null,
      claimDurationSampleCount: 0,
      agentCommentsInRange: 0,
    });
    expect(insights.managed).toEqual({
      coverageStart: null,
      acceptedCycles: 0,
      partialHistoryAcceptedCycles: 0,
      firstPass: { numerator: 0, denominator: 0, rate: null },
      rework: { numerator: 0, denominator: 0, rate: null },
      intervention: { numerator: 0, denominator: 0, rate: null },
      reopen: { numerator: 0, denominator: 0, rate: null },
      activeTime: {
        averageMs: null,
        medianMs: null,
        sampleCount: 0,
        estimatedExpiredRunCount: 0,
      },
      queueWait: { averageMs: null, medianMs: null, sampleCount: 0 },
      answerWait: { averageMs: null, medianMs: null, sampleCount: 0 },
      reviewWait: { averageMs: null, medianMs: null, sampleCount: 0 },
      costByCurrency: [],
      costCoverage: {
        acceptedCycles: 0,
        fullyPricedAcceptedCycles: 0,
        mixedCurrencyAcceptedCycles: 0,
      },
      cancelledCycles: 0,
      runOutcomes: {
        succeeded: 0,
        waitingAnswer: 0,
        failed: 0,
        expired: 0,
        cancelled: 0,
        released: 0,
      },
      openCycles: 0,
      byAgent: [],
    });
    expect(insights.byPriority).toEqual([
      { priority: 'urgent', count: 0 },
      { priority: 'high', count: 0 },
      { priority: 'medium', count: 0 },
      { priority: 'low', count: 0 },
      { priority: 'none', count: 0 },
    ]);
    expect(insights.topLabels).toEqual([]);
    expect(insights.byProject).toEqual([]);
  });

  it('HTTP: unauthenticated 401, bad range 400, empty DB 200, seeded-relative data exact over the wire', async () => {
    const anon = await app.request('/api/v1/insights?range=30d');
    expect(anon.status).toBe(401);

    const session = await setupSession();
    const bad = await app.request('/api/v1/insights?range=fortnight', {
      headers: { cookie: session.cookie },
    });
    expect(bad.status).toBe(400);

    const emptyRes = await app.request('/api/v1/insights?range=30d', {
      headers: { cookie: session.cookie },
    });
    expect(emptyRes.status).toBe(200);
    const empty = await emptyRes.json();
    expect(empty.leadTime).toEqual({
      basis: 'legacy_proxy',
      averageMs: null, medianMs: null, sampleCount: 0,
    });
    expect(empty.flow).toEqual([]);

    // Seed relative to the real clock through the API + direct timestamp
    // rewrites: created 2d ago, claimed 1d ago, done now-ish. Lead time
    // is exactly 2d and claim->done exactly 1d regardless of when the
    // request runs.
    const projectRes = await app.request('/api/v1/projects', {
      method: 'POST',
      headers: authHeaders(session),
      body: JSON.stringify({ name: 'Infra', slug: 'infra', keyPrefix: 'IS' }),
    });
    expect(projectRes.status).toBe(201);
    const project = await projectRes.json();

    const issueRes = await app.request('/api/v1/issues', {
      method: 'POST',
      headers: authHeaders(session),
      body: JSON.stringify({ projectId: project.id, title: 'Recent work' }),
    });
    expect(issueRes.status).toBe(201);
    const issue = await issueRes.json();

    const base = new Date(Date.now() - 2 * DAY_MS);
    await testDb
      .update(issues)
      .set({ createdAt: base, status: 'done', assigneeKind: 'agent' })
      .where(eq(issues.id, issue.id));
    await insertTransition(issue.id, 'backlog', 'in_progress', new Date(base.getTime() + DAY_MS));
    await insertTransition(issue.id, 'in_progress', 'done', new Date(base.getTime() + 2 * DAY_MS));

    const res = await app.request('/api/v1/insights?range=7d', {
      headers: { cookie: session.cookie },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.createdInRange).toBe(1);
    expect(body.completedInRange).toBe(1);
    expect(body.leadTime).toEqual({
      basis: 'legacy_proxy',
      averageMs: 2 * DAY_MS, medianMs: 2 * DAY_MS, sampleCount: 1,
    });
    expect(body.agentThroughput.completedInRange).toBe(1);
    expect(body.agentThroughput.averageClaimToCompletionMs).toBe(DAY_MS);
  });

  it('applyPullRequestMerged records pr_merged without moving managed issue status', async () => {
    const session = await setupSession();
    const projectRes = await app.request('/api/v1/projects', {
      method: 'POST',
      headers: authHeaders(session),
      body: JSON.stringify({ name: 'Infra', slug: 'infra', keyPrefix: 'IS' }),
    });
    const project = await projectRes.json();
    const repoRes = await app.request('/api/v1/repositories', {
      method: 'POST',
      headers: authHeaders(session),
      body: JSON.stringify({ name: 'API', slug: 'api', githubFullName: 'acme/api' }),
    });
    const repo = await repoRes.json();

    const issue = await insertUnqueuedIssue(testDb, {
      projectId: project.id, title: 'Merge me',
    });
    await testDb.update(issues).set({ status: 'in_progress' }).where(eq(issues.id, issue.id));

    const prs = createPullRequestsService(testDb);
    const pr = await prs.linkPullRequest(issue.key, {
      repositoryId: repo.id, number: 9, title: 'Merge me PR',
      url: 'https://github.com/acme/api/pull/9', state: 'merged',
    });
    await prs.applyPullRequestMerged(pr.id);

    const rows = await testDb
      .select()
      .from(activities)
      .where(eq(activities.issueId, issue.id))
      .orderBy(asc(activities.id));
    const merged = rows.filter((a) => a.kind === 'pr_merged');
    expect(merged).toHaveLength(1);
    expect(merged[0].payload).toEqual({ pullRequestId: pr.id, url: pr.url });
    const changed = rows.filter(
      (a) => a.kind === 'status_changed' && a.payload && typeof a.payload === 'object'
        && (a.payload as { to?: unknown }).to === 'review',
    );
    expect(changed).toHaveLength(0);
    const [after] = await testDb.select({ status: issues.status }).from(issues).where(eq(issues.id, issue.id));
    expect(after.status).toBe('in_progress');
  });
});
