#!/bin/bash
# tb-with-db <command…>: run a command against a throwaway Postgres cluster that
# exists only as long as the command. The sandbox image installs it on PATH.
set -u

[ $# -gt 0 ] || { echo "usage: tb-with-db <command> [args…]" >&2; exit 2; }
bin=$(printf '%s\n' /usr/lib/postgresql/*/bin | sort -V | tail -n 1)
[ -x "$bin/pg_ctl" ] || { echo "tb-with-db: no Postgres server binaries" >&2; exit 1; }

# /tmp rather than TMPDIR: it is the sandbox's tmpfs, and nothing durable or
# shared between runs should hold a cluster.
dir=$(mktemp -d /tmp/tb-db.XXXXXX) || exit 1

stop_cluster() {
  "$bin/pg_ctl" -D "$dir/data" -m immediate -w stop >/dev/null 2>&1
  rm -rf "$dir"
}
trap stop_cluster EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# A SIGKILL, such as the runner's run timeout, skips the traps, and the server
# runs in its own session, so it would survive. This watcher does not. It is
# forked twice so that it is no descendant of this script: a timeout that kills
# the whole process tree would otherwise take it too.
(setsid bash -c '
  # State and start time of the script. The start time tells a reused pid apart,
  # and a zombie is already dead.
  look() {
    local stat
    read -r stat 2>/dev/null <"/proc/$1/stat" || return 1
    set -- ${stat##*) }
    [ "$1" != Z ] && seen=${20}
  }
  look "$1" && started=$seen
  while look "$1" && [ "$seen" = "${started-}" ]; do sleep 1; done
  [ -d "$2" ] || exit 0
  "$3/pg_ctl" -D "$2/data" -m immediate -w stop
  # An initdb or a server that is still starting has no pid file to stop by.
  # Anchored to the server binaries: others, such as an editor or a pager, may
  # name the directory too. pg_ctl starts the server through a shell.
  pkill -KILL -f "^(/bin/sh -c exec \")?$3/[a-z_]+\"? .*$2/data"
  until rm -rf "$2"; do sleep 1; done
' tb-with-db-watch $$ "$dir" "$bin" </dev/null >/dev/null 2>&1 &)

if ! "$bin/initdb" -D "$dir/data" -U postgres --auth=trust --encoding=UTF8 --locale=C.UTF-8 \
  --no-sync >"$dir/initdb.log" 2>&1; then
  cat "$dir/initdb.log" >&2
  exit 1
fi

# Nothing here needs to survive a crash, and /dev/shm in a container is small.
cat >>"$dir/data/postgresql.conf" <<'CONF'
listen_addresses = '127.0.0.1'
unix_socket_directories = ''
fsync = off
synchronous_commit = off
full_page_writes = off
shared_buffers = 32MB
dynamic_shared_memory_type = mmap
min_wal_size = 32MB
max_wal_size = 128MB
CONF

# The port can be taken, for example by another cluster; the server then fails
# to start, so try another.
port=
for _ in $(seq 20); do
  candidate=$((${TB_DB_PORT_BASE:-15000} + RANDOM % ${TB_DB_PORT_SPAN:-15000}))
  if "$bin/pg_ctl" -D "$dir/data" -l "$dir/postgres.log" -o "-p $candidate" -w start >/dev/null 2>&1; then
    port=$candidate
    break
  fi
done
if [ -z "$port" ] || ! "$bin/createdb" -h 127.0.0.1 -p "$port" -U postgres tb_test; then
  echo "tb-with-db: Postgres did not start" >&2
  tail -n 20 "$dir/postgres.log" >&2
  exit 1
fi

# Trust authentication ignores the password; some clients insist on one.
export DATABASE_URL="postgres://postgres:postgres@127.0.0.1:$port/tb_test"
export TEST_DATABASE_URL="$DATABASE_URL"

# In the background so a signal to this script reaches the command at once. The
# subshell undoes bash's ignoring of SIGINT and SIGQUIT for background jobs.
(trap - INT QUIT; exec "$@") <&0 &
child=$!
forward() {
  trap '' HUP INT TERM
  kill -s "$1" "$child" 2>/dev/null
  while kill -0 "$child" 2>/dev/null; do wait "$child"; done
  exit "$2"
}
trap 'forward HUP 129' HUP
trap 'forward INT 130' INT
trap 'forward TERM 143' TERM
wait "$child"
