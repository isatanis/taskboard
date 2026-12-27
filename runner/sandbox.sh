#!/usr/bin/env bash
# Sandboxed runners in Docker, one per name (docs/runner.md, "Docker sandbox").
#
#   runner/sandbox.sh start|stop|status|logs|reset <name>
#   runner/sandbox.sh login <name> claude|cursor
#   runner/sandbox.sh shell <name>
#
# <name> uses runner.<name>.env in the repository root, or in TB_ENV_DIR.
set -euo pipefail

dir=$(cd "$(dirname "$0")" && pwd)
usage() { sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 1; }
die() { echo "$*" >&2; exit 1; }
command=${1:-}
name=${2:-}
[[ $name =~ ^[a-z0-9][a-z0-9_-]*$ ]] || usage

# One exported file path would silently give every instance the same token,
# agent id and logins, so only the directory can be chosen.
[ -z "${TB_ENV_FILE:-}" ] ||
  die "unset TB_ENV_FILE: each instance has its own file. Use TB_ENV_DIR for the directory holding runner.$name.env"
export TB_NAME=$name
env_dir=${TB_ENV_DIR:-$(dirname "$dir")}
[[ $env_dir == /* ]] || env_dir=$PWD/$env_dir
export TB_ENV_FILE=$env_dir/runner.$name.env

# Container limits may live in the env file. A non-blank process variable wins,
# as it does for the runner's own keys.
if [ -f "$TB_ENV_FILE" ] && [ -r "$TB_ENV_FILE" ]; then
  for key in TB_MEMORY TB_CPUS TB_PIDS TB_TMP_SIZE TB_STOP_GRACE TB_BRIDGE; do
    [ -z "${!key:-}" ] || continue
    value=$(sh "$dir/env-value.sh" "$key" "$TB_ENV_FILE")
    [ -z "$value" ] || export "$key=$value"
  done
fi

file_stat() {
  stat -L -c '%u %g %a' "$1" 2>/dev/null || stat -L -f '%u %g %Lp' "$1"
}

# The container runs as the operator, or under root as the invoking user or the
# env file's owner. Refuse here when that user cannot read the file.
TB_UID=$(id -u)
TB_GID=$(id -g)
owner= group= mode=
[ ! -f "$TB_ENV_FILE" ] || read -r owner group mode < <(file_stat "$TB_ENV_FILE")
if [ "$TB_UID" = 0 ]; then
  if [ "${SUDO_UID:-0}" != 0 ]; then
    TB_UID=$SUDO_UID
    TB_GID=${SUDO_GID:-$SUDO_UID}
  elif [ "${owner:-0}" != 0 ]; then
    TB_UID=$owner
    TB_GID=$group
    # `chown 1000 file` leaves the group at root's.
    [ "$TB_GID" != 0 ] || TB_GID=$owner
  else
    TB_UID=1000
    TB_GID=1000
  fi
fi
export TB_UID TB_GID

require_env_file() {
  [ -f "$TB_ENV_FILE" ] || die "$TB_ENV_FILE not found (copy runner.env.example)"
  local bits=$((8#$mode))
  if [ "$owner" = "$TB_UID" ]; then bits=$((bits & 0400))
  elif [ "$group" = "$TB_GID" ]; then bits=$((bits & 040))
  else bits=$((bits & 04))
  fi
  [ "$bits" != 0 ] ||
    die "the container runs as uid $TB_UID, which cannot read $TB_ENV_FILE. Fix with: chown $TB_UID:$TB_GID $TB_ENV_FILE && chmod 600 $TB_ENV_FILE"
}

# -p beats COMPOSE_PROJECT_NAME, which would otherwise merge instances and
# their logins. --env-file keeps a stray runner/.env out of the interpolation.
project=${TB_PROJECT_PREFIX:-tb-runner}-$name
compose() { docker compose -p "$project" --env-file /dev/null -f "$dir/compose.yaml" "$@"; }

container_state() {
  local id
  id=$(compose ps -a -q runner | head -n 1)
  [ -n "$id" ] || return 0
  docker inspect -f '{{.State.Status}} {{.RestartCount}}' "$id"
}

# `up -d` succeeds as soon as the container is created. A runner that rejects
# its configuration exits at once and is restarted for ever.
check_started() {
  local before after
  before=$(container_state)
  sleep "${TB_START_CHECK_SECONDS:-10}"
  after=$(container_state)
  [[ $after == running\ * && $after == "$before" ]] && return
  echo "$name: the runner did not stay up (state and restart count: ${after:-no container}). Last log lines:" >&2
  compose logs --tail 20 >&2
  compose stop >&2
  die "$name: stopped. Fix the cause and run start again."
}

case $command in
  start)
    require_env_file
    compose up -d --build
    check_started
    echo "$name: the runner process is up; check 'logs $name' for its connection to Taskboard"
    ;;
  stop)
    echo "$name: waiting for the current run to finish (up to ${TB_STOP_GRACE:-35m})"
    compose stop
    ;;
  status)
    compose ps -a
    compose logs --tail 1
    ;;
  logs) compose logs -f --tail 100 ;;
  reset)
    echo "$name: removing the container, network, logins, workspaces and unpushed work"
    compose down --volumes
    ;;
  login)
    require_env_file
    case ${3:-} in
      claude) compose run --rm --build --entrypoint claude runner auth login ;;
      # Grok Build, formerly the Cursor CLI, signed in with a Cursor account.
      cursor|grok) compose run --rm --build --entrypoint grok runner login --device-auth ;;
      *) usage ;;
    esac
    ;;
  shell)
    require_env_file
    compose run --rm --build --entrypoint bash runner
    ;;
  *) usage ;;
esac
