# syntax=docker/dockerfile:1

# The Alpine release is pinned here and in backup/Dockerfile, so the pg_dump
# copied from the postgres image matches its libraries.

FROM node:22-alpine3.25 AS deps
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-alpine3.25 AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build \
  && npm prune --omit=dev

FROM node:22-alpine3.25 AS runtime
WORKDIR /app
ENV NODE_ENV=production \
  PORT=8787
# pg_dump for the pre-migration backup, with its libpq, copied from the Postgres
# image because its major must match the server and Alpine only packages newer
# ones. `pg_restore --version` fails the build if a shared library is missing.
# /backups is owned by `node` so a fresh volume is writable without root.
COPY --from=postgres:16-alpine3.25 /usr/local/bin/pg_dump /usr/local/bin/pg_restore /usr/local/bin/
COPY --from=postgres:16-alpine3.25 /usr/local/lib/libpq.so.5 /usr/local/lib/
RUN apk add --no-cache krb5-libs libldap lz4-libs zstd-libs zlib \
  && pg_dump --version && pg_restore --version \
  && mkdir -m 700 /backups \
  && chown node:node /backups
COPY package.json package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
COPY backup/*.sh ./backup/
USER node
EXPOSE 8787
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-8787}/healthz" || exit 1
CMD ["node", "dist/server/index.js"]
