import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { createDb, runMigrations } from './db/client.js';
import { parseEnv } from './env.js';

const env = parseEnv();
const { db, pool } = createDb(env.DATABASE_URL);

try {
  await runMigrations(db);
} catch (err) {
  console.error('Failed to run database migrations', err);
  await pool.end().catch(() => undefined);
  process.exit(1);
}

const app = createApp({ db });

serve({ fetch: app.fetch, port: env.PORT }, (info) => {
  console.log(`taskboard listening on http://localhost:${info.port}`);
});
