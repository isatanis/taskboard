import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { setupTestDb, testDb, truncateAll, closeTestDb } from '../setup/testDb.js';
import {
  apiTokens,
  comments,
  issueLinks,
  issues,
  projectFactoryProfiles,
  projectRepositories,
  projects,
  qaRequests,
  repositories,
  workOrders,
  workProposals,
} from '../../src/server/db/schema.js';
import { insertUnqueuedIssue } from '../setup/unqueuedIssue.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { createDeliveriesService } from '../../src/server/services/deliveries.js';
import { createIssueLinksService } from '../../src/server/services/issueLinks.js';
import { transitionIssue } from '../../src/server/services/issueTransitions.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { createProposalsService } from '../../src/server/services/proposals.js';
import { createWorkOverviewService } from '../../src/server/services/workOverview.js';
import { createWorkQueueService } from '../../src/server/services/workQueue.js';
import {
  skillIdsForStage,
  skillStageFor,
} from '../../src/server/services/workContext.js';
import type {
  AgentModelProfile,
  ModelPolicy,
  StartMode,
  WorkProposalContent,
} from '../../src/shared/contracts.js';

const url = process.env.TEST_DATABASE_URL;

const REFINE_POLICY: ModelPolicy = {
  mode: 'exact',
  profileId: 'opus',
  provider: 'anthropic',
  model: 'claude-opus-5',
};
const DEFAULT_POLICY: ModelPolicy = {
  mode: 'exact',
  profileId: 'grok',
  provider: 'xai',
  model: 'grok-4.7',
};
const PROFILE_OPUS: AgentModelProfile = {
  profileId: 'opus',
  provider: 'anthropic',
  model: 'claude-opus-5',
  allowedKinds: ['refine', 'implement'],
};
const PROFILE_GROK: AgentModelProfile = {
  profileId: 'grok',
  provider: 'xai',
  model: 'grok-4.7',
  allowedKinds: ['refine', 'implement'],
};

async function seedProject(opts: {
  profile?: Partial<typeof projectFactoryProfiles.$inferInsert> | null;
  keyPrefix?: string;
}) {
  const keyPrefix = opts.keyPrefix ?? 'RF';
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
    .values({ name: 'app', slug: `app-${randomUUID().slice(0, 8)}`, defaultBranch: 'main' })
    .returning();
  await testDb
    .insert(projectRepositories)
    .values({ projectId: project!.id, repositoryId: repo!.id });
  if (opts.profile !== null) {
    await testDb.insert(projectFactoryProfiles).values({
      projectId: project!.id,
      roleSkillIds: {
        implementer: ['pre-pr-gate'],
        reviewer: [],
        qa: [],
        refine: ['grilling'],
        fix: ['own-pr-shepherd'],
      },
      ...(opts.profile ?? {}),
    });
  }
  return { project: project!, repo: repo! };
}

async function seedAgent(
  projectId: number,
  repoId: number,
  profile: AgentModelProfile,
  factoryRole: 'implementer' | null = 'implementer',
) {
  const [token] = await testDb
    .insert(apiTokens)
    .values({ name: `tok-${randomUUID()}`, tokenHash: `hash-${randomUUID()}` })
    .returning();
  const agent = await createAgentsService(testDb).registerAgent({
    tokenId: token!.id,
    displayName: `Agent ${profile.profileId}`,
    kind: 'runner',
    enabled: true,
    capacity: 1,
    allowedProjectIds: [projectId],
    allowedRepositoryIds: [repoId],
    capabilityLabels: [],
    modelProfile: profile,
  });
  if (factoryRole !== null) {
    await createAgentsService(testDb).updateAgent(agent.id, { factoryRole });
  }
  return { agent, owner: { tokenId: token!.id, tokenName: token!.name } };
}

async function ordersOf(issueId: number) {
  return testDb.select().from(workOrders).where(eq(workOrders.issueId, issueId)).orderBy(asc(workOrders.id));
}

async function liveOrder(issueId: number) {
  return (await ordersOf(issueId)).find(
    (o) => !['accepted', 'superseded', 'cancelled'].includes(o.state),
  );
}

