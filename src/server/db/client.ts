import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import * as schema from './schema.js';

export type Db = NodePgDatabase<typeof schema>;

export function createDb(url: string): { db: Db; pool: Pool } {
  const pool = new Pool({ connectionString: url });
  const db = drizzle(pool, { schema });
  return { db, pool };
}

export async function runMigrations(db: Db): Promise<void> {
  await migrate(db, { migrationsFolder: './migrations' });
}

export function isUniqueViolation(err: unknown): boolean {
  const carrier = (err as { code?: unknown; cause?: { code?: unknown } }) ?? {};
  return carrier.code === '23505' || carrier.cause?.code === '23505';
}
