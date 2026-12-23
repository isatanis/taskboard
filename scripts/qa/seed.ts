import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Db } from '../../src/server/db/client.js';
import { workOrders } from '../../src/server/db/schema.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createDeliveriesService } from '../../src/server/services/deliveries.js';
import { createIssueLinksService } from '../../src/server/services/issueLinks.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createProjectsService } from '../../src/server/services/projects.js';
import { createPullRequestsService } from '../../src/server/services/pullRequests.js';
import { createRepositoriesService } from '../../src/server/services/repositories.js';
import { createReviewsService } from '../../src/server/services/reviews.js';
import { createRunsService } from '../../src/server/services/runs.js';
import { createWorkOrdersService } from '../../src/server/services/workOrders.js';
import { createWorkQueueService } from '../../src/server/services/workQueue.js';

const PROFILE = { profileId: 'demo', provider: 'example', model: 'demo-model' };
const REPOSITORY = 'https://github.com/example-org/example-app';

const RICH_COMMENT = `## Notes from the first pass

The export is **slow** for large accounts. See \`buildReport()\`:

\`\`\`ts
for (const row of rows) await write(row); // one query per row
\`\`\`

| Rows | Time |
|---|---|
| 1,000 | 2 s |
| 50,000 | 94 s |

- [x] Reproduced
- [ ] Batch the writes

> Keep the column order stable.`;

export interface SeedDeps {
  db: Db;
  ownerKey: string;
  /** Creates an API token through the running app and returns its id. */
  createToken(name: string): Promise<number>;
}

/** Fills the empty database through the services. Returns the issue keys by what they show. */
export async function seed({ db, ownerKey, createToken }: SeedDeps) {
  const issues = createIssuesService(db);
  const queue = createWorkQueueService(db);
  const deliveries = createDeliveriesService(db);

  const repository = await createRepositoriesService(db).createRepository({
    name: 'Example app',
    slug: 'example-app',
    githubFullName: 'example-org/example-app',
    defaultBranch: 'main',
  });
  const project = await createProjectsService(db).createProject({
    name: 'Demo',
    slug: 'demo',
    keyPrefix: 'DEMO',
    descriptionMd: 'Throwaway data for QA.',
    defaultRepositoryIds: [repository.id],
  });

  const create = (title: string, descriptionMd: string, parentId?: number) =>
    issues.createIssue({
      projectId: project.id,
      title,
      descriptionMd,
      acceptanceCriteriaMd: '- The change behaves as described\n- Existing exports still work',
      repositoryIds: [repository.id],
      parentId,
    });

  async function agent(displayName: string) {
    const tokenId = await createToken(displayName);
    const registered = await createAgentsService(db).registerAgent({
      tokenId,
      displayName,
      kind: 'runner',
      capacity: 4,
      allowedProjectIds: [project.id],
      allowedRepositoryIds: [repository.id],
      modelProfile: { ...PROFILE, allowedKinds: ['implement', 'review'] },
    });
    return { id: registered.id, owner: { tokenId, tokenName: displayName } };
  }
  const implementer = await agent('Demo implementer');
  const reviewer = await agent('Demo reviewer');

  async function start(who: typeof implementer, issueKey: string) {
    const { work } = await queue.acquire(who.owner, {
      agentId: who.id,
      issueKey,
      requestId: randomUUID(),
    });
    const [order] = await db.select().from(workOrders).where(eq(workOrders.id, work!.orderId));
    return { runId: work!.runId, snapshot: order!.snapshot };
  }

  const delivered = await create(
    'Export reports as CSV',
    '### Goal\n\nOwners can download a report as **CSV** from the report page.',
  );
  const implementation = await start(implementer, delivered.key);
  const { deliveryId } = await deliveries.submit(
    implementer.owner,
    { runId: implementation.runId, requestId: randomUUID() },
    {
      summary: 'Added a CSV export button and a streaming writer.',
      checks: implementation.snapshot.criteria.map((c) => ({
        criterionId: c.id,
        result: 'pass',
        evidence: 'Covered by the export tests.',
      })),
      artifacts: implementation.snapshot.requiredArtifactRoles.map((r) =>
        r.kind === 'pr'
          ? {
              role: r.role,
              kind: r.kind,
              value: `${REPOSITORY}/pull/12`,
              repositoryId: repository.id,
              headSha: 'a'.repeat(40),
            }
          : { role: r.role, kind: r.kind, value: 'Export report.' },
      ),
    },
  );
  const review = await createReviewsService(db).requestReview(deliveryId, ownerKey, randomUUID(), {
    modelPolicy: { mode: 'exact', ...PROFILE },
  });
  const verdict = await start(reviewer, review.reviewKey);
  await deliveries.submit(
    reviewer.owner,
    { runId: verdict.runId, requestId: randomUUID() },
    {
      summary: 'Independent review verdict: pass',
      checks: verdict.snapshot.criteria.map((c) => ({
        criterionId: c.id,
        result: 'pass',
        evidence: 'Read the change.',
      })),
      artifacts: verdict.snapshot.requiredArtifactRoles.map((r) => ({
        role: r.role,
        kind: r.kind,
        value: JSON.stringify({
          verdict: 'pass',
          summary: 'The export matches the criteria.',
          findings: [],
        }),
      })),
    },
  );

  const running = await create('Speed up the nightly export', 'The export takes too long.');
  await start(implementer, running.key);
  await issues.addComment(running.id, { authorKind: 'user', bodyMd: RICH_COMMENT });
  await issues.addComment(running.id, {
    authorKind: 'agent',
    bodyMd: 'Batching the writes now; see [the profile](https://example.com/profile).',
  });

  const blocked = await create('Choose the retention period', 'Old exports are never removed.');
  const asking = await start(implementer, blocked.key);
  await createRunsService(db).ask(
    implementer.owner,
    { runId: asking.runId, requestId: randomUUID() },
    {
      questionMd: 'How long should exports be kept?',
      options: ['30 days', '1 year'],
      recommendedDefaultMd: '30 days',
      handoffMd: 'Nothing changed yet.',
    },
  );

  const shipped = await create('Show the export date', 'The list has no date column.');
  await createPullRequestsService(db).linkPullRequest(shipped.key, {
    repositoryId: repository.id,
    number: 9,
    title: `Fixes ${shipped.key}`,
    url: `${REPOSITORY}/pull/9`,
    state: 'merged',
  });
  await createWorkOrdersService(db).markShipped(shipped.id, ownerKey, randomUUID());

  const queued = await create('Add a date filter', 'Filter the list by month.');
  const dependent = await create('Email a monthly export', 'Needs the date filter first.');
  await createIssueLinksService(db).createLink(queued.id, ownerKey, randomUUID(), {
    otherIssueId: dependent.id,
    relation: 'blocks',
  });

  const parent = await create('Scheduled reports', 'Split into two parts.');
  await create('Store a schedule', 'One row per report.', parent.id);
  await create('Send on schedule', 'A daily job.', parent.id);

  return {
    delivered: delivered.key,
    inProgress: running.key,
    blocked: blocked.key,
    done: shipped.key,
    queued: queued.key,
    dependent: dependent.key,
    parent: parent.key,
  };
}