async function issueRow(id: number) {
  const [row] = await testDb.select().from(issues).where(eq(issues.id, id));
  return row!;
}

function proposal(over: Partial<WorkProposalContent> = {}): WorkProposalContent {
  return {
    objective: 'Export the filtered rows as CSV',
    nonGoals: ['No xlsx'],
    repositorySuggestions: [],
    candidateDuplicateKeys: [],
    criteria: ['CSV has a header row', 'exported file matches the on-screen filters'],
    unresolvedDecisions: [],
    testPlan: 'Export a known set and diff it.',
    children: [],
    ...over,
  };
}

/** Acquire the live refine order with a matching agent and submit `content`. */
async function runRefine(args: {
  projectId: number;
  repoId: number;
  issueKey: string;
  orderId: number;
  profile: AgentModelProfile;
  content: WorkProposalContent;
  requestId?: string;
  beforeSubmit?: () => Promise<void>;
}) {
  const { agent, owner } = await seedAgent(args.projectId, args.repoId, args.profile);
  const acquired = await createWorkQueueService(testDb).acquire(owner, {
    agentId: agent.id,
    issueKey: args.issueKey,
    requestId: randomUUID(),
  });
  expect(acquired.work).not.toBeNull();
  const [order] = await testDb.select().from(workOrders).where(eq(workOrders.id, args.orderId));
  const requestId = args.requestId ?? randomUUID();
  await args.beforeSubmit?.();
  const submitted = await createDeliveriesService(testDb).submit(
    owner,
    { runId: acquired.work!.runId, requestId },
    {
      summary: 'Refinement proposal',
      checks: order!.snapshot.criteria.map((c) => ({
        criterionId: c.id,
        result: 'pass' as const,
        evidence: 'covered',
      })),
      artifacts: [{ role: 'proposal', kind: 'report', value: JSON.stringify(args.content) }],
    },
  );
  return { work: acquired.work!, submitted, owner, requestId };
}

async function createFactoryIssue(
  projectId: number,
  extra: { startMode?: StartMode; title?: string } = {},
) {
  return createIssuesService(testDb).createIssue({
    projectId,
    title: extra.title ?? 'Export filtered rows',
    descriptionMd: 'Users want a CSV export.',
    acceptanceCriteriaMd: '- Exported file matches the on-screen filters\n- Works on mobile',
    ...(extra.startMode !== undefined ? { startMode: extra.startMode } : {}),
  });
}

