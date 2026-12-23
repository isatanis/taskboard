# Development

Setup for a local API and Vite app is in [Getting started](getting-started.md). This page is the command reference for people changing the code. [AGENTS.md](../AGENTS.md) is the canonical contributor and agent guide; [Contributing](../CONTRIBUTING.md) is the pull-request checklist.

## Commands

Prerequisite: Node.js 22 or newer. For a local server outside Compose, copy `.env.example` to `.env` and set `SESSION_SECRET` and `DATABASE_URL`. For the runner, copy `runner.env.example` to `runner.env`; `npm run runner` does not read `.env`.

| Task | Command |
|---|---|
| Dev API server (watch, port 8787) | `npm run dev:server` |
| Dev web app (Vite; proxies `/api`, `/mcp`, `/webhooks`, `/healthz` to 8787) | `npm run dev:web` |
| Build (`dist/web` and `dist/server`) | `npm run build` |
| PWA assets (`public/` → `dist/web`) | copied by `vite build`; `src/web/pwa.ts` registers `/sw.js` only in production |
| Build runner (`dist-runner/`) | `npm run build:runner` |
| Start built server | `npm start` |
| Agent runner (reads `runner.env`; `-- --once` for one cycle) | `npm run runner` |
| Disposable [QA copy](#local-qa-copy) on an empty local database | `npm run qa:local -- <command>` |
| Typecheck (server, web, and runner tsconfigs) | `npm run typecheck` |
| Tests | `npm test` |
| One test file | `npx vitest run tests/unit/prLink.test.ts` |
| New migration | `npm run db:generate` |
| Apply migrations manually | `npm run db:migrate` |
| Full stack (app and Postgres) | `docker compose up --build` |
| Health check | `curl localhost:8787/healthz` |

`npm start` must be run from the repository root so `./migrations` resolves. See [Getting started](getting-started.md#build-and-start).

## Tests

Unit tests in `tests/unit/` do not need Postgres. Integration tests in `tests/integration/` do. They build the app with `createApp` and call `app.request(...)`. Runner logic is covered infrastructure-free in `tests/unit/runner*.test.ts` (fake client/spawner and fake HTTP transport) plus `tests/integration/runner.test.ts`, which drives the runner against the real MCP endpoint in-process. Runner usage: [Agent runner](runner.md).

Integration tests **silently skip** when `TEST_DATABASE_URL` is unset (one warning line). A green `npm test` without that variable says nothing about routes, services, auth, MCP, or webhooks. Do not report integration tests as passing unless you set it.

```bash
docker compose -f docker-compose.test.yml up -d
TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test npm test
```

`docker-compose.test.yml` publishes Postgres on `127.0.0.1:5433` with user `test`, password `test`, and database `taskboard_test`. It is the test database only.

Integration files share that database, truncate it between tests, and run serially. Run `npm run typecheck` and `npm test` before considering a change done, and use the command above whenever the change touches routes, services, auth, MCP, or webhooks.

## Local QA copy

`npm run qa:local` starts a throwaway copy of this checkout for QA or manual testing. It is how [post-deploy QA](architecture.md#post-deploy-qa) tests anything behind sign-in without touching production.

It builds the web app, applies the migrations to `DATABASE_URL`, creates the owner `qa@example.com` with a random password through the normal setup route, seeds a `Demo` project (`DEMO-…` issues in review, in progress, blocked, done and backlog, a dependency, sub-issues, Markdown comments, and one delivered and reviewed work item), and serves on a free port on `127.0.0.1`.

```bash
tb-with-db npm run qa:local -- <command>   # sandbox image: throwaway Postgres included
DATABASE_URL=postgres://user:password@localhost:5432/qa_empty npm run qa:local
```

With a command, it runs it with `QA_APP_URL`, `QA_EMAIL` and `QA_PASSWORD` set, then stops the app and exits with the command's exit code. Without one, it prints the URL and sign-in details and serves until Ctrl-C.

It reads `DATABASE_URL` from the environment only, never `.env`, and refuses unless the URL names `localhost`, `127.0.0.1` or `[::1]` without query parameters and the database has no tables or views at all. Each run therefore needs a new database. The copy has no GitHub App, webhook secret or push delivery, so it calls nobody. `scripts/` is not part of `npm run build` or the image.

## Continuous integration

[`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs on pull requests only, with a read-only token and no secrets; actions are pinned to commit SHAs. It runs `npm run typecheck`, both builds, and the full test suite in four `vitest --shard` jobs, each with its own Postgres 16 service. The `ci` job fails unless all of those succeeded, so it is the one check to require in branch protection. A new push to a pull request cancels the run it supersedes. A pull request with merge conflicts gets no run until the conflict is resolved.

The workflow sets `TEST_DATABASE_REQUIRED=true`, which makes vitest refuse to start without `TEST_DATABASE_URL` instead of skipping the integration tests. With `CI=true` the test and hook timeouts are 30 seconds. To reproduce one shard:

```bash
TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test npm test -- --shard=1/4
```

## Migrations

`src/server/db/schema.ts` is the schema source. After a schema change:

```bash
npm run db:generate
```

Commit the generated SQL and `migrations/meta/` snapshot in the same change. Do not hand-edit generated migrations or snapshots. The server runs migrations on boot (`runMigrations`), so a missing migration fails startup.

## See also

- [Getting started](getting-started.md)
- [Architecture](architecture.md)
- [Configuration](configuration.md)
- [Contributing](../CONTRIBUTING.md)
