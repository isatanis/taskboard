import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import pg, { type Pool } from 'pg';

const script = fileURLToPath(new URL('../../../backup/backup.sh', import.meta.url));

/**
 * The URL as libpq environment variables, read by node-pg itself so pg_dump
 * reaches the same database as the app. Keeps the password out of argv.
 */
export function libpqEnv(databaseUrl: string, base: NodeJS.ProcessEnv = process.env) {
  const client = new pg.Client({ connectionString: databaseUrl });
  const env: NodeJS.ProcessEnv = { ...base };
  for (const name of ['DATABASE_URL', 'PGPASSWORD', 'PGSSLMODE', 'PGSSLROOTCERT', 'PGSSLCERT', 'PGSSLKEY', 'PGSERVICE', 'PGHOSTADDR']) {
    delete env[name];
  }
  env.PGHOST = client.host;
  env.PGPORT = String(client.port);
  env.PGUSER = client.user;
  env.PGDATABASE = client.database;
  if (client.password) env.PGPASSWORD = client.password;

  const query = new URLSearchParams(databaseUrl.split('?')[1] ?? '');
  const options = query.get('options');
  if (options) env.PGOPTIONS = options;

  // node-pg's ssl value: false, or TLS that verifies the certificate and host
  // name unless it was told not to.
  const ssl = client.ssl as boolean | { rejectUnauthorized?: boolean; checkServerIdentity?: unknown };
  if (!ssl) {
    env.PGSSLMODE = 'disable';
    return env;
  }
  const tls = ssl === true ? {} : ssl;
  if (tls.rejectUnauthorized === false) env.PGSSLMODE = 'require';
  else env.PGSSLMODE = tls.checkServerIdentity ? 'verify-ca' : 'verify-full';
  const rootCert = query.get('sslrootcert');
  if (rootCert) env.PGSSLROOTCERT = rootCert;
  else if (env.PGSSLMODE === 'verify-full') env.PGSSLROOTCERT = 'system';
  const cert = query.get('sslcert');
  if (cert) env.PGSSLCERT = cert;
  const key = query.get('sslkey');
  if (key) env.PGSSLKEY = key;
  return env;
}

function runBackupScript(label: string, backupDir: string, databaseUrl: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('sh', [script, 'premigrate', label], {
      stdio: 'inherit',
      env: { ...libpqEnv(databaseUrl), BACKUP_DIR: backupDir },
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`backup.sh failed (${signal ?? `exit ${code}`})`));
    });
  });
}

/** Migrations `runMigrations` is about to apply to a database that already has tables. */
export async function pendingMigrations(
  pool: Pick<Pool, 'query'>,
  migrationsFolder = './migrations',
): Promise<number[]> {
  const state = await pool.query<{ has_tables: boolean; has_history: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public') AS has_tables,
            to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS has_history`,
  );
  // An empty database (first boot) has nothing to lose.
  if (!state.rows[0]?.has_tables) return [];

  let lastApplied = 0;
  if (state.rows[0].has_history) {
    const last = await pool.query<{ last: string | null }>(
      'SELECT max(created_at) AS last FROM drizzle.__drizzle_migrations',
    );
    lastApplied = Number(last.rows[0]?.last ?? 0);
  }
  // Same "newer than the last applied one" rule as drizzle's migrator.
  return readMigrationFiles({ migrationsFolder })
    .map((migration) => migration.folderMillis)
    .filter((millis) => millis > lastApplied);
}

export interface PreMigrationBackupOptions {
  pool: Pick<Pool, 'query'>;
  databaseUrl: string;
  backupDir: string;
  allowUnbacked: boolean;
  migrationsFolder?: string;
  runBackup?: typeof runBackupScript;
}

/**
 * Throws when migrations are pending and no verified backup could be written,
 * so the caller does not migrate. Only the local backup volume is involved:
 * an off-site destination can never block a boot.
 */
export async function backupBeforeMigrations({
  pool,
  databaseUrl,
  backupDir,
  allowUnbacked,
  migrationsFolder,
  runBackup = runBackupScript,
}: PreMigrationBackupOptions): Promise<void> {
  const pending = await pendingMigrations(pool, migrationsFolder);
  if (pending.length === 0) return;

  console.log(`Backing up before applying ${pending.length} pending migration(s)`);
  try {
    await runBackup(`to-${pending.at(-1)}`, backupDir, databaseUrl);
  } catch (err) {
    if (!allowUnbacked) {
      throw new Error(
        `REFUSING TO MIGRATE: the pre-migration backup failed, so ${pending.length} pending migration(s) were not applied and the database is unchanged. Fix the cause shown above (usually a full disk), or set BACKUP_ALLOW_UNBACKED_MIGRATION=true to migrate without a backup.`,
        { cause: err },
      );
    }
    console.error(
      'WARNING: the pre-migration backup failed; migrating WITHOUT a backup because BACKUP_ALLOW_UNBACKED_MIGRATION=true',
      err,
    );
  }
}
