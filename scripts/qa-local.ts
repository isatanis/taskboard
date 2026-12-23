/**
 * `npm run qa:local [-- <command…>]`: a disposable copy of the app, with a
 * test owner and seed data, on an empty local database. For QA and manual
 * testing; it is not part of the build or the image.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:os';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { createApp } from '../src/server/app.js';
import { createDb, runMigrations } from '../src/server/db/client.js';
import { trackPendingWork, waitForPendingWork } from '../src/server/lib/pendingWork.js';
import { assertEmptyDatabase, localDatabaseUrl, QaRefusal } from './qa/guard.js';
import { seed } from './qa/seed.js';

const EMAIL = 'qa@example.com';
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

const root = fileURLToPath(new URL('..', import.meta.url));
const command = process.argv.slice(2);

function buildWeb(): void {
  // Always rebuilt: a reused checkout may hold another commit's bundle.
  const vite = fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url));
  const built = spawnSync(process.execPath, [vite, 'build'], { cwd: root, stdio: ['ignore', 2, 2] });
  if (built.status !== 0) throw new Error('vite build failed');
}

function headCommit(): string | undefined {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
  return head.status === 0 ? head.stdout.trim() : undefined;
}

/** Runs the caller's command and resolves with the exit code to pass on. */
function run(env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command[0]!, command.slice(1), { stdio: 'inherit', env });
    const forward = (signal: NodeJS.Signals) => void child.kill(signal);
    for (const signal of SIGNALS) process.on(signal, forward);
    child.on('error', (err) => {
      console.error(`qa:local: ${err.message}`);
      resolve(127);
    });
    child.on('exit', (code, signal) => {
      resolve(code ?? 128 + (signal ? constants.signals[signal] : 0));
    });
  });
}

function untilSignal(): Promise<number> {
  return new Promise((resolve) => {
    for (const signal of SIGNALS) process.once(signal, () => resolve(0));
  });
}

async function main(): Promise<number> {
  // Only the process environment: `.env` may name a real database.
  const databaseUrl = localDatabaseUrl(process.env.DATABASE_URL);
  const { db, pool } = createDb(databaseUrl);
  try {
    await assertEmptyDatabase(pool);
    // Migrations are read relative to the working directory.
    process.chdir(root);
    buildWeb();
    await runMigrations(db);

    // No GitHub client, webhook secret or push watcher, and a push sender
    // that drops everything: the copy calls nobody.
    const app = createApp({
      db,
      sourceCommit: headCommit(),
      webRoot: fileURLToPath(new URL('../dist/web', import.meta.url)),
      pushSender: { send: async () => {} },
    });

    const password = randomBytes(18).toString('base64url');
    const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
      const res = await app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`${path} answered ${res.status}: ${await res.text()}`);
      return res;
    };
    const setup = await post('/api/v1/auth/setup', { email: EMAIL, password });
    const owner = (await setup.json()) as { id: number };
    const cookies = setup.headers.getSetCookie().map((line) => line.split(';')[0]!);
    const csrf = cookies.find((c) => c.startsWith('tb_csrf='))!.slice('tb_csrf='.length);
    const keys = await seed({
      db,
      ownerKey: `user:${owner.id}`,
      createToken: async (name) => {
        const res = await post(
          '/api/v1/settings/api-tokens',
          { name },
          { cookie: cookies.join('; '), 'x-csrf-token': csrf },
        );
        return ((await res.json()) as { id: number }).id;
      },
    });

    let server!: ReturnType<typeof serve>;
    const port = await new Promise<number>((resolve, reject) => {
      server = serve(
        {
          fetch: (request, bindings) => trackPendingWork(app.fetch(request, bindings)),
          port: 0,
          hostname: '127.0.0.1',
        },
        (info) => resolve(info.port),
      );
      server.once('error', reject);
    });

    // `localhost`, not the address: browsers allow the Secure session cookie
    // over plain HTTP there.
    const url = `http://localhost:${port}`;
    try {
      if (command.length === 0) {
        console.log(`qa:local ready\n  URL:      ${url}\n  Email:    ${EMAIL}\n  Password: ${password}`);
        console.log(`  Issues:   ${JSON.stringify(keys)}\nCtrl-C stops it.`);
        return await untilSignal();
      }
      console.error(`qa:local ready at ${url}`);
      return await run({
        ...process.env,
        QA_APP_URL: url,
        QA_EMAIL: EMAIL,
        QA_PASSWORD: password,
      });
    } finally {
      server.close();
      if ('closeAllConnections' in server) server.closeAllConnections();
      await waitForPendingWork();
    }
  } finally {
    await pool.end();
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    const refused = err instanceof QaRefusal;
    console.error(
      refused ? `qa:local refused: ${err.message}` : `qa:local failed: ${String(err)}`,
    );
    process.exit(1);
  },
);
