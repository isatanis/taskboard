# AGENTS.md

Canonical instructions for AI coding agents working in this repo. Keep this
file the single source of truth: `CLAUDE.md`, `GEMINI.md`, and
`.github/muse-instructions.md` are thin shims that point here — update
guidance here, not in the shims, and do not copy it into them.

For end-user setup (MCP client config, Coolify deployment runbook) see
`README.md`; this file covers how to work on the codebase.

## Project overview

Taskboard is a self-hosted issue tracker that also exposes a remote MCP
server over HTTP, so AI agents can claim, comment on, and complete issues.

- Projects own an immutable `keyPrefix` (2–5 uppercase letters); issues get
  sequential keys like `IS-12` from the project's counter.
- Issues link to repositories and to GitHub pull requests. A GitHub App
  webhook links PRs that mention an issue key and applies the project's
  `onPrMerged` rule (`none` | `review` | `done`) when a PR merges.
- Auth: email/password (argon2) with session cookies, double-submit CSRF,
  and personal API tokens (`tb_…`, hashed at rest) for MCP access.

Stack: Node ≥ 22, strict TypeScript (ESM), Hono server, React 19 + Vite SPA,
PostgreSQL via Drizzle ORM + `pg`, Zod contracts, Octokit (GitHub App).
No CSS framework and no client state library — keep it that way unless a
change explicitly calls for one.

## Repo layout

- `src/server/` — Hono app. `index.ts` entrypoint (env → DB → migrations →
  serve), `app.ts` `createApp(deps)` factory and route mounting.
  - `routes/` thin HTTP handlers (`createXRoutes`), `services/` business
    logic (`createXService(db, deps?)`), `auth/`, `db/` (schema + client),
    `github/`, `mcp/` (MCP server + tools), `lib/` (errors, PR-key parsing).
- `src/shared/contracts.ts` — **the** place for Zod request/response and MCP
  input schemas shared by web, server, and MCP. Append new sections there;
  do not create per-route schema files. Keep this module runtime-agnostic
  (no Node/DOM APIs): the server tsconfig includes `src/shared` explicitly
  and the web bundle reaches it through imports.
- `src/web/` — React SPA. `pages/`, `components/`, `api/client.ts`
  (`api<T>()` fetch wrapper), single `styles.css`.
- `tests/unit/` — infrastructure-free tests; `tests/integration/` — HTTP /
  service tests against a real Postgres (`tests/setup/testDb.ts`).
- `migrations/` — Drizzle-generated SQL + meta snapshots. Committed.
- `docs/superpowers/specs|plans/` — historical design records. Treat as an
  archive, not living documentation.

## Commands

Prerequisite: Node ≥ 22. Local env: `cp .env.example .env` and set
`SESSION_SECRET` and `DATABASE_URL` (or use Compose).

| Task | Command |
|---|---|
| Dev API server (watch, port 8787) | `npm run dev:server` |
| Dev web app (Vite; proxies `/api`, `/mcp`, `/webhooks`, `/healthz` to 8787) | `npm run dev:web` |
| Build (`dist/web` + `dist/server`) | `npm run build` |
| Start built server | `npm start` |
| Typecheck (both tsconfigs) | `npm run typecheck` |
| Tests | `npm test` |
| One test file | `npx vitest run tests/unit/prLink.test.ts` |
| New migration | `npm run db:generate` |
| Apply migrations manually | `npm run db:migrate` |
| Full stack (app + Postgres) | `docker compose up --build` |
| Health check | `curl localhost:8787/healthz` |

Test database (required for integration tests):

```bash
docker compose -f docker-compose.test.yml up -d
TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test npm test
```

Gotchas:

- Integration tests **silently skip** when `TEST_DATABASE_URL` is unset
  (one warning line). A green run without it proves nothing about
  integration paths — always run the command above when touching
  routes, services, auth, MCP, or webhooks.
- In dev, the API server does not serve the SPA; use Vite. The built server
  serves `dist/web` and resolves that path from `import.meta.url`, but
  migrations are read from `./migrations` **relative to the working
  directory** — start the built server from the repo root (the Dockerfile
  sets `WORKDIR /app` for the same reason).
- `POSTGRES_PASSWORD` must be URL-safe (`A-Za-z0-9` plus `- . _ ~`):
  Compose interpolates it raw into `DATABASE_URL`. See `.env.example`.

## Architecture rules

- **Layering:** routes and MCP tools are thin adapters over services.
  Business logic lives in `src/server/services/` and is shared by REST,
  MCP, and the webhook — never duplicate it in a handler. Services are
  factories (`createIssuesService(db, deps?)`) and signal failures with
  `ApiError(status, message)` from `lib/errors.ts`; REST maps it to
  `{ "error": message }`, MCP maps it to an `isError` tool result.
  Handlers parse/validate input with the shared Zod schemas first.
- **Schemas:** extend `src/shared/contracts.ts` (with a section comment like
  the existing ones). Mind Zod's strip-unknown-keys behavior — e.g.
  `keyPrefix` is deliberately absent from the project update schema because
  it is immutable once issued keys embed it.
- **Database:** `src/server/db/schema.ts` is the source of truth
  (`pgEnum`s, identity PKs, cascade deletes, shared timestamp columns).
  After any schema change run `npm run db:generate` and commit the
  generated migration **in the same change**. Never hand-edit generated
  migrations or `migrations/meta/` snapshots. The server also runs
  migrations on boot (`runMigrations`), so a missing migration fails fast.
