#!/usr/bin/env bash
# Sandboxed runners in Docker, one per name (docs/runner.md, "Docker sandbox").
#
#   runner/sandbox.sh start|stop|status|logs <name>
#   runner/sandbox.sh login <name> claude|grok
#   runner/sandbox.sh shell <name>
#
# <name> uses runner.<name>.env in the repository root (or TB_ENV_FILE).
set -euo pipefail

dir=$(cd "$(dirname "$0")" && pwd)
usage() { sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 1; }
command=${1:-}
name=${2:-}
[[ $name =~ ^[a-z0-9][a-z0-9_-]*$ ]] || usage

export TB_NAME=$name
export TB_ENV_FILE=${TB_ENV_FILE:-$(dirname "$dir")/runner.$name.env}
[[ $TB_ENV_FILE == /* ]] || TB_ENV_FILE=$PWD/$TB_ENV_FILE
case $command in
  start | login | shell)
    [ -f "$TB_ENV_FILE" ] || { echo "$TB_ENV_FILE not found (copy runner.env.example)" >&2; exit 1; }
    ;;
esac

TB_UID=$(id -u)
TB_GID=$(id -g)
if [ "$TB_UID" = 0 ]; then
  TB_UID=${SUDO_UID:-1000}
  TB_GID=${SUDO_GID:-1000}
fi
export TB_UID TB_GID

# Container limits may live in the same env file; only these keys are read.
if [ -f "$TB_ENV_FILE" ]; then
  while IFS='=' read -r key value; do
    export "$key=${value%%[[:space:]#]*}"
  done < <(grep -E '^TB_(MEMORY|CPUS|PIDS|TMP_SIZE|STOP_GRACE)=' "$TB_ENV_FILE" || true)
fi

compose() { docker compose -f "$dir/compose.yaml" "$@"; }

case $command in
  start) compose up -d --build ;;
  stop)
    echo "$name: waiting for the current run to finish (up to ${TB_STOP_GRACE:-35m})"
    compose stop
    ;;
  status)
    compose ps -a
    compose logs --tail 1
    ;;
  logs) compose logs -f --tail 100 ;;
  login)
    case ${3:-} in
      claude) compose run --rm --build --entrypoint claude runner auth login ;;
      grok) compose run --rm --build --entrypoint grok runner login --device-auth ;;
      *) usage ;;
    esac
    ;;
  shell) compose run --rm --build --entrypoint bash runner ;;
  *) usage ;;
esac
