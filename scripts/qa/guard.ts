import type { Pool } from 'pg';

/** `qa:local` writes a test owner and seed data, so it fails closed on any doubt. */
export class QaRefusal extends Error {}

const LOCAL_HOSTS: Record<string, string> = {
  localhost: '127.0.0.1',
  '127.0.0.1': '127.0.0.1',
  '[::1]': '[::1]',
};

/**
 * The URL to connect with, rebuilt from the parts that were checked. A query
 * string is refused because `?host=` overrides the host the URL names.
 */
export function localDatabaseUrl(raw: string | undefined): string {
  if (!raw) throw new QaRefusal('DATABASE_URL is not set');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new QaRefusal('DATABASE_URL is not a URL');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new QaRefusal('DATABASE_URL is not a postgres URL');
  }
  if (!Object.hasOwn(LOCAL_HOSTS, url.hostname)) {
    throw new QaRefusal('DATABASE_URL does not point at localhost');
  }
  if (url.search !== '' || url.hash !== '') {
    throw new QaRefusal('DATABASE_URL must not carry query parameters');
  }
  if (url.pathname.length < 2) throw new QaRefusal('DATABASE_URL names no database');
  url.hostname = LOCAL_HOSTS[url.hostname]!;
  return url.toString();
}

/**
 * A tunnel makes a remote database look local, so it must also hold nothing:
 * not one table or view outside the system schemas.
 */
export async function assertEmptyDatabase(pool: Pool): Promise<void> {
  const found = await pool.query(
    `select 1 from pg_catalog.pg_class c
       join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r', 'p', 'v', 'm', 'f')
        and n.nspname <> 'information_schema' and n.nspname not like 'pg\\_%'
      limit 1`,
  );
  if (found.rows.length > 0) {
    throw new QaRefusal('the database is not empty; give qa:local a new throwaway database');
  }
}
