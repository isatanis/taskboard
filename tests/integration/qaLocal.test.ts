import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupTestDb, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import { createDb } from '../../src/server/db/client.js';
import { apiTokens } from '../../src/server/db/schema.js';
import { createIssuesService } from '../../src/server/services/issues.js';
import { assertEmptyDatabase, QaRefusal } from '../../scripts/qa/guard.js';
import { seed } from '../../scripts/qa/seed.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('qa:local', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);

  it('refuses a database that already has tables', async () => {
    const { pool } = createDb(url!);
    await expect(assertEmptyDatabase(pool)).rejects.toThrow(QaRefusal);
    await pool.end();
  });

  it('seeds issues in several states through the services', async () => {
    const res = await createApp({ db: testDb }).request('/api/v1/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'qa@example.com', password: 'correct horse battery staple' }),
    });
    const owner = (await res.json()) as { id: number };

    const keys = await seed({
      db: testDb,
      ownerKey: `user:${owner.id}`,
      createToken: async (name) => {
        const [token] = await testDb
          .insert(apiTokens)
          .values({ name, tokenHash: name })
          .returning();
        return token!.id;
      },
    });

    const issues = createIssuesService(testDb);
    const statuses = Object.fromEntries(
      await Promise.all(
        Object.entries(keys).map(async ([name, key]) => [
          name,
          (await issues.getIssueByKey(key)).status,
        ]),
      ),
    );
    expect(statuses).toEqual({
      delivered: 'review',
      inProgress: 'in_progress',
      blocked: 'blocked',
      done: 'done',
      queued: 'backlog',
      dependent: 'backlog',
      parent: 'backlog',
    });
  });
});
