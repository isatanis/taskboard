#!/bin/sh
# Unhealthy when no daily backup succeeded in the last 26 hours.
dir=${BACKUP_DIR:-/backups}
if [ -z "$(find "$dir" -maxdepth 1 -name 'daily-*.dump' -mmin -1560)" ]; then
  echo "no daily backup in the last 26 hours"
  exit 1
fi
