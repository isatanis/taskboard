#!/bin/sh
# restore.sh verify [file]  restore into a scratch database, check it, drop it
# restore.sh apply <file>   replace the live database; the old one is renamed
# Without a file, `verify` uses the newest backup in BACKUP_DIR.
set -eu
dir=${BACKUP_DIR:-/backups}
mode=${1:-}
file=${2:-}
live=${PGDATABASE:?PGDATABASE is not set}
case $mode in
  verify) [ -n "$file" ] || file=$(ls -1t "$dir"/*.dump | head -n 1) ;;
  apply) [ -n "$file" ] || { echo "usage: restore.sh apply <file>" >&2; exit 2; } ;;
  *) echo "usage: restore.sh verify [file] | apply <file>" >&2; exit 2 ;;
esac

fail() {
  echo "restore: FAILED: $*" >&2
  exit 1
}

[ -s "$file" ] || fail "$file is missing or empty"
if [ -f "$file.sha256" ]; then
  sum=$(sha256sum "$file")
  [ "${sum%% *}" = "$(cut -d ' ' -f 1 "$file.sha256")" ] || fail "checksum mismatch for $file"
else
  echo "restore: no checksum file for $file; relying on the archive read"
fi
pg_restore -f /dev/null "$file" || fail "$file is not a complete pg_dump custom archive"

target="restore_$(date -u +%Y%m%d%H%M%S)_$$"
createdb -T template0 "$target"
trap 'dropdb --if-exists --force "$target"' EXIT
trap 'exit 1' HUP INT TERM
pg_restore --exit-on-error --single-transaction --no-owner --no-privileges -d "$target" "$file" ||
  fail "pg_restore could not load $file"

# Migration history must be there, and no identity sequence may be behind its
# column, or the next insert would collide.
psql -X -q -v ON_ERROR_STOP=1 -d "$target" <<'SQL' || fail "the restored database did not pass the checks"
DO $$
DECLARE
  col record;
  highest bigint;
  seq_last bigint;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM drizzle.__drizzle_migrations) THEN
    RAISE EXCEPTION 'migration history is empty';
  END IF;
  FOR col IN
    SELECT table_name, column_name,
           pg_get_serial_sequence(format('public.%I', table_name), column_name) AS seq
    FROM information_schema.columns
    WHERE table_schema = 'public' AND is_identity = 'YES'
  LOOP
    EXECUTE format('SELECT max(%I) FROM public.%I', col.column_name, col.table_name) INTO highest;
    EXECUTE format('SELECT CASE WHEN is_called THEN last_value ELSE last_value - 1 END FROM %s', col.seq)
      INTO seq_last;
    IF highest > seq_last THEN
      RAISE EXCEPTION 'sequence % is behind %.%', col.seq, col.table_name, col.column_name;
    END IF;
  END LOOP;
END $$;
\echo restore: applied migrations and row counts per table
SELECT 'drizzle.__drizzle_migrations' AS table_name, count(*) AS rows FROM drizzle.__drizzle_migrations
UNION ALL
SELECT table_name,
       (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM public.%I', table_name), false, true, '')))[1]::text::bigint
FROM information_schema.tables
WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
ORDER BY 1;
SQL

if [ "$mode" = verify ]; then
  echo "restore: verify OK: $file"
  exit 0
fi

previous="${live}_before_$target"
exists=$(echo "SELECT 1 FROM pg_database WHERE datname = :'live'" |
  psql -X -q -t -A -v ON_ERROR_STOP=1 -v live="$live" -d postgres)
reopen() {
  echo 'ALTER DATABASE :"live" WITH ALLOW_CONNECTIONS true' | psql -X -q -v live="$live" -d postgres
}
if [ -n "$exists" ]; then
  # Any exit from here on must not leave the live database closed.
  trap 'reopen; dropdb --if-exists --force "$target"' EXIT
  # Refuse new connections first so the app cannot reconnect mid-swap. The two
  # renames commit together.
  psql -X -q -v ON_ERROR_STOP=1 -v live="$live" -d postgres >/dev/null <<'SQL'
ALTER DATABASE :"live" WITH ALLOW_CONNECTIONS false;
SELECT pg_terminate_backend(pid, 10000) FROM pg_stat_activity WHERE datname = :'live';
SQL
  if ! psql -X -q -1 -v ON_ERROR_STOP=1 -v live="$live" -v target="$target" -v previous="$previous" -d postgres <<'SQL'
ALTER DATABASE :"live" RENAME TO :"previous";
ALTER DATABASE :"target" RENAME TO :"live";
SQL
  then
    fail "could not swap the databases; $live is unchanged"
  fi
else
  previous=
  echo 'ALTER DATABASE :"target" RENAME TO :"live"' |
    psql -X -q -v ON_ERROR_STOP=1 -v live="$live" -v target="$target" -d postgres
fi
trap - EXIT
# The app connects to $live by name, so the old copy can be left open for reading.
[ -z "$previous" ] || echo 'ALTER DATABASE :"previous" WITH ALLOW_CONNECTIONS true' |
  psql -X -q -v previous="$previous" -d postgres
echo "restore: $live now holds $file"
[ -z "$previous" ] || echo "restore: the previous database is kept as $previous (drop it with: dropdb $previous)"
echo "restore: restart the app so it reconnects and applies any newer migrations"
