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
    expect(issues).toBeDefined();
  });
});