- **Frontend:** all HTTP goes through `api<T>()` in `src/web/api/client.ts`
  (cookies included, CSRF header added on mutations, `ApiError` on non-2xx)
  — do not call raw `fetch` from pages/components. Markdown renders via
  `src/web/components/Markdown.tsx` (react-markdown + remark-gfm); reuse it
  instead of adding another renderer. Preserve the existing print-inspired,
  mobile-first visual language in `styles.css`.

## Security invariants (fail closed)

These are load-bearing; relaxing any of them is a behavior change, not a refactor:

- Mounting order in `app.ts` is security-relevant: pre-session setup/login
  routes are registered **before** `csrfProtection` so they are exempt by
  order. `/api/v1` mutations require the double-submit CSRF token
  (`tb_csrf` cookie → `x-csrf-token` header).
- `/mcp` requires a Bearer API token (`requireMcpToken`). Only token,
  password, and session hashes are stored — plaintext API tokens are
  returned exactly once at creation and must never be logged, listed, or
  re-fetched. List responses carry metadata only.
- The GitHub webhook (`/webhooks/github`) sits outside session/CSRF auth by
  design: authenticity is the HMAC signature over the **raw body**, verified
  before any JSON parsing, with the body stream-counted against a 5 MiB cap
  (over → 413). An unconfigured webhook secret rejects everything (401).
- GitHub integration is optional: with `GITHUB_APP_ID` /
  `GITHUB_APP_PRIVATE_KEY` unset the client is `null` and features degrade —
  never let a missing optional integration crash boot. Empty-string env
  values count as unset (`optionalEnvString` in `env.ts`).
- Env is parsed once with Zod (`src/server/env.ts`); `DATABASE_URL` and
  `SESSION_SECRET` are required and the server refuses to start without
  them. Add new variables there and document them in `.env.example`.
- Global `secureHeaders()`, login rate limiting, and bounded request bodies
  on auth/webhook paths stay in place. Password changes revoke other
  sessions; setup creation is serialized (single-user race).

## GitHub / PR linking

- Issue keys are extracted from PR branch names, titles, and bodies by
  `src/server/lib/prLink.ts` (e.g. branch `IS-15-fix-auth`). Reuse these
  helpers; keep the regex rules covered by `tests/unit/prLink.test.ts`.
- Handled webhook actions: `opened`, `reopened`, `synchronize`, `closed`.
  Applying a merge is idempotent per issue + PR and follows the project's
  `onPrMerged` target status.

## Code style

- Strict TypeScript, ESM. Server imports use explicit `.js` extensions
  (`./app.js`) because the server tsconfig is NodeNext; the web tsconfig is
  Bundler. Respect which tsconfig covers a file (`npm run typecheck` checks
  both).
- Never import `src/server` code into `src/web` (or vice versa); the only
  shared surface is `src/shared/contracts.ts`.
- Match existing naming: `createXService` / `createXRoutes` factories,
  PascalCase React components, `*Schema` / inferred `*Request`/`*Response`
  types in contracts.
- Comments explain **why** (constraints, invariants, non-obvious ordering) —
  the codebase uses them sparingly and deliberately. Keep invariant comments
  intact when you touch their area; don't add narration of obvious code.
- Prefer the standard library and existing dependencies over new packages;
  no drive-by refactors or warning churn in a feature change.
- All durable artifacts — code, comments, docs, commits, PR text — are in
  English.

## Testing

- Run `npm run typecheck` and `npm test` before considering a change done;
  use the `TEST_DATABASE_URL` command above whenever integration paths are
  touched.
- Unit tests (`tests/unit/`) for pure logic (parsing, tokens, rate limiting);
  integration tests (`tests/integration/`) build the app via
  `createApp` and drive it with `app.request(...)`, seeding through
  services/DB. GitHub payloads live in `tests/fixtures/github/`.
- Integration files share one test database, truncated between tests
  (`truncateAll` in `tests/setup/testDb.ts`), and run serially
  (`fileParallelism: false` in `vitest.config.ts`). Don't parallelize them
  or assume cross-file state.
- For a bug fix, add a regression test that fails without the fix when
  practical. A passing suite you didn't actually run against the test DB
  is not evidence.

## Git & pull requests

- Work from a dedicated branch off `main` (this repo uses git worktrees in
  `.worktrees/`); keep each PR to a single concern.
- Commit style follows history: `feat:` / `fix:` / `docs:` prefix, imperative
  summary (e.g. `fix: serialize setup with advisory lock …`).
- Mention the issue key (e.g. `IS-15`) in the branch, title, or body when
  the change is for a Taskboard issue — that is also what links the PR back.
- Include migrations with schema changes, `.env.example` updates with new
  env vars, and `README.md` updates when MCP-client or deployment behavior
  changes, all in the same PR.
- Never commit `.env`, MCP client configs containing a `tb_…` token,
  secrets, `node_modules/`, or `dist/` (all gitignored — keep it that way).
- In the PR description, state what changed and paste the actual
  typecheck/test output you observed, including the test database being set.

## Quick don'ts

- Don't claim integration tests pass without `TEST_DATABASE_URL` set.
- Don't hand-edit generated migrations/snapshots or reorder auth mounting
  in `app.ts` casually.
- Don't parse webhook JSON before verifying the HMAC, buffer unbounded
  bodies, or store/return plaintext secrets.
- Don't put Zod schemas in route/service files or import server code into
  the web bundle.
- Don't treat `docs/superpowers/` plans/specs as current truth — the code
  and `README.md` win.
