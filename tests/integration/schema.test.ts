import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setupTestDb, testDb, closeTestDb } from '../setup/testDb.js';
import { projects, issues } from '../../src/server/db/schema.js';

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
  });
});
