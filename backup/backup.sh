#!/bin/sh
# Writes one verified backup: backup.sh daily|premigrate [label]
# Connects with the libpq PG* variables only, so no password reaches argv.
# A file only gets its final name after the dump succeeded and was read back
# completely, so every *.dump in BACKUP_DIR is a whole archive.
set -eu
umask 077

dir=${BACKUP_DIR:-/backups}
kind=${1:?usage: backup.sh daily|premigrate [label]}
case $kind in
  daily) keep=${BACKUP_KEEP_DAILY:-14} limit=3600 ;;
  # The app is down while this one runs.
  premigrate) keep=10 limit=600 ;;
  *) echo "backup: unknown kind: $kind" >&2; exit 2 ;;
esac
case $keep in
  '' | *[!0-9]* | 0)
    echo "backup: BACKUP_KEEP_DAILY must be a positive number; using 14" >&2
    keep=14
    ;;
esac

name="$kind-$(date -u +%Y%m%dT%H%M%SZ)${2:+-$2}.dump"
# The app and the backup service share the volume, so PIDs can repeat.
tmp=$(mktemp "$dir/.$name.tmp.XXXXXX")
trap 'rm -f "$tmp"' EXIT
trap 'exit 1' INT TERM

limit=${BACKUP_TIMEOUT_SECONDS:-$limit}
deadline=$(($(date +%s) + limit))
# Runs one step inside what is left of the overall limit.
step() {
  left=$((deadline - $(date +%s)))
  [ "$left" -gt 0 ] || left=1
  timeout "$left" "$@" || {
    rc=$?
    [ "$(date +%s)" -lt "$deadline" ] ||
      echo "backup: TIMED OUT: the $kind backup exceeded ${limit}s during $1" >&2
    exit "$rc"
  }
}

step pg_dump --lock-wait-timeout=60000 -Fc -f "$tmp"
# `pg_restore -l` reads only the table of contents; this reads every data block.
step pg_restore -f /dev/null "$tmp"
sum=$(sha256sum "$tmp")
printf '%s  %s\n' "${sum%% *}" "$name" > "$dir/$name.sha256"
mv "$tmp" "$dir/$name"
sync
echo "backup: wrote $dir/$name ($(wc -c < "$dir/$name") bytes)"

# A restart loop on a failing migration dumps the same data over and over. The
# previous pre-migration dump is dropped only when its whole content equals the
# new one, so those loops never push out dumps that hold different data.
content() {
  # pg_dump wraps the script in \restrict lines with a random key.
  pg_restore -f - "$1" | grep -v '^\\[a-z]*restrict ' | sha256sum
}
if [ "$kind" = premigrate ]; then
  # Only an older name qualifies: two containers booting together would otherwise
  # each delete the other's dump and leave none.
  previous=$(ls -1 "$dir"/premigrate-*.dump | awk -v new="$dir/$name" '$0 < new' | sort | tail -n 1)
  if [ -n "$previous" ] && [ "$(content "$previous")" = "$(content "$dir/$name")" ]; then
    rm -f "$previous" "$previous.sha256"
    echo "backup: removed $previous (same content as the new backup)"
  fi
fi

# Retention runs only after a success and counts files, so a broken backup
# never ages out the last good ones.
ls -1 "$dir/$kind"-*.dump | sort -r | tail -n "+$((keep + 1))" | while IFS= read -r old; do
  rm -f "$old" "$old.sha256"
  echo "backup: removed $old (keeping $keep $kind backups)"
done
# Leftovers of a killed run.
find "$dir" -maxdepth 1 -name '.*.tmp.*' -mmin +1440 -exec rm -f {} +
