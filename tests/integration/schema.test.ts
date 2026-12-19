import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setupTestDb, testDb, closeTestDb } from '../setup/testDb.js';
import {
  agents,
  apiTokens,
  factoryCycles,
  issues,
  projectFactoryProfiles,
  projects,
  skillPacks,
} from '../../src/server/db/schema.js';

describe.skipIf(!process.env.TEST_DATABASE_URL)('schema', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);

  it('defaults on_pr_merged to review and issue_counter to 0', async () => {
    const [p] = await testDb.insert(projects).values({ name: 'Infra', slug: 'infra', keyPrefix: 'IS' }).returning();
    expect(p.onPrMerged).toBe('review');
    expect(p.issueCounter).toBe(0);
    // Managed execution is opt-in: pre-existing shapes stay legacy/v1.
    expect(p.executionMode).toBe('legacy');
    const [issue] = await testDb
      .insert(issues)
      .values({ projectId: p.id, key: 'IS-1', title: 'Task' })
      .returning();
    expect(issue.scopeVersion).toBe(1);
    expect(issue.contextVersion).toBe(1);
    expect(issue.startMode).toBe('autonomous');
  });

  it('inserts a skill pack, project factory profile, and factory cycle', async () => {
    const [p] = await testDb
      .insert(projects)
      .values({ name: 'Factory', slug: 'factory', keyPrefix: 'FC' })
      .returning();
    const [pack] = await testDb
      .insert(skillPacks)
      .values({
        name: 'agent-skills',
        gitUrl: 'https://github.com/isatanis/agent-skills.git',
        pinSha: 'a'.repeat(40),
      })
      .returning();
    const [profile] = await testDb
      .insert(projectFactoryProfiles)
      .values({
        projectId: p.id,
        skillPackId: pack.id,
        skillPinSha: pack.pinSha,
        alwaysOnRulePath: 'skills/agent-onboard/agent-autonomy.md',
        roleSkillIds: {
          implementer: ['pre-pr-gate'],
          reviewer: ['team-pr-review'],
          qa: [],
        },
      })
      .returning();
    expect(profile.cycleCap).toBe(5);
    expect(profile.defaultStartMode).toBe('autonomous');
    expect(profile.requiresIndependentReview).toBe(true);
    expect(profile.autoMerge).toBe(true);

    const [issue] = await testDb
      .insert(issues)
      .values({ projectId: p.id, key: 'FC-1', title: 'Cycle' })
      .returning();
    const [cycle] = await testDb
      .insert(factoryCycles)
      .values({
        sourceIssueId: issue.id,
        scopeVersion: 1,
        cycleNumber: 1,
        state: 'repairing',
      })
      .returning();
    expect(cycle.cycleNumber).toBe(1);
    expect(cycle.deliveryId).toBeNull();

    const [token] = await testDb
      .insert(apiTokens)
      .values({ name: 'factory-agent', tokenHash: 'hash-factory-agent' })
      .returning();
    const [agent] = await testDb
      .insert(agents)
      .values({
        tokenId: token.id,
        displayName: 'Implementer',
        kind: 'runner',
      })
      .returning();
    expect(agent.factoryRole).toBeNull();
    expect(agent.modelProfileRevision).toBe(1);
  });
});
