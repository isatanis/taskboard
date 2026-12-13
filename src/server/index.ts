import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { createDb, runMigrations } from './db/client.js';
import { parseEnv } from './env.js';
import { createGitHubAppClient } from './github/client.js';

const env = parseEnv();
const { db, pool } = createDb(env.DATABASE_URL);

try {
  await runMigrations(db);
} catch (err) {
  console.error('Failed to run database migrations', err);
  await pool.end().catch(() => undefined);
  process.exit(1);
}

const githubClient = createGitHubAppClient(
  env.GITHUB_APP_ID !== undefined && env.GITHUB_APP_PRIVATE_KEY !== undefined
    ? { appId: env.GITHUB_APP_ID, privateKeyPem: env.GITHUB_APP_PRIVATE_KEY }
    : null,
);

const app = createApp({
  db,
  githubClient,
  githubWebhookSecret: env.GITHUB_WEBHOOK_SECRET,
});

serve({ fetch: app.fetch, port: env.PORT }, (info) => {
  console.log(`taskboard listening on http://localhost:${info.port}`);
});
