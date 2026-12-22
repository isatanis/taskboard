import { readMigrationFiles } from 'drizzle-orm/migrator';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  backupBeforeMigrations,
  libpqEnv,
  pendingMigrations,
} from '../../src/server/db/preMigrationBackup.js';

const all = readMigrationFiles({ migrationsFolder: './migrations' }).map((m) => m.folderMillis);
const latest = all.at(-1)!;

function fakePool(hasTables: boolean, lastApplied: number | null) {
  return {
    query: vi.fn(async (sql: string) =>
      sql.includes('has_tables')
        ? { rows: [{ has_tables: hasTables, has_history: lastApplied !== null }] }
        : { rows: [{ last: String(lastApplied) }] },
    ),
  } as never;
}

const options = { databaseUrl: 'postgres://unused', backupDir: '/unused' };

describe('pre-migration backup', () => {
  afterEach(() => vi.restoreAllMocks());

  it('finds pending migrations only in a database that has tables', async () => {
    expect(await pendingMigrations(fakePool(false, null))).toEqual([]);
    expect(await pendingMigrations(fakePool(true, latest))).toEqual([]);
    expect(await pendingMigrations(fakePool(true, all.at(-2)!))).toEqual([latest]);
    expect(await pendingMigrations(fakePool(true, null))).toEqual(all);
  });

  it('runs the backup only when something is pending', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const runBackup = vi.fn(async () => undefined);
    await backupBeforeMigrations({ ...options, pool: fakePool(true, latest), allowUnbacked: false, runBackup });
    expect(runBackup).not.toHaveBeenCalled();
    await backupBeforeMigrations({ ...options, pool: fakePool(true, all.at(-2)!), allowUnbacked: false, runBackup });
    expect(runBackup).toHaveBeenCalledWith(`to-${latest}`, '/unused', 'postgres://unused');
  });

  it('refuses to continue when the backup fails, unless explicitly allowed', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failing = { ...options, pool: fakePool(true, all.at(-2)!), runBackup: async () => { throw new Error('disk full'); } };
    await expect(backupBeforeMigrations({ ...failing, allowUnbacked: false })).rejects.toThrow('REFUSING TO MIGRATE');
    await expect(backupBeforeMigrations({ ...failing, allowUnbacked: true })).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledOnce();
  });
});

describe('libpq environment from DATABASE_URL', () => {
  const env = (url: string) => libpqEnv(url, { PATH: '/bin', DATABASE_URL: url, PGSSLMODE: undefined });

  it('decodes credentials the way node-pg does, including an @ in the password', () => {
    expect(env('postgres://us%40er:p%40ss%3Aw@h.example:6543/my%20db')).toEqual({
      PATH: '/bin',
      PGHOST: 'h.example',
      PGPORT: '6543',
      PGUSER: 'us@er',
      PGPASSWORD: 'p@ss:w',
      PGDATABASE: 'my db',
      PGSSLMODE: 'disable',
    });
    expect(env('postgres://u:p@ss@db:5432/t')).toMatchObject({ PGPASSWORD: 'p@ss', PGHOST: 'db' });
    expect(env('postgres://u:x@[::1]:5433/t')).toMatchObject({ PGHOST: '::1', PGPORT: '5433' });
  });

  it('keeps the SSL behaviour of node-pg', () => {
    const url = 'postgres://u:x@db/t';
    expect(env(`${url}?sslmode=disable`)).toMatchObject({ PGSSLMODE: 'disable' });
    expect(env(`${url}?sslmode=no-verify`)).toMatchObject({ PGSSLMODE: 'require' });
    expect(env(`${url}?sslmode=verify-full`)).toMatchObject({ PGSSLMODE: 'verify-full', PGSSLROOTCERT: 'system' });
    expect(env(`${url}?ssl=true`)).toMatchObject({ PGSSLMODE: 'verify-full', PGSSLROOTCERT: 'system' });
    expect(env(`${url}?sslmode=verify-full&sslrootcert=./package.json`)).toMatchObject({
      PGSSLMODE: 'verify-full',
      PGSSLROOTCERT: './package.json',
    });
  });
});
