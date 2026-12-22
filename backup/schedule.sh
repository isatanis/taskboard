#!/bin/sh
# Takes a daily backup whenever the newest one is 24 hours old, including right
# after the first start. A failure is retried on the next tick, and
# healthcheck.sh notices when the newest backup gets too old.
set -u
dir=${BACKUP_DIR:-/backups}
trap 'exit 0' INT TERM

while :; do
  # A database with no tables has nothing to save, and dumping it would count
  # as today's backup (and, after a lost volume, age out the good ones).
  if [ "$(psql -X -tAc "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'")" = 0 ]; then
    sleep 10 &
    wait $!
    continue
  fi
  if [ -z "$(find "$dir" -maxdepth 1 -name 'daily-*.dump' -mmin -1440)" ]; then
    "$(dirname "$0")/backup.sh" daily ||
      echo "backup: DAILY BACKUP FAILED; retrying in ${BACKUP_CHECK_SECONDS:-300}s" >&2
  fi
  sleep "${BACKUP_CHECK_SECONDS:-300}" &
  wait $!
done
