import { serve } from '@hono/node-server';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { createDb, runMigrations } from './db/client.js';
import { parseEnv } from './env.js';
import { trackPendingWork, waitForPendingWork } from './lib/pendingWork.js';
import { createGitHubAppClient } from './github/client.js';
import { runLegacyBackfill } from './services/legacyBackfill.js';
import {
  stopFactoryMergeBackground,
  waitForFactoryMergeIdle,
} from './services/factoryMerge.js';
import { startAttachmentDraftCleanup } from './services/attachmentCleanup.js';
import { startPushWatcher } from './services/pushWatcher.js';
import { releaseWaitForWorkWaits } from './services/workQueue.js';
import { installGracefulShutdown } from './shutdown.js';
import { stopAllChangeHubs } from './services/changeHints.js';

const env = parseEnv();
const { db, pool } = createDb(env.DATABASE_URL);

try {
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
  databaseUrl: env.DATABASE_URL,
});

const server = serve(
  {
    // Tracked so shutdown outlasts a handler whose client has hung up.
    fetch: (request, bindings) => trackPendingWork(app.fetch(request, bindings)),
    port: env.PORT,
  },
  (info) => {
    console.log(`taskboard listening on http://localhost:${info.port}`);
  },
);

const pushWatcher = startPushWatcher(db);
const attachmentCleanup = startAttachmentDraftCleanup(db);

let pushWatcherStopped: Promise<void> | undefined;
let attachmentCleanupStopped: Promise<void> | undefined;
let changeHubsStopped: Promise<void> | undefined;

installGracefulShutdown({
  server,
  onDrainStart: () => {
    releaseWaitForWorkWaits();
    stopFactoryMergeBackground();
    pushWatcherStopped = pushWatcher.stop();
    attachmentCleanupStopped = attachmentCleanup.stop();
    changeHubsStopped = stopAllChangeHubs();
  },
  waitForBackground: async () => {
    await Promise.all([
      pushWatcherStopped ?? Promise.resolve(),
      attachmentCleanupStopped ?? Promise.resolve(),
      changeHubsStopped ?? Promise.resolve(),
      waitForFactoryMergeIdle(),
      waitForPendingWork(),
    ]);
  },
  closePool: () => pool.end(),
});
