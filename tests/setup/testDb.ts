import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { createDb, runMigrations, type Db } from '../../src/server/db/client.js';

const url = process.env.TEST_DATABASE_URL;

let pool: Pool | undefined;

function initTestDb(connectionString: string): Db {
  const created = createDb(connectionString);
  pool = created.pool;
  return created.db;
}

export const testDb: Db = url ? initTestDb(url) : (undefined as unknown as Db);

export async function setupTestDb(): Promise<void> {
  if (!url) {
    console.warn(
      'Skipping integration tests: TEST_DATABASE_URL is not set.',
    );
    return;
  }
  await runMigrations(testDb);
  await truncateAll(testDb);
}

export async function truncateAll(db: Db): Promise<void> {
  const tables = [
    'users',
    'sessions',
    'api_tokens',
    'projects',
    'repositories',
    'project_repositories',
    'issues',
    'issue_attachments',
    'issue_attachment_bytes',
    'issue_links',
    'project_guidance',
    'issue_decisions',
    'issue_repositories',
    'pull_requests',
    'issue_pull_requests',
    'pull_request_merge_observations',
    'pr_merge_rule_receipts',
    'comments',
    'followup_captures',
    'activities',
    'issue_questions',
    'work_receipts',
    'work_events',
    'delivery_artifacts',
    'work_proposals',
    'review_requests',
    'qa_requests',
    'deliveries',
    'agent_runs',
    'work_orders',
    'agents',
    'automations',
    'inbox_states',
    'skill_packs',
    'project_factory_profiles',
    'factory_cycles',
    'push_vapid_keys',
    'push_subscriptions',
    'push_events',
  ];
  await db.execute(
    sql.raw(
      `truncate table ${tables.map((t) => `"${t}"`).join(', ')} restart identity cascade`,
    ),
  );
}

export async function closeTestDb(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = undefined;
  }
}
