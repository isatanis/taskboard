# AGENTS.md

Canonical instructions for AI coding agents working in this repo. Keep this
file the single source of truth: `CLAUDE.md`, `GEMINI.md`, and
`.github/muse-instructions.md` are thin shims that point here — update
guidance here, not in the shims, and do not copy it into them.

For end-user setup see `README.md` and `docs/` (`getting-started`,
`configuration`, `deployment`, `mcp`, `github-integration`, `architecture`,
`development`). This file covers how to work on the codebase.

## Project overview

Taskboard is a self-hosted issue tracker that also exposes a remote MCP
server over HTTP, so AI agents can acquire, comment on, and submit issues.

- Projects own an immutable `keyPrefix` (2–5 uppercase letters); issues get
  sequential keys like `IS-12` from the project's counter. Every project is
  `managed`. Eligible backlog leaves are queued automatically.
- Issues link to repositories and to GitHub pull requests. A GitHub App
  webhook links PRs that mention an issue key and records a verified merge
  observation. A merge does not move issue status.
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
  (`api<T>()` fetch wrapper), single `styles.css`. Production registers
  the service worker from `pwa.ts`.
- `public/` — PWA manifest, service worker, and icons. Vite copies this
  directory into `dist/web` as-is.
- `tests/unit/` — infrastructure-free tests; `tests/integration/` — HTTP /
  service tests against a real Postgres (`tests/setup/testDb.ts`).
- `migrations/` — Drizzle-generated SQL + meta snapshots. Committed.
- `docs/` — living documentation: `getting-started.md`, `configuration.md`,
  `deployment.md`, `mcp.md`, `github-integration.md`, `architecture.md`,
  `development.md`.
- `CONTRIBUTING.md`, `SECURITY.md`, `LICENSE`, and `.github/` templates
  (`PULL_REQUEST_TEMPLATE.md`, `ISSUE_TEMPLATE/`) — contribution, security
  reporting, license, and GitHub issue/PR templates.

## Commands

Prerequisite: Node ≥ 22. Local env: `cp .env.example .env` and set
`SESSION_SECRET` and `DATABASE_URL` (or use Compose).

| Task | Command |
|---|---|
| Dev API server (watch, port 8787) | `npm run dev:server` |
| Dev web app (Vite; proxies `/api`, `/mcp`, `/webhooks`, `/healthz` to 8787) | `npm run dev:web` |
| Build (`dist/web` + `dist/server`) | `npm run build` |
| PWA assets | `public/` is copied into `dist/web` by `vite build` |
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
  instead of adding another renderer. Markdown fields are edited with
  `src/web/components/MarkdownEditor.tsx`, which writes Markdown source and
  previews through `Markdown`. Preserve the existing print-inspired,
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
  Applying a merge is idempotent per issue + PR. It records `pr_merged` and a
  verified observation; it does not move issue status.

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

## Documentation (pre-PR gate)

Living docs are `README.md`, `docs/*.md`, `CONTRIBUTING.md`, and `SECURITY.md`.
Detail lives in exactly one place (the canonical page for that topic); other
files link to it. Never duplicate a runbook in both `README.md` and `docs/`.

Before opening a PR, check the mapping below and update the listed docs **in
the same PR** when the change matches a row. Verify every command, flag, tool
name, env var, and relative link against the code in that same change — stale
docs are a bug. Every new `docs/*.md` file must be linked from the README
Documentation index and cross-linked from the most relevant sibling page, or
it is an orphan. Relative links must resolve (`docs/*.md` linking root files
use `../`). All docs are in English. When behavior moves between surfaces,
update every affected page in the same PR.

| If the change… | Update |
|---|---|
| Adds or changes an env var (`src/server/env.ts`, `.env.example`, Compose) | `docs/configuration.md`, and `docs/deployment.md` if Compose or Coolify behavior changes |
| Changes MCP tools, the `work_on_issue` prompt, token creation, or MCP auth | `docs/mcp.md`, and the README MCP summary if the quick start changes |
| Changes the GitHub App, webhook, PR linking, or `onPrMerged` | `docs/github-integration.md`, and the deployment GitHub steps |
| Changes deployment, Docker, Compose, ports, `/healthz`, or migrations-on-boot | `docs/deployment.md`, and the README Quick start if the command or output changes |
| Changes setup, first-run, or local-dev commands or ports | `docs/getting-started.md`, and `docs/development.md` if it is contributor-facing |
| Ships a user-visible feature or changes the project/issue model | README Features, plus the relevant `docs/` deep dive |
| Changes architecture boundaries, layering, or the security model | `docs/architecture.md` (and this file if the agent rule itself changes) |
| Changes the test, migration, or dev workflow | `docs/development.md`, and the Commands section here if that section is canonical |
| Changes contribution or security-reporting guidance | `CONTRIBUTING.md` and/or `SECURITY.md` |

If no user-visible or developer-visible behavior changed (internal refactor, or
a bugfix with no interface change): make no doc edit, but the PR description
must contain an explicit `Docs updated: none — <one-line reason>` line. A
suffix of `none` without a reason is not acceptable.

## Git & pull requests

- Work from a dedicated branch off `main` (this repo uses git worktrees in
  `.worktrees/`); keep each PR to a single concern.
- Commit style follows history: `feat:` / `fix:` / `docs:` prefix, imperative
  summary (e.g. `fix: serialize setup with advisory lock …`).
- Mention the issue key (e.g. `IS-15`) in the branch, title, or body when
  the change is for a Taskboard issue — that is also what links the PR back.
- Include migrations with schema changes and `.env.example` updates with new
  env vars in the same PR. Update living docs in the same PR when the change
  matches [Documentation (pre-PR gate)](#documentation-pre-pr-gate) — migrations,
  `.env.example`, and the mapped docs ship together.
- Never commit `.env`, MCP client configs containing a `tb_…` token,
  secrets, `node_modules/`, or `dist/` (all gitignored — keep it that way).
- In the PR description, state what changed and paste the actual
  typecheck/test output you observed, including the test database being set.
  Include a `Docs updated:` line that lists the docs files changed, or
  `Docs updated: none — <one-line reason>` when no user-visible or
  developer-visible behavior changed. A bare `none` without a reason is not
  acceptable.

## Quick don'ts

- Don't claim integration tests pass without `TEST_DATABASE_URL` set.
- Don't hand-edit generated migrations/snapshots or reorder auth mounting
  in `app.ts` casually.
- Don't parse webhook JSON before verifying the HMAC, buffer unbounded
  bodies, or store/return plaintext secrets.
- Don't put Zod schemas in route/service files or import server code into
  the web bundle.
- Don't open a PR with a user-visible change and stale docs (see
  Documentation pre-PR gate).
- Don't duplicate the same runbook in `README.md` and `docs/` — one canonical
  page, link from the other.
