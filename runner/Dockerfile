# syntax=docker/dockerfile:1
# Sandboxed runner image: the runner and the agent CLIs it spawns.
# Build context is the repository root; see docs/runner.md, "Docker sandbox".
# No secret is ever a build argument or a layer: they arrive at run time in
# the mounted env file and in the home volume.

ARG NODE_IMAGE=node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json ./
# The runner has no runtime dependencies; only the compiler is used here.
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY runner/tsconfig.json runner/
COPY runner/src runner/src
RUN npm run build:runner

FROM ${NODE_IMAGE}
ARG TARGETARCH
ARG GH_VERSION=2.108.0
ARG GH_SHA256_AMD64=09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e
ARG GH_SHA256_ARM64=46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02
# Grok Build, formerly the Cursor CLI: the unified build, which signs in with a
# Cursor account. The npm package @xai-official/grok only knows xAI accounts.
# Checksums: https://x.ai/cli/unified/agent-host-<version>-linux-<arch>.sha256
ARG GROK_VERSION=2.0.25
ARG GROK_SHA256_AMD64=beab55874d800d0c12946f349f2508e83c64cf4773c03f377611dafcf30e6f6f
ARG GROK_SHA256_ARM64=c44083e5302bb9eae96ab6d2a8b6509d26e871dec356832dd3e60c4cbf7f4f0e
# Match the operator so a mode-0600 env file stays readable on Linux.
ARG TB_UID=1000
ARG TB_GID=1000

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    build-essential ca-certificates curl git jq pkg-config procps python3 ripgrep unzip \
  && rm -rf /var/lib/apt/lists/*

# What agents need to verify work in any project: a headless browser with fonts,
# and Postgres server binaries for tb-with-db. The cluster the Debian package
# creates on install is unused.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    chromium fonts-liberation fonts-noto-color-emoji postgresql \
  && rm -rf /var/lib/apt/lists/* /var/lib/postgresql/*/main /etc/postgresql/*/main

RUN set -eu; \
  case "$TARGETARCH" in \
    amd64) sum="$GH_SHA256_AMD64" ;; \
    arm64) sum="$GH_SHA256_ARM64" ;; \
    *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
  esac; \
  curl -fsSL -o /tmp/gh.tar.gz "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${TARGETARCH}.tar.gz"; \
  echo "$sum  /tmp/gh.tar.gz" | sha256sum -c -; \
  mkdir -p /opt/gh; tar -xzf /tmp/gh.tar.gz -C /opt/gh --strip-components=1; \
  rm /tmp/gh.tar.gz

# Installed under /usr/local/bin, not with its installer: that one writes to
# $HOME, which is a volume here and would keep the old version across upgrades.
RUN set -eu; \
  case "$TARGETARCH" in \
    amd64) arch=x86_64 sum="$GROK_SHA256_AMD64" ;; \
    arm64) arch=aarch64 sum="$GROK_SHA256_ARM64" ;; \
    *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
  esac; \
  curl -fsSL --retry 3 -o /usr/local/bin/agent-host "https://x.ai/cli/unified/agent-host-${GROK_VERSION}-linux-${arch}"; \
  echo "$sum  /usr/local/bin/agent-host" | sha256sum -c -; \
  chmod 755 /usr/local/bin/agent-host; \
  for name in grok agent cursor-agent; do ln -s agent-host "/usr/local/bin/$name"; done

# Claude Code's version and integrity hashes come from runner/cli/package-lock.json.
COPY runner/cli/package.json runner/cli/package-lock.json /opt/cli/
RUN cd /opt/cli && npm ci --no-audit --no-fund \
  && ln -s /opt/cli/node_modules/.bin/claude /usr/local/bin/claude \
  && rm -rf /root/.npm

# The pinned versions are the only ones that run: no self-update.
COPY <<'EOF' /etc/claude-code/managed-settings.json
{ "env": { "DISABLE_AUTOUPDATER": "1", "DISABLE_UPDATES": "1" } }
EOF
COPY <<'EOF' /etc/grok/requirements.toml
[cli]
auto_update = false

# Offer only the Cursor sign-in: an xAI sign-in would run on that account's
# own, separate allowance.
[grok_com_config]
force_cursor_sign_in = true

# A daemon shared between runs could outlive the run that started it.
[features]
shared_daemon = false
EOF

# Chromium's own sandbox needs user namespaces or a setuid helper, and the
# container's seccomp profile, cap_drop and no-new-privileges refuse both. The
# container is the boundary instead. Debian's /usr/bin/chromium wrapper reads
# this directory, so every launcher gets the flags. /dev/shm is only 64 MB here.
COPY <<'EOF' /etc/chromium.d/taskboard-sandbox
export CHROMIUM_FLAGS="$CHROMIUM_FLAGS --no-sandbox --disable-dev-shm-usage"
EOF
COPY --chmod=755 runner/tb-with-db.sh /usr/local/bin/tb-with-db
# Point browser tooling at the installed Chromium instead of downloading one.
# TASKBOARD_SANDBOX_TOOLS makes the runner tell agents about these tools.
ENV CHROME_BIN=/usr/bin/chromium \
  PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
  PUPPETEER_SKIP_DOWNLOAD=true \
  PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
  TASKBOARD_SANDBOX_TOOLS=1

# Agents get a minimal environment from the runner (no GH_TOKEN), so git and
# gh read the token from the env file each time they need it.
COPY <<'EOF' /etc/gitconfig
[credential "https://github.com"]
	helper = !/usr/local/bin/tb-git-credential
EOF
COPY --chmod=755 runner/env-value.sh /usr/local/bin/tb-env
COPY --chmod=755 <<'EOF' /usr/local/bin/tb-git-credential
#!/bin/sh
[ "$1" = get ] || exit 0
token=$(tb-env GH_TOKEN)
[ -n "$token" ] && printf 'username=x-access-token\npassword=%s\n' "$token"
EOF
COPY --chmod=755 <<'EOF' /usr/local/bin/gh
#!/bin/sh
token=$(tb-env GH_TOKEN)
[ -n "$token" ] && export GH_TOKEN="$token"
exec /opt/gh/bin/gh "$@"
EOF

# The runner exits at once on a second signal and would orphan its agent, so
# exactly one SIGTERM is forwarded however often the container is signalled.
COPY --chmod=755 <<'EOF' /usr/local/bin/tb-entrypoint
#!/bin/bash
set -u
if [ ! -r /etc/taskboard/runner.env ]; then
  echo "[sandbox] cannot read the env file as uid $(id -u); check its owner and mode" >&2
  exit 1
fi
if [ ! -w /data ] || [ ! -w "$HOME" ]; then
  echo "[sandbox] uid $(id -u) cannot write the volumes; they were created for another user" >&2
  exit 1
fi
for pair in user.name=GIT_USER_NAME user.email=GIT_USER_EMAIL; do
  value=$(tb-env "${pair#*=}")
  [ -n "$value" ] && git config --global "${pair%%=*}" "$value"
done
mkdir -p "$RUNNER_MANAGED_WORKSPACE_ROOT" || exit 1

# Agents can write ~/.gitconfig and hooks in the clones. The runner's own git
# reads neither; agent children do not inherit these variables.
GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_COUNT=2 \
  GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null \
  GIT_CONFIG_KEY_1=core.fsmonitor GIT_CONFIG_VALUE_1=false \
  node /opt/runner/dist-runner/index.js "$@" &
pid=$!
sent=
forward() {
  [ -n "$sent" ] && return
  sent=1
  echo "[sandbox] stop requested; waiting for the runner to drain"
  kill -TERM "$pid" 2>/dev/null
}
trap forward TERM INT
while kill -0 "$pid" 2>/dev/null; do wait "$pid"; done
wait "$pid"
EOF

RUN groupadd -o -g "$TB_GID" runner \
  && useradd -o -u "$TB_UID" -g "$TB_GID" -m -d /home/runner -s /bin/bash runner \
  && install -d -o "$TB_UID" -g "$TB_GID" /data /etc/taskboard

COPY --from=build /src/package.json /opt/runner/
COPY --from=build /src/dist-runner /opt/runner/dist-runner

USER runner
# With TB_UID=1000 the base image's `node` user has the same uid and is found
# first, so HOME would be /home/node, outside the home volume and read-only.
ENV HOME=/home/runner
WORKDIR /opt/runner
ENTRYPOINT ["/usr/local/bin/tb-entrypoint"]