describe.skipIf(!url)('refine-first auto-queue', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
  });

  it('queues refine for a new issue in a factory project, with the refine policy', async () => {
    const { project } = await seedProject({
      profile: { refineModelPolicy: REFINE_POLICY, defaultModelPolicy: DEFAULT_POLICY },
    });
    const issue = await createFactoryIssue(project.id);
    const order = await liveOrder(issue.id);
    expect(order?.kind).toBe('refine');
    expect(order?.state).toBe('queued');
    expect(order?.snapshot.modelPolicy).toMatchObject({ profileId: 'opus' });
    expect(order?.snapshot.requiredArtifactRoles).toEqual([{ role: 'proposal', kind: 'report' }]);
    expect((await issueRow(issue.id)).refinedAt).toBeNull();
  });

  it('falls back to the default model policy for refine', async () => {
    const { project } = await seedProject({ profile: { defaultModelPolicy: DEFAULT_POLICY } });
    const issue = await createFactoryIssue(project.id);
    const order = await liveOrder(issue.id);
    expect(order?.kind).toBe('refine');
    expect(order?.snapshot.modelPolicy).toMatchObject({ profileId: 'grok' });
  });

  it('implements directly without a factory profile or without any model policy', async () => {
    const plain = await seedProject({ profile: null, keyPrefix: 'PL' });
    const plainIssue = await createFactoryIssue(plain.project.id);
    expect((await liveOrder(plainIssue.id))?.kind).toBe('implement');

    const noPolicy = await seedProject({ keyPrefix: 'NP' });
    const noPolicyIssue = await createFactoryIssue(noPolicy.project.id);
    expect((await liveOrder(noPolicyIssue.id))?.kind).toBe('implement');
  });

  it('auto-applies a clean proposal for an autonomous issue exactly once, then queues implement', async () => {
    const { project, repo } = await seedProject({
      profile: { refineModelPolicy: REFINE_POLICY, defaultModelPolicy: DEFAULT_POLICY },
    });
    const issue = await createFactoryIssue(project.id);
    const refine = (await liveOrder(issue.id))!;

    const { submitted, requestId, owner, work } = await runRefine({
      projectId: project.id,
      repoId: repo.id,
      issueKey: issue.key,
      orderId: refine.id,
      profile: PROFILE_OPUS,
      content: proposal(),
    });

    const [row] = await testDb.select().from(workProposals);
    expect(row?.state).toBe('applied');
    const after = await issueRow(issue.id);
    expect(after.refinedAt).not.toBeNull();
    expect(after.scopeVersion).toBe(2);
    expect(after.status).toBe('backlog');
    expect(after.descriptionMd).toContain('Users want a CSV export.');
    expect(after.descriptionMd).toContain('<!-- refine -->');
    expect(after.descriptionMd).toContain('**Scope:** Export the filtered rows as CSV');
    // Owner criteria verbatim, the duplicate proposal line dropped, the new one prefixed.
    expect(after.acceptanceCriteriaMd).toBe(
      '- Exported file matches the on-screen filters\n- Works on mobile\n- (agent) CSV has a header row',
    );

    expect((await ordersOf(issue.id)).find((o) => o.id === refine.id)?.state).toBe('superseded');
    const implement = await liveOrder(issue.id);
    expect(implement?.kind).toBe('implement');
    expect(implement?.scopeVersion).toBe(2);
    expect(implement?.snapshot.criteria.some((c) => c.text.includes('(agent) CSV has a header row'))).toBe(true);

    const proposals = createProposalsService(testDb);
    expect(await proposals.autoApplyForDelivery(submitted.deliveryId)).toBeNull();
    const replay = await createDeliveriesService(testDb).submit(
      owner,
      { runId: work.runId, requestId },
      {
        summary: 'Refinement proposal',
        checks: refine.snapshot.criteria.map((c) => ({
          criterionId: c.id,
          result: 'pass' as const,
          evidence: 'covered',
        })),
        artifacts: [{ role: 'proposal', kind: 'report', value: JSON.stringify(proposal()) }],
      },
    );
    expect(replay.deliveryId).toBe(submitted.deliveryId);
    expect((await issueRow(issue.id)).scopeVersion).toBe(2);
    const applied = (await testDb.select().from(comments).where(eq(comments.issueId, issue.id))).filter(
      (c) => c.bodyMd.includes('applied automatically'),
    );
    expect(applied).toHaveLength(1);
    expect(applied[0]!.bodyMd).toBe(`Refinement proposal #${row!.id} applied automatically.`);
    expect((await ordersOf(issue.id)).filter((o) => o.kind === 'implement')).toHaveLength(1);
  });

  it('leaves a proposal with unresolved decisions pending and visible to the owner', async () => {
    const { project, repo } = await seedProject({
      profile: { refineModelPolicy: REFINE_POLICY },
    });
    const issue = await createFactoryIssue(project.id);
    const refine = (await liveOrder(issue.id))!;
    await runRefine({
      projectId: project.id,
      repoId: repo.id,
      issueKey: issue.key,
      orderId: refine.id,
      profile: PROFILE_OPUS,
      content: proposal({ unresolvedDecisions: ['CSV or xlsx?'] }),
    });
    const [row] = await testDb.select().from(workProposals);
    expect(row?.state).toBe('pending');
    expect((await issueRow(issue.id)).refinedAt).toBeNull();
    expect((await ordersOf(issue.id)).filter((o) => o.kind === 'implement')).toHaveLength(0);

    const overview = await createWorkOverviewService(testDb).getOverview({ limit: 25, offsets: {} });
    const item = overview.sections.needsAttention.items.find((i) => i.issueId === issue.id);
    expect(item?.attentionKind).toBe('owner_review');
    expect(item?.summary).toMatch(/refinement proposal/i);
  });

  it('never auto-applies a human_gated issue', async () => {
    const { project, repo } = await seedProject({
      profile: { refineModelPolicy: REFINE_POLICY },
    });
    const issue = await createFactoryIssue(project.id, { startMode: 'human_gated' });
    const refine = (await liveOrder(issue.id))!;
    expect(refine.kind).toBe('refine');
    await runRefine({
      projectId: project.id,
      repoId: repo.id,
      issueKey: issue.key,
      orderId: refine.id,
      profile: PROFILE_OPUS,
      content: proposal(),
    });
    const [row] = await testDb.select().from(workProposals);
    expect(row?.state).toBe('pending');
    expect((await issueRow(issue.id)).refinedAt).toBeNull();
  });

  /** Completes a predecessor the way accepted work does, queueing its dependents. */
  async function finish(issueId: number) {
    await testDb.transaction(async (tx) => {
      await transitionIssue(tx, await issueRow(issueId), {
        actor: { kind: 'user' },
        cause: 'work_order',
        toStatus: 'done',
        at: new Date(),
      });
    });
  }

  type LinkCase = 'blocks another' | 'blocked by another' | 'related_to another';

  /** A refine run whose source gains a dependency link before it submits. */
  async function refineLinkedIssue(
    linkCase: LinkCase,
    startMode: StartMode,
    content: WorkProposalContent,
  ) {
    const { project, repo } = await seedProject({
      profile: { refineModelPolicy: REFINE_POLICY, defaultModelPolicy: DEFAULT_POLICY },
    });
    const issue = await createFactoryIssue(project.id, { startMode });
    const other = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'Other' });
    const refine = (await liveOrder(issue.id))!;
    await runRefine({
      projectId: project.id,
      repoId: repo.id,
      issueKey: issue.key,
      orderId: refine.id,
      profile: PROFILE_OPUS,
      content,
      beforeSubmit: async () => {
        if (linkCase === 'blocked by another') {
          // The link API refuses to block a running order, so seed the row.
          await testDb
            .insert(issueLinks)
            .values({ sourceId: other.id, targetId: issue.id, kind: 'blocks' });
          return;
        }
        await createIssueLinksService(testDb).createLink(issue.id, 'user:1', randomUUID(), {
          otherIssueId: other.id,
          relation: linkCase === 'blocks another' ? 'blocks' : 'related_to',
        });
      },
    });
    const [row] = await testDb.select().from(workProposals);
    return { issue, other, proposalRow: row! };
  }

  describe.each<LinkCase>(['blocks another', 'blocked by another', 'related_to another'])(
    'child-less proposal on an issue that %s',
    (linkCase) => {
      async function expectAppliedAndScheduled(issueId: number, otherId: number) {
        const after = await issueRow(issueId);
        expect(after.refinedAt).not.toBeNull();
        expect(after.scopeVersion).toBe(2);
        expect(after.status).toBe('backlog');
        if (linkCase === 'blocked by another') {
          expect(await liveOrder(issueId)).toBeUndefined();
          await finish(otherId);
        }
        expect(await liveOrder(issueId)).toMatchObject({
          kind: 'implement',
          state: 'queued',
          scopeVersion: 2,
        });
      }

      it('is applied automatically', async () => {
        const { issue, other, proposalRow } = await refineLinkedIssue(
          linkCase,
          'autonomous',
          proposal(),
        );
        expect(proposalRow.state).toBe('applied');
        await expectAppliedAndScheduled(issue.id, other.id);
      });

      it('is applied by the owner', async () => {
        const { issue, other, proposalRow } = await refineLinkedIssue(
          linkCase,
          'human_gated',
          proposal(),
        );
        expect(proposalRow.state).toBe('pending');
        const proposals = createProposalsService(testDb);
        const preview = await proposals.getPreview(proposalRow.id, 'user:1');
        expect(preview.applyBlockers).toEqual([]);
        await proposals.applyProposal(proposalRow.id, 'user:1', randomUUID(), {
          expectedScopeVersion: 1,
          expectedRevision: proposalRow.revision,
        });
        await expectAppliedAndScheduled(issue.id, other.id);
      });
    },
  );

  it('shows a blocker and refuses a proposal with children on a blocking issue', async () => {
    const { issue, proposalRow } = await refineLinkedIssue(
      'blocks another',
      'autonomous',
      proposal({
        children: [
          {
            localId: 'a',
            title: 'Part A',
            descriptionMd: 'First half.',
            repositoryIds: [],
            criteria: ['A works'],
            dependsOnLocalIds: [],
          },
        ],
      }),
    );
    expect(proposalRow.state).toBe('pending');
    const proposals = createProposalsService(testDb);
    const preview = await proposals.getPreview(proposalRow.id, 'user:1');
    expect(preview.applyBlockers).toEqual([expect.stringContaining('dependency endpoint')]);
    await expect(
      proposals.applyProposal(proposalRow.id, 'user:1', randomUUID(), {
        expectedScopeVersion: 1,
        expectedRevision: proposalRow.revision,
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await testDb.select().from(issues).where(eq(issues.parentId, issue.id))).toHaveLength(0);
  });

  it('creates refined children that go straight to implement', async () => {
    const { project, repo } = await seedProject({
      profile: { refineModelPolicy: REFINE_POLICY, defaultModelPolicy: DEFAULT_POLICY },
    });
    const issue = await createFactoryIssue(project.id);
    const refine = (await liveOrder(issue.id))!;
    await runRefine({
      projectId: project.id,
      repoId: repo.id,
      issueKey: issue.key,
      orderId: refine.id,
      profile: PROFILE_OPUS,
      content: proposal({
        children: [
          {
            localId: 'a',
            title: 'Part A',
            descriptionMd: 'First half.',
            repositoryIds: [repo.id],
            criteria: ['A works'],
            dependsOnLocalIds: [],
          },
          {
            localId: 'b',
            title: 'Part B',
            descriptionMd: 'Second half.',
            repositoryIds: [repo.id],
            criteria: ['B works'],
            dependsOnLocalIds: [],
          },
        ],
      }),
    });
    const children = await testDb.select().from(issues).where(eq(issues.parentId, issue.id));
    expect(children).toHaveLength(2);
    for (const child of children) {
      expect(child.refinedAt).not.toBeNull();
      expect((await liveOrder(child.id))?.kind).toBe('implement');
    }
    expect(await liveOrder(issue.id)).toBeUndefined();
  });

  it('does not refine an issue that already had implement work when it is re-queued', async () => {
    const { project } = await seedProject({ profile: { refineModelPolicy: REFINE_POLICY } });
    const issue = await createFactoryIssue(project.id);
    const refine = (await liveOrder(issue.id))!;
    await testDb.update(workOrders).set({ kind: 'implement' }).where(eq(workOrders.id, refine.id));
    await testDb.update(workOrders).set({ state: 'superseded' }).where(eq(workOrders.id, refine.id));
    const { autoQueueIssueTx } = await import('../../src/server/services/autoQueue.js');
    await testDb.transaction((tx) => autoQueueIssueTx(tx, issue.id));
    expect((await liveOrder(issue.id))?.kind).toBe('implement');
  });

  it('never refines or queues a QA issue', async () => {
    const { project } = await seedProject({ profile: { refineModelPolicy: REFINE_POLICY } });
    const source = await createFactoryIssue(project.id);
    const sourceOrder = (await liveOrder(source.id))!;
    const qaIssue = await insertUnqueuedIssue(testDb, { projectId: project.id, title: 'QA of source' });
    await testDb.insert(qaRequests).values({
      sourceOrderId: sourceOrder.id,
      sourceIssueId: source.id,
      qaIssueId: qaIssue.id,
    });
    const { autoQueueIssueTx } = await import('../../src/server/services/autoQueue.js');
    await testDb.transaction((tx) => autoQueueIssueTx(tx, qaIssue.id));
    expect(await ordersOf(qaIssue.id)).toHaveLength(0);
  });

  it('serves stage skill ids on the acquired payload', async () => {
    const { project, repo } = await seedProject({
      profile: { refineModelPolicy: REFINE_POLICY, defaultModelPolicy: DEFAULT_POLICY },
    });
    const issue = await createFactoryIssue(project.id);
    const { agent, owner } = await seedAgent(project.id, repo.id, PROFILE_OPUS);
    const acquired = await createWorkQueueService(testDb).acquire(owner, {
      agentId: agent.id,
      issueKey: issue.key,
      requestId: randomUUID(),
    });
    expect(acquired.work?.skillIndex).toMatchObject({ role: 'refine', skillIds: ['grilling'] });
  });

  it('serves a skill index to a null-role agent, and its profile kinds decide what it takes', async () => {
    const { project, repo } = await seedProject({
      profile: { refineModelPolicy: REFINE_POLICY, defaultModelPolicy: DEFAULT_POLICY },
    });
    const claude: AgentModelProfile = { ...PROFILE_OPUS, allowedKinds: ['refine', 'review'] };
    const { agent, owner } = await seedAgent(project.id, repo.id, claude, null);
    expect(agent.factoryRole ?? null).toBeNull();

    const issue = await createFactoryIssue(project.id);
    const queue = createWorkQueueService(testDb);
    const acquired = await queue.acquire(owner, {
      agentId: agent.id,
      issueKey: issue.key,
      requestId: randomUUID(),
    });
    expect(acquired.work?.kind).toBe('refine');
    expect(acquired.work?.factoryRole ?? null).toBeNull();
    expect(acquired.work?.skillIndex).toMatchObject({ role: 'refine', skillIds: ['grilling'] });

    const other = await seedProject({ profile: null, keyPrefix: 'PL' });
    const implementIssue = await createFactoryIssue(other.project.id);
    expect((await liveOrder(implementIssue.id))?.kind).toBe('implement');
    const { agent: sameKinds, owner: sameOwner } = await seedAgent(
      other.project.id,
      other.repo.id,
      claude,
      null,
    );
    await expect(
      queue.acquire(sameOwner, {
        agentId: sameKinds.id,
        issueKey: implementIssue.key,
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('still has no skill index for a null-role agent when the order carries no skills', async () => {
    const { project, repo } = await seedProject({ profile: null });
    const issue = await createFactoryIssue(project.id);
    const { agent, owner } = await seedAgent(project.id, repo.id, PROFILE_GROK, null);
    const acquired = await createWorkQueueService(testDb).acquire(owner, {
      agentId: agent.id,
      issueKey: issue.key,
      requestId: randomUUID(),
    });
    expect(acquired.work?.skillIndex ?? null).toBeNull();
  });
});

describe('skill stages', () => {
  const ids = {
    implementer: ['pre-pr-gate'],
    reviewer: ['code-review'],
    qa: ['post-deploy-qa'],
    refine: ['grilling'],
    fix: ['own-pr-shepherd'],
  };

  it('maps order kind and repair feedback to a stage', () => {
    expect(skillStageFor('refine', false)).toBe('refine');
    expect(skillStageFor('implement', false)).toBe('implementer');
    expect(skillStageFor('research', false)).toBe('implementer');
    expect(skillStageFor('implement', true)).toBe('fix');
    expect(skillStageFor('review', false)).toBe('reviewer');
    expect(skillStageFor('qa', false)).toBe('qa');
  });

  it('selects ids by stage and lets fix fall back to the implementer', () => {
    expect(skillIdsForStage(ids, 'refine')).toEqual(['grilling']);
    expect(skillIdsForStage(ids, 'fix')).toEqual(['own-pr-shepherd']);
    expect(skillIdsForStage({ ...ids, fix: [] }, 'fix')).toEqual(['pre-pr-gate']);
    const { fix: _fix, refine: _refine, ...legacy } = ids;
    expect(skillIdsForStage(legacy, 'fix')).toEqual(['pre-pr-gate']);
    expect(skillIdsForStage(legacy, 'refine')).toEqual([]);
    expect(skillIdsForStage(ids, 'reviewer')).toEqual(['code-review']);
  });
});
