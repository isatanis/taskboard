import { serve } from '@hono/node-server';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { createDb, runMigrations } from './db/client.js';
import { backupBeforeMigrations } from './db/preMigrationBackup.js';
import { parseEnv } from './env.js';
import { createGitHubAppClient } from './github/client.js';
import { runLegacyBackfill } from './services/legacyBackfill.js';
import { startPushWatcher } from './services/pushWatcher.js';

const env = parseEnv();
const { db, pool } = createDb(env.DATABASE_URL);

try {
  // Unset BACKUP_DIR (local development, tests) skips the backup.
  if (env.BACKUP_DIR !== undefined) {
    await backupBeforeMigrations({
      pool,
      databaseUrl: env.DATABASE_URL,
      backupDir: env.BACKUP_DIR,
      allowUnbacked: env.BACKUP_ALLOW_UNBACKED_MIGRATION === 'true',
    });
  }
  await runMigrations(db);
  await runLegacyBackfill(db);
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

// `../../dist/web` resolves to the built SPA both from the built server
// (`dist/server/index.js`) and from source under tsx (`src/server/index.ts`),
// independent of the process working directory.
const webRoot = fileURLToPath(new URL('../../dist/web', import.meta.url));

const app = createApp({
  db,
  githubClient,
  githubWebhookSecret: env.GITHUB_WEBHOOK_SECRET,
  waitForWorkEnabled: env.TASKBOARD_WAIT_FOR_WORK_ENABLED === 'true',
  sourceCommit: env.SOURCE_COMMIT,
  webRoot,
});

serve({ fetch: app.fetch, port: env.PORT }, (info) => {
  console.log(`taskboard listening on http://localhost:${info.port}`);
});

startPushWatcher(db);
