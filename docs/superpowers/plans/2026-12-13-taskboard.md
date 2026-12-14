# Taskboard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. No implementation starts until the user approves this plan in chat.

**Goal:** Build the Taskboard MVP from `docs/superpowers/specs/2026-12-13-taskboard-design.md` (commit `e2f3ea8`): a self-hosted (Coolify) single-user issue tracker with a Streamable-HTTP MCP server and GitHub App repo picker + PR webhook sync, in one Hono process/container.

**Architecture:** TypeScript/Node 22 monolith. One Hono app serves the REST API (`/api/v1/*`), MCP (`/mcp`), GitHub webhook (`/webhooks/github`), `/healthz`, and the built Vite/React SPA (static + SPA fallback) from the same process. All business logic lives in a service layer (`src/server/services/*`) called identically by REST routes and MCP tools, so everything the UI can do, MCP can do. Drizzle ORM over Postgres; migrations run idempotently at startup.

**Tech Stack:** TypeScript, Node 22, Hono (`@hono/node-server`), Vite + React SPA, Drizzle ORM + `drizzle-kit` + Postgres 16, Zod (shared REST/MCP validation), Vitest, Argon2id (`argon2` package), MCP TypeScript SDK (package path pinned in Task 0.1), GitHub App auth via Octokit App auth (library call pinned in Task 4.1), multi-stage Dockerfile + Docker Compose (Coolify).

## Global Constraints

Copied from the spec; every task implicitly includes this section.

- Stack: TypeScript, Node 22, Hono server + Vite/React SPA in the same process/container; Drizzle ORM + Postgres. No Next.js.
- Deploy: Coolify compose `app` + `db` (`postgres:16-alpine`, volume `pgdata`, db port not published); domain/TLS by Coolify; single multi-stage Dockerfile (web build + server build, one Node runtime); migrations run idempotently at startup; `GET /healthz`.
- Single user. No registration. First-run setup at `/setup`; the setup endpoint returns 404 once a user exists.
- Auth: email + password, Argon2id hash, minimum 12 characters. Session = opaque token, SHA-256 hash in DB, 30-day expiry, cookie `httpOnly; Secure; SameSite=Lax; Path=/`. CSRF: SameSite + double-submit token header on mutations. Login rate-limit: 5 attempts / 15 minutes per IP+email. Hono `secureHeaders`.
- MCP tokens are independent of the session: `tb_` prefix + 32 random bytes, SHA-256 hash stored in DB, plaintext shown exactly once at creation, revocable (`revoked_at`), `last_used_at` tracked. Secrets (`SESSION_SECRET`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, `DATABASE_URL`) live only in Coolify env; the repo carries only a valueless `.env.example`.
- MCP: `POST/GET /mcp`, Streamable HTTP, stateless, `Authorization: Bearer <token>` mandatory (401 otherwise). All tool inputs validated with Zod; errors returned as structured, agent-correctable messages.
- Projects: `key_prefix` is 2–5 uppercase letters, unique across projects; `issue_counter` is an atomically incremented counter; `on_pr_merged` ∈ `none | review | done`, default `review`.
- Issues: key `{PREFIX}-{n}` unique per project; status ∈ `backlog | todo | in_progress | review | done | cancelled`; priority ∈ `urgent | high | medium | low | none`; `assignee_kind` ∈ `unassigned | user | agent`. Issue↔repo and issue↔PR are many-to-many.
- GitHub App: minimal permissions (Metadata read, Pull requests read), webhook event `pull_request` only. Installation token is generated server-side from App JWT; private key/webhook secret never reach browser or agent. Webhook `X-Hub-Signature-256` HMAC verification is mandatory. PR linking paths, in order: (1) branch `{KEY}-{slug}`, (2) issue key in PR title/body (regex `\b{PREFIX}-\d+\b`, case-insensitive), (3) manual URL paste (verified via GitHub API when the repo is GitHub-linked), (4) agent `link_pull_request`. On merge, apply the project's `on_pr_merged` rule; never touch `done`/`cancelled` issues. Idempotency via `(repository_id, number)` unique on `pull_requests` and the unique `(issue_id, pull_request_id)` link.
- MCP tools (exact names): `list_projects`, `create_project`, `list_repositories`, `register_repository`, `update_repository`, `create_issue`, `list_issues`, `get_issue`, `update_issue`, `add_comment`, `claim_issue`, `complete_issue`, `link_pull_request`, and the star tool `get_issue_context`. Same instruction content is also served as the MCP Prompt `work_on_issue`.
- UI routes: `/login`, `/setup` (first run only), `/issues`, `/board`, `/projects`, `/repositories`, `/settings`. Mobile-first list + detail; desktop kanban board with drag-and-drop; `Cmd/Ctrl+K` quick-create; quick-create affordance on every page.
- Out of scope for MVP — do not implement: multi-user/roles, GitHub Issues two-way sync, server-side repo cloning or code writing, headless agent runner, push notifications, PR CI/check chips, commit-message linking, PWA manifest, JSON export/import, issue relations (blocked-by), light theme. (Phase 2 / out-of-scope per spec §2 and §10.)

Derived pins (plan decisions where the spec is silent; they follow from spec constraints, not new features):

- `key_prefix` is immutable after project creation (already-issued issue keys embed it).
- Manual PR links may have `number = null` and `title = null` until a GitHub fetch fills them; `pull_requests.repository_id` is required — a GitHub URL is matched to a registered repository by `owner/name`; if unmatched and no `repository_id` is supplied, linking fails with a structured error.
- The board shows columns `backlog | todo | in_progress | review | done`; `cancelled` issues are excluded from the board (visible in the list with the `cancelled` filter).
- CSRF double-submit: login/setup set a non-httpOnly `tb_csrf` cookie; mutating REST calls must send header `x-csrf-token` equal to that cookie. `/mcp` and `/webhooks/github` are exempt (bearer / HMAC protected).

## Token Budget (implementation sessions, not this planning session)

Fresh subagent per task (subagent-driven execution) keeps each task in a small context. Hard cap per task: 25k tokens — if a task approaches the cap, stop, split it, and report instead of continuing. Context7 checks are budgeted inside the phase that first uses the library; the executor re-runs the exact query noted in the task before writing code against that API, and records the finding (package path / signature) in the task commit body.

| Phase | Scope | Est. tokens | Context7 budget within phase |
|---|---|---:|---|
| 0 | Scaffold, version pins, DB schema/migrations | 25–35k | 3k (MCP SDK package path + Hono node entry) |
| 1 | Auth, sessions, CSRF, MCP tokens | 30–40k | 3k (`argon2` API) |
| 2 | Core domain services + REST (projects/repos/issues/PR manual link) | 45–60k | 2k (Drizzle `returning()`/tx patterns if needed) |
| 3 | MCP server: endpoint, tools, `get_issue_context`, prompt | 35–45k | 6k (stateless transport, `registerTool`, prompt registration) |
| 4 | GitHub App client, repo picker, webhook sync | 40–55k | 5k (App auth / installation token, webhook payload shape) |
| 5 | Web UI (mobile list/detail, projects/repos/settings, board, Cmd+K) | 70–95k | 2k (router/DnD only if an API is uncertain) |
| 6 | Dockerfile, compose, deploy smoke, final verification | 20–30k | 0 |
| — | Review + fix buffer (20% of above) | 55–70k | — |
| **Total** | **MVP implementation** | **≈320–430k** | ≈21k total Context7 |

Commit after every task (frequent commits). Run targeted tests per task; run the full suite only at phase gates (marked below) and in Task 6.3.

## File Structure

Single npm package at repo root. Vite serves `src/web` in dev and builds to `dist/web`; the server compiles to `dist/server` and serves `dist/web`. Migrations live in `migrations/` (drizzle-kit output) and ship in the image.

```
package.json                 scripts: dev:web, dev:server, build, start, test, typecheck, db:generate, db:migrate
tsconfig.json                base; tsconfig.server.json extends for src/server + src/shared
vite.config.ts               root src/web entry via index.html at repo root; dev proxy /api,/mcp,/healthz -> :8787
vitest.config.ts             node env; integration tests gated on TEST_DATABASE_URL
drizzle.config.ts
index.html                   Vite SPA entry (<div id="root">, module /src/web/main.tsx)
.env.example                 valueless template (all secret names from spec §8)
Dockerfile                   multi-stage: deps -> web build -> server build -> slim runtime (Task 6.1)
docker-compose.yml           app + db (Task 6.1)

src/shared/contracts.ts      zod schemas + inferred types shared by REST, MCP, web (enums, issue/PR/token inputs)
src/server/
  index.ts                   entrypoint: load env, run migrations, serve @hono/node-server
  app.ts                     createApp(deps): Hono assembly, /healthz, static + SPA fallback (createApp is unit/integration-testable without listen)
  env.ts                     zod-parsed env (DATABASE_URL, SESSION_SECRET, GITHUB_APP_ID?, GITHUB_APP_PRIVATE_KEY?, GITHUB_WEBHOOK_SECRET?, PORT=8787)
  db/client.ts               drizzle(node-postgres Pool) factory + runMigrations(db)
  db/schema.ts               all tables (below)
  auth/password.ts           hashPassword (Argon2id) / verifyPassword
  auth/tokens.ts             newSessionToken/newApiToken (tb_ + 32 bytes), hashToken (SHA-256), verifyTokenHash
  auth/middleware.ts         requireSession, optionalSession, requireMcpToken, csrfProtection, loginRateLimiter
  services/projects.ts       project CRUD + default-repo links
  services/repositories.ts   repository CRUD (manual + GitHub-imported rows)
  services/issues.ts         issue CRUD, key allocation, repo links, comments, activities, timeline, claim/complete, getIssueContext
  services/pullRequests.ts   manual URL link, upsert, GitHub upsert, merge rule, PR linking orchestration
  lib/prLink.ts              pure parsers: extractIssueKeys, parseIssueKeyFromBranch, slugifyBranchTitle, branchNameForIssue
  lib/instructions.ts        pure instruction-block builder shared by get_issue_context tool and work_on_issue prompt
  github/client.ts           GitHubAppClient interface + App implementation (JWT -> installation token, list repos, get PR)
  routes/auth.ts             /setup, /login, /logout, /me, /change-password, /csrf helpers under /api/v1/auth
  routes/projects.ts  routes/repositories.ts  routes/issues.ts  routes/settings.ts  routes/github.ts
  routes/webhook.ts          POST /webhooks/github (raw-body HMAC, then JSON)
  mcp/server.ts              createMcpServer(deps, tokenRecord): registers every tool + the prompt (per-request factory)
  mcp/tools.ts               tool registrations mapping inputs -> service calls (kept separate from transport wiring)

src/web/
  main.tsx  App.tsx          router (react-router-dom), auth guard
  api/client.ts              fetch wrapper: credentials, x-csrf-token on mutations, ApiError type
  styles.css                 design tokens + mobile-first base styles (plain CSS, no CSS framework)
  components/IssueCard.tsx  StatusPill.tsx  PriorityPill.tsx  RepoChips.tsx  PrChips.tsx  Markdown.tsx  QuickCreate.tsx  IssueForm.tsx  Timeline.tsx
  pages/LoginPage.tsx  SetupPage.tsx  IssuesPage.tsx  IssueDetailPage.tsx  BoardPage.tsx  ProjectsPage.tsx  RepositoriesPage.tsx  SettingsPage.tsx

migrations/                  drizzle-kit generated SQL + snapshots (committed)
tests/
  setup/testDb.ts            TEST_DATABASE_URL guard, fresh-schema migrate, truncate-all helper (integration tests only)
  unit/prLink.test.ts  unit/instructions.test.ts  unit/tokens.test.ts  unit/mergeRule.test.ts
  integration/auth.test.ts  integration/issues.test.ts  integration/mcp.test.ts  integration/webhook.test.ts  integration/githubPicker.test.ts
  fixtures/github/pr-opened.json  pr-merged.json (recorded-shape payloads trimmed to fields the handler reads)
```

Schema (`src/server/db/schema.ts`, spec §4): `users`(id, email unique, password_hash, timestamps), `sessions`(id, user_id FK, token_hash unique, created_at, last_used_at, expires_at), `api_tokens`(id, name, token_hash unique, created_at, last_used_at, revoked_at null), `projects`(id, name, slug unique, description_md, key_prefix unique, issue_counter default 0, on_pr_merged default `review`, timestamps), `repositories`(id, name, slug, git_url null, folder_hint null, default_branch, description_md, github_repo_id null unique, github_full_name null, github_installation_id null, timestamps), `project_repositories`(project_id, repository_id, PK pair), `issues`(id, project_id FK, key, title, description_md, acceptance_criteria_md null, status, priority default `none`, labels text[], assignee_kind default `unassigned`, timestamps, unique(project_id, key)), `issue_repositories`(issue_id, repository_id, PK pair), `pull_requests`(id, repository_id FK, number null, title null, url, state, branch null, author_login null, timestamps, unique(repository_id, number) where number not null — expressed as two uniques is impossible in PG, so use a partial unique index via `sql` in schema: `UNIQUE (repository_id, number) WHERE number IS NOT NULL`), `issue_pull_requests`(issue_id, pull_request_id, PK pair), `comments`(id, issue_id FK, author_kind, body_md, timestamps), `activities`(id, issue_id FK, kind, payload jsonb, timestamps).

## Service Contracts (pinned; REST and MCP both call these)

```ts
// services/projects.ts
createProject(input: { name: string; slug: string; descriptionMd?: string; keyPrefix: string; onPrMerged?: OnPrMerged; defaultRepositoryIds?: number[] }): Promise<Project>
listProjects(): Promise<Project[]>
updateProject(id: number, patch: { name?: string; slug?: string; descriptionMd?: string; onPrMerged?: OnPrMerged; defaultRepositoryIds?: number[] }): Promise<Project>  // keyPrefix not patchable

// services/repositories.ts
createRepository(input: { name: string; slug: string; gitUrl?: string|null; folderHint?: string|null; defaultBranch?: string; descriptionMd?: string; githubRepoId?: number|null; githubFullName?: string|null; githubInstallationId?: number|null }): Promise<Repository>
listRepositories(): Promise<Repository[]>
updateRepository(id: number, patch: Partial<...createRepository input fields...>): Promise<Repository>

// services/issues.ts
createIssue(input: { projectId: number; title: string; descriptionMd?: string; acceptanceCriteriaMd?: string|null; priority?: Priority; labels?: string[]; assigneeKind?: AssigneeKind; repositoryIds?: number[] }): Promise<IssueDetail>
listIssues(filters: { projectId?: number; status?: IssueStatus; repositoryId?: number; assigneeKind?: AssigneeKind; search?: string }): Promise<IssueListItem[]>
getIssueByKey(key: string): Promise<IssueDetail>          // throws NotFoundError with agent-readable message
getIssueContext(key: string): Promise<IssueContext>       // IssueDetail subset + instruction string (lib/instructions.ts)
updateIssue(id: number, patch: { title?: string; descriptionMd?: string; acceptanceCriteriaMd?: string|null; status?: IssueStatus; priority?: Priority; labels?: string[]; assigneeKind?: AssigneeKind }): Promise<IssueDetail>
setIssueRepositories(issueId: number, repositoryIds: number[]): Promise<IssueDetail>
addComment(issueId: number, input: { authorKind: 'user'|'agent'|'github'; bodyMd: string }): Promise<Comment>
claimIssue(key: string): Promise<IssueDetail>             // status=in_progress, assignee_kind=agent
completeIssue(key: string, input: { summary: string; pullRequestUrls?: string[] }): Promise<IssueDetail>  // summary -> agent comment; URLs linked via pullRequests service; status unchanged (merge webhook owns review/done)

// services/pullRequests.ts
linkPullRequestByUrl(issueKey: string, input: { url: string; repositoryId?: number }): Promise<PullRequest>   // parse /pull/<n> + owner/name; resolve repo by github_full_name or explicit id; upsert; link; activity pr_linked
linkPullRequest(issueKey: string, pr: { repositoryId: number; number?: number|null; title?: string|null; url: string; state: PrState; branch?: string|null; authorLogin?: string|null }): Promise<PullRequest>
upsertGithubPullRequest(pr: same shape, number required): Promise<PullRequest>  // onConflict (repository_id, number) do update
applyPullRequestMerged(pullRequestId: number): Promise<void>                    // on_pr_merged rule + pr_merged activities

// github/client.ts
interface GitHubAppClient {
  listInstallationRepositories(installationId: number): Promise<Array<{ githubRepoId: number; fullName: string; htmlUrl: string; defaultBranch: string; description: string|null }>>
  getPullRequest(fullName: string, number: number): Promise<{ title: string; state: PrState; branch: string; authorLogin: string|null; htmlUrl: string }>
  connectionStatus(): Promise<{ configured: boolean; installationIds: number[] }>
}
verifyGithubSignature(rawBody: Buffer, signatureHeader: string | undefined, secret: string): boolean  // lib-level, in github/client.ts or lib/

// lib/prLink.ts (pure)
extractIssueKeys(text: string, prefixes: string[]): string[]
parseIssueKeyFromBranch(branch: string, prefixes: string[]): string | null
slugifyBranchTitle(title: string): string
branchNameForIssue(key: string, title: string): string

// REST (all under /api/v1, session+CSRF protected except auth entry points)
// POST /auth/setup (404 if user exists) · POST /auth/login · POST /auth/logout · GET /auth/me · POST /auth/change-password
// GET|POST /projects · PATCH /projects/:id
// GET|POST /repositories · PATCH /repositories/:id
// GET /github/status · GET /github/installations/:installationId/repositories · POST /github/import-repositories {installationId, githubRepoIds[]}
// GET|POST /issues · GET /issues/key/:key · PATCH /issues/:id · PUT /issues/:id/repositories {repositoryIds[]}
// POST /issues/:id/comments · POST /issues/:id/pull-requests {url, repositoryId?}
// GET|POST /settings/api-tokens · DELETE /settings/api-tokens/:id (revoke)
// POST /webhooks/github · GET /healthz · POST|GET /mcp
```

`IssueDetail` shape (REST + MCP `get_issue` source of truth): issue fields (`id, key, title, descriptionMd, acceptanceCriteriaMd, status, priority, labels, assigneeKind, projectId, createdAt, updatedAt`) plus `repositories: Repository[]`, `pullRequests: PullRequest[]`, and `timeline: Array<{ kind: 'comment', comment: Comment } | { kind: 'activity', activity: Activity }>` sorted ascending by timestamp (comments and activities merged server-side).

MCP tool inputs use snake_case keys (agent-facing layer only; services translate): `get_issue_context { issue_key }`, `create_issue { project_key, title, description_md?, acceptance_criteria_md?, priority?, labels?, repository_ids? }` (`project_key` = project's `key_prefix`), `list_issues { project_key?, status?, repository_id?, assignee_kind?, search? }`, `update_issue { issue_key, title?, description_md?, acceptance_criteria_md?, status?, priority?, labels?, assignee_kind? }`, `add_comment { issue_key, body_md }`, `claim_issue { issue_key }`, `complete_issue { issue_key, summary, pull_request_urls? }`, `link_pull_request { issue_key, url, repository_id? }`, `create_project { name, slug, key_prefix, description_md?, on_pr_merged?, default_repository_ids? }`, `register_repository { name, slug, git_url?, folder_hint?, default_branch?, description_md? }`, `update_repository { id, ...same optional fields }`, `list_projects {}`, `list_repositories {}`. Every tool returns `content: [{type:'text', text: JSON.stringify(output)}]` plus `structuredContent: output` where an `outputSchema` is declared.

---

### Phase 0 — Foundation (Milestone M0: empty app boots, `/healthz` answers, DB schema migrated)

### Task 0.1: Pin versions with Context7 gates; scaffold the skeleton

**Files:**
- Create: `package.json`, `tsconfig.json`, `tsconfig.server.json`, `vite.config.ts`, `vitest.config.ts`, `index.html`, `.env.example`, `src/server/index.ts`, `src/server/app.ts`, `src/server/env.ts`, `src/web/main.tsx`, `src/web/App.tsx`, `src/web/styles.css`
- Test: `tests/unit/healthz.test.ts`

**Interfaces:**
- Consumes: nothing (greenfield; confirmed empty workspace except spec + `.gitignore`, single commit `e2f3ea8` on branch `master`, no git remote).
- Produces: `createApp(deps: { db }): Hono` from `src/server/app.ts` (no listen side-effect); scripts `dev:server` (`tsx watch src/server/index.ts`), `dev:web` (`vite`), `build`, `start`, `test` (`vitest run`), `typecheck` (`tsc --noEmit -p tsconfig.server.json && tsc --noEmit -p tsconfig.json`).

- [ ] **Step 1: Context7 gate (budget 3k) — determine the installed MCP SDK shape before adding it.** Resolve + query Context7 for the TypeScript SDK: (a) stateless Streamable HTTP on Hono — confirm the per-request pattern `new McpServer(...)` + `new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined })` + `server.connect(transport)` + `transport.handleRequest(c.req.raw)`; (b) the exact package names/paths to install (current docs show split packages `@modelcontextprotocol/server` + `@modelcontextprotocol/hono`, older docs show `@modelcontextprotocol/sdk/server/mcp.js`). Install whichever the current SDK documents, and write the verified import paths into the Task 3.1 notes. Also confirm `@hono/node-server` `serve` + `serveStatic` import paths (already verified during planning: `hono/secure-headers`, `@hono/node-server/serve-static` with `root`).
- [ ] **Step 2: Write the failing test**

```ts
// tests/unit/healthz.test.ts
import { describe, it, expect } from 'vitest';
import { createApp } from '../../src/server/app.js';

describe('GET /healthz', () => {
  it('returns 200 {status:"ok"}', async () => {
    const res = await createApp({} as never).request('/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });
});
```

- [ ] **Step 3: Run it, verify it fails.** Run: `npm i && npx vitest run tests/unit/healthz.test.ts` — Expected: FAIL (`createApp` not found / module missing).
- [ ] **Step 4: Scaffold minimal implementation.** `package.json` with `engines.node >=22`, deps: `hono`, `@hono/node-server`, `react`, `react-dom`, `react-router-dom`, `react-markdown`, `remark-gfm`, `zod`, `drizzle-orm`, `pg`, `argon2`, MCP SDK per Step 1; devDeps: `typescript`, `vite`, `@vitejs/plugin-react`, `tsx`, `vitest`, `@types/node`, `@types/pg`, `@types/react`, `@types/react-dom`, `drizzle-kit`. `src/server/app.ts` exposes `createApp` registering only `GET /healthz` for now; `src/server/index.ts` parses env, calls `serve({ fetch: app.fetch, port })`. Vite dev proxy forwards `/api`, `/mcp`, `/webhooks`, `/healthz` to `http://localhost:8787`. `.env.example` lists `DATABASE_URL=`, `SESSION_SECRET=`, `PORT=8787`, `GITHUB_APP_ID=`, `GITHUB_APP_PRIVATE_KEY=`, `GITHUB_WEBHOOK_SECRET=` with no values. Determine the default branch from `git branch -a` before creating any worktree/branch (repo currently has only `master` and no remote — confirm with origin before branching; do not rename silently).
- [ ] **Step 5: Run tests + typecheck.** Run: `npx vitest run tests/unit/healthz.test.ts && npm run typecheck` — Expected: PASS (1 test), no type errors.
- [ ] **Step 6: Commit.** `git add -A && git commit -m "feat: scaffold Hono+Vite+TS skeleton with /healthz"` (commit body records the Context7-verified MCP package paths from Step 1).

### Task 0.2: Database schema, migrations, startup migrate

**Files:**
- Create: `src/server/db/schema.ts`, `src/server/db/client.ts`, `drizzle.config.ts`, `migrations/*` (generated), `tests/setup/testDb.ts`
- Modify: `src/server/index.ts` (migrate before serve), `package.json` (`db:generate`, `db:migrate` scripts)

**Interfaces:**
- Consumes: `createApp` from Task 0.1; `DATABASE_URL` env.
- Produces: all schema tables/enums/indexes listed in File Structure; `createDb(url): { db, pool }`; `runMigrations(db): Promise<void>` using `migrate(db, { migrationsFolder: './migrations' })` from `drizzle-orm/node-postgres/migrator` (Context7-verified during planning); `tests/setup/testDb.ts` exporting `setupTestDb()` (no-op unless `TEST_DATABASE_URL` set, then migrate + truncate-all) and `truncateAll(db)`.

- [ ] **Step 1: Write the failing test**

```ts
// tests/integration/schema.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { setupTestDb, testDb } from '../setup/testDb.js';
import { projects, issues } from '../../src/server/db/schema.js';

describe('schema', () => {
  beforeAll(setupTestDb);
  it('defaults on_pr_merged to review and issue_counter to 0', async () => {
    const [p] = await testDb.insert(projects).values({ name: 'Infra', slug: 'infra', keyPrefix: 'IS' }).returning();
    expect(p.onPrMerged).toBe('review');
    expect(p.issueCounter).toBe(0);
    expect(issues).toBeDefined();
  });
});
```

- [ ] **Step 2: Run it, verify it fails.** Run: `docker compose -f docker-compose.test.yml up -d` (add this 6-line test compose file: `postgres:16-alpine` on `127.0.0.1:5433`, no volume) then `TEST_DATABASE_URL=postgres://test:test@localhost:5433/taskboard_test npx vitest run tests/integration/schema.test.ts` — Expected: FAIL (schema module/tables missing; without `TEST_DATABASE_URL` the suite skips and prints the skip reason).
- [ ] **Step 3: Write the schema + client.** Declare every table from the File Structure section with `pgTable`, `pgEnum` for `issue_status`, `priority`, `assignee_kind`, `on_pr_merged`, `pr_state`, `author_kind`, `activity_kind`; partial unique index for `(repository_id, number)`; FKs with `onDelete: 'cascade'` for issue children. `runMigrations` is called in `index.ts` before `serve`, wrapped so a migration failure exits the process non-zero (container restart surfaces it).
- [ ] **Step 4: Generate + apply.** Run: `npm run db:generate` (commit the generated `migrations/`), then the Step 2 command — Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat: drizzle schema for all spec §4 tables + startup migrations"`.

**Phase 0 gate:** `npm test && npm run typecheck` green; server boots against the test DB and `curl localhost:8787/healthz` returns `{"status":"ok"}`.

### Phase 1 — Auth & security core (Milestone M1: setup → login → session; MCP tokens manageable)

### Task 1.1: Password and token primitives

**Files:**
- Create: `src/server/auth/password.ts`, `src/server/auth/tokens.ts`
- Test: `tests/unit/tokens.test.ts`, `tests/unit/password.test.ts`

**Interfaces:**
- Produces: `hashPassword(pw: string): Promise<string>`, `verifyPassword(pw: string, hash: string): Promise<boolean>` (Argon2id); `newSessionToken(): string` (feistel-safe base64url of 32 bytes), `newApiToken(): string` (`tb_` + base64url of 32 bytes), `hashToken(token: string): string` (hex SHA-256), `tokenMatches(token: string, hash: string): boolean` (constant-time compare).

- [ ] **Step 1: Context7 gate (budget 3k).** Query Context7 for the `argon2` npm package: confirm `argon2.hash(pw, { type: argon2id })` / `argon2.verify(hash, pw)` signatures for the installed version; record them in the commit body. Do not guess options.
- [ ] **Step 2: Write the failing tests**

```ts
// tests/unit/tokens.test.ts (essentials)
expect(newApiToken()).toMatch(/^tb_[A-Za-z0-9_-]+$/);
expect(tokenMatches(tok, hashToken(tok))).toBe(true);
expect(tokenMatches(tok + 'x', hashToken(tok))).toBe(false);
expect(newSessionToken()).not.toBe(newSessionToken());
// password.test.ts: hash != plaintext; verify(hash(pw), pw)=true; verify(hash(pw), 'wrong')=false
```
- [ ] **Step 3: Run, verify FAIL.** Run: `npx vitest run tests/unit/tokens.test.ts tests/unit/password.test.ts` — Expected: FAIL (modules missing).
- [ ] **Step 4: Implement** both modules exactly to the Interfaces signatures. `hashToken` uses `createHash('sha256')`; `tokenMatches` uses `timingSafeEqual` on equal-length buffers.
- [ ] **Step 5: Run, verify PASS; commit.** `git commit -m "feat: argon2id password + tb_ token primitives (Context7-verified argon2 API)"`.

### Task 1.2: Session auth routes + middleware (setup/login/logout/me, CSRF, rate-limit)

**Files:**
- Create: `src/server/auth/middleware.ts`, `src/server/routes/auth.ts`, `src/shared/contracts.ts` (auth schemas first; other tasks append)
- Test: `tests/integration/auth.test.ts`

**Interfaces:**
- Consumes: Task 0.2 schema (`users`, `sessions`), Task 1.1 primitives.
- Produces: middleware `requireSession` (401 JSON when no/expired session; loads `c.set('user', ...)`; touches `last_used_at`), `optionalSession`, `issueSessionCookie(c, userId)` (sets `tb_session` httpOnly+Secure+SameSite=Lax+Path=/ cookie with the raw token, stores its hash, 30-day expiry) plus `tb_csrf` non-httpOnly cookie; `csrfProtection` (global on `/api/v1/*` mutations: rejects when `x-csrf-token` header ≠ `tb_csrf` cookie, 403); `loginRateLimiter` (in-memory Map keyed `ip+email`, 5 failures → 429 for 15 min, reset on success). Routes under `/api/v1/auth`: `POST /setup` (201 + session cookies; 404 when a user row exists; password ≥12 chars else 400), `POST /login` (401 bad credentials, 429 rate-limited), `POST /logout` (deletes session row, clears cookies), `GET /me`, `POST /change-password` (session+CSRF; verifies current, ≥12 new).

- [ ] **Step 1: Write the failing integration tests** covering: setup creates user + cookies and second setup → 404; login with wrong password → 401 and 6th attempt → 429; `/me` without cookie → 401, with cookie → 200 email; mutation without `x-csrf-token` → 403, with matching header → ok; password <12 chars at setup → 400.
- [ ] **Step 2: Run, verify FAIL.** Run: `TEST_DATABASE_URL=... npx vitest run tests/integration/auth.test.ts` — Expected: FAIL (404 on all auth routes).
- [ ] **Step 3: Implement** routes + middleware; mount in `app.ts` (`app.use('/api/v1/*', csrfProtection)` after the auth entry points are registered with their own exemptions for `POST /setup|/login` — setup/login are pre-session, so CSRF-exempt them explicitly by mounting order). `secureHeaders()` applied globally in `createApp`.
- [ ] **Step 4: Run, verify PASS; commit.** `git commit -m "feat: single-user session auth (setup/login/logout/me, CSRF, rate-limit)"`.

### Task 1.3: MCP bearer tokens — management API + `/mcp` guard

**Files:**
- Create: `src/server/routes/settings.ts` (token endpoints), `requireMcpToken` added to `src/server/auth/middleware.ts`
- Test: `tests/integration/apiTokens.test.ts`

**Interfaces:**
- Consumes: Task 1.1 token primitives, Task 1.2 session guard.
- Produces: `requireMcpToken` middleware: reads `Authorization: Bearer ...`, looks up `api_tokens` by `hashToken`, rejects 401 when missing/revoked/unknown, else `c.set('mcpToken', row)` and touches `last_used_at`. REST (session+CSRF): `POST /api/v1/settings/api-tokens {name}` → 201 `{ id, name, token }` with plaintext exactly once (DB stores only the hash); `GET /api/v1/settings/api-tokens` → metadata list (no hashes); `DELETE /api/v1/settings/api-tokens/:id` → sets `revoked_at` (204).

- [ ] **Step 1: Write failing tests:** create returns `tb_…` once and list does not contain it; revoked token → `requireMcpToken` 401 (probe via a temporary protected route registered in the test app); missing header → 401; unauthenticated REST call → 401.
- [ ] **Step 2: Run, verify FAIL.** Run: `npx vitest run tests/integration/apiTokens.test.ts` — Expected: FAIL (routes missing).
- [ ] **Step 3: Implement** routes + middleware; register a placeholder `app.all('/mcp', requireMcpToken, c => c.json({ error: 'not implemented' }, 501))` in `app.ts` so the guard is exercised now and replaced in Task 3.1.
- [ ] **Step 4: Run, verify PASS; commit.** `git commit -m "feat: revocable MCP bearer tokens (tb_ prefix, hash-only storage)"`.

**Phase 1 gate:** full `npm test` green; manual curl: setup → login cookie jar → `/me` 200; token create/revoke round-trip works.

### Phase 2 — Core domain services + REST (Milestone M2: projects/repos/issues fully usable via API)

### Task 2.1: Projects service + routes

**Files:**
- Create: `src/server/services/projects.ts`, `src/server/routes/projects.ts`; append project schemas to `src/shared/contracts.ts`
- Test: `tests/integration/projects.test.ts`

**Interfaces:** Consumes: schema. Produces: contract signatures in Service Contracts; routes `GET|POST /api/v1/projects`, `PATCH /api/v1/projects/:id` (session+CSRF). Validation: `keyPrefix` matches `/^[A-Z]{2,5}$/` and is unique (409 on conflict); `onPrMerged` defaults `review`; `defaultRepositoryIds` replaces `project_repositories` rows in one transaction.

- [ ] **Step 1: Failing tests:** create with lowercase prefix → 400; duplicate prefix → 409; create defaults `onPrMerged='review'`, `issueCounter=0`; PATCH `onPrMerged: 'done'` persists; PATCH attempting `keyPrefix` is ignored (value unchanged).
- [ ] **Step 2: Run, verify FAIL** (`npx vitest run tests/integration/projects.test.ts`).
- [ ] **Step 3: Implement** service (zod input via shared contracts; errors as `ApiError(status, message)` — define this error type in `src/server/lib/errors.ts` in this task, used by all later services/routes) + routes.
- [ ] **Step 4: Run, verify PASS; commit.** `git commit -m "feat: projects service + routes (key_prefix, on_pr_merged)"`.

### Task 2.2: Repositories service + routes (manual records)

**Files:**
- Create: `src/server/services/repositories.ts`, `src/server/routes/repositories.ts`; append schemas to contracts
- Test: `tests/integration/repositories.test.ts`

**Interfaces:** Consumes: schema. Produces: contract signatures; routes `GET|POST /api/v1/repositories`, `PATCH /api/v1/repositories/:id`. `slug` unique (409); GitHub fields nullable (manual records are first-class; GitHub import arrives in Task 4.2 reusing `createRepository`).

- [ ] **Step 1: Failing tests:** manual create with `folderHint` round-trips; duplicate slug → 409; PATCH `folderHint` updates; GET list returns all.
- [ ] **Step 2: Run, verify FAIL.**
- [ ] **Step 3: Implement** service + routes: zod schemas from contracts, `ApiError` from Task 2.1 (`src/server/lib/errors.ts`), slug-uniqueness check returning 409, `PATCH` applies only supplied fields and returns the full updated row.
- [ ] **Step 4: Run, verify PASS; commit.** `git commit -m "feat: repositories service + routes (manual + folder_hint)"`.

### Task 2.3: PR-linking pure parsers

**Files:**
- Create: `src/server/lib/prLink.ts`
- Test: `tests/unit/prLink.test.ts`

**Interfaces:** Produces: `extractIssueKeys(text, prefixes)`, `parseIssueKeyFromBranch(branch, prefixes)`, `slugifyBranchTitle(title)`, `branchNameForIssue(key, title)` with these exact semantics:

```ts
export function extractIssueKeys(text: string, prefixes: string[]): string[] {
  const found: string[] = [];
  for (const prefix of prefixes) {
    const re = new RegExp(`\\b${prefix}-\\d+\\b`, 'gi');
    for (const m of text.matchAll(re)) {
      const key = m[0].toUpperCase();
      if (!found.includes(key)) found.push(key);
    }
  }
  return found;
}
export function parseIssueKeyFromBranch(branch: string, prefixes: string[]): string | null {
  const m = branch.match(/^([A-Za-z]{2,5}-\d+)(?:-|$)/);
  if (!m) return null;
  const key = m[1].toUpperCase();
  const prefix = key.split('-')[0];
  return prefixes.includes(prefix) ? key : null;
}
export function slugifyBranchTitle(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
}
export function branchNameForIssue(key: string, title: string): string {
  const slug = slugifyBranchTitle(title);
  return slug ? `${key.toUpperCase()}-${slug}` : key.toUpperCase();
}
```

- [ ] **Step 1: Write failing tests:** `extractIssueKeys('fix is-15 and IS-2, not ISX-3', ['IS'])` → `['IS-15','IS-2']`; branch `'IS-15-fix-auth'` → `'IS-15'`; branch `'feature/foo'` → `null`; branch with unknown prefix `'ZZ-9-x'` with prefixes `['IS']` → `null`; slugify cases incl. empty title → `branchNameForIssue('IS-15','')` = `'IS-15'`.
- [ ] **Step 2: Run, verify FAIL** (`npx vitest run tests/unit/prLink.test.ts`).
- [ ] **Step 3: Implement** `prLink.ts` with the code above verbatim.
- [ ] **Step 4: Run, verify PASS; commit.** `git commit -m "feat: pure PR-link parsers (branch + text key extraction)"`.

### Task 2.4: Issues service + routes (key allocation, filters, comments, timeline, claim/complete, context)

**Files:**
- Create: `src/server/services/issues.ts`, `src/server/routes/issues.ts`, `src/server/lib/instructions.ts`; append issue schemas to contracts
- Test: `tests/integration/issues.test.ts`, `tests/unit/instructions.test.ts`

**Interfaces:**
- Consumes: projects/repositories services (existence checks), schema.
- Produces: contract signatures in Service Contracts; routes `GET|POST /api/v1/issues`, `GET /api/v1/issues/key/:key`, `PATCH /api/v1/issues/:id`, `PUT /api/v1/issues/:id/repositories`, `POST /api/v1/issues/:id/comments`. Every mutation writes an `activities` row (`created`, `status_changed`, `repo_linked`; `pr_linked`/`pr_merged` arrive in Phase 4 via the PR service). `IssueDetail.timeline` merges comments + activities by timestamp. Key allocation is atomic inside one transaction:

```ts
const [project] = await tx.update(projects)
  .set({ issueCounter: sql`${projects.issueCounter} + 1` })
  .where(eq(projects.id, input.projectId))
  .returning();
const key = `${project.keyPrefix}-${project.issueCounter}`;
```

- `lib/instructions.ts` exports `buildInstructionBlock(key: string): string` returning exactly (with `{KEY}` substituted):

```
Work only in the repositories listed above. In each repository, create a branch named {KEY}-<slug>. Mention the issue key in the PR description. Run the tests. Report progress with add_comment; when finished call complete_issue with the PR links. If folder_hint is missing, find the folder in the workspace with the same name as the repository slug; if you cannot find it, ask the user.
```

- `getIssueContext(key)` returns `{ issue: {key,title,descriptionMd,acceptanceCriteriaMd,status,priority}, repositories: [{name, githubFullName, folderHint, defaultBranch}], pullRequests: [{state,url,branch}], recentComments: last 10 comments ascending, instruction }`.
- `claimIssue` sets `status='in_progress'`, `assigneeKind='agent'` (+ `status_changed` activity). `completeIssue` adds the summary as an `agent` comment and links any `pullRequestUrls` through the PR service stub interface `linkPullRequestByUrl` (implemented in Task 2.5 — implement 2.4 and 2.5 back-to-back; until 2.5 lands, `completeIssue` accepts URLs only when Task 2.5 is done in the same phase gate).

- [ ] **Step 1: Failing tests (integration):** create two issues in one project → keys `IS-1`, `IS-2` (counter atomicity under sequential creates asserted by exact values); create with `repositoryIds` links both + `repo_linked` activity; list filters by status/repo/assignee/search each return the right subset only; `getIssueByKey` returns detail with merged timeline ordered by time; PATCH status writes `status_changed` with `{from,to}` payload; PUT repositories replaces the set; POST comment appears in timeline; `claimIssue` → `in_progress`/`agent`; unknown key → 404 with message naming the key.
- [ ] **Step 2: Failing unit test:** `buildInstructionBlock('IS-15')` equals the exact string above with `IS-15` substituted (assert full equality).
- [ ] **Step 3: Run, verify FAIL** (both test files).
- [ ] **Step 4: Implement** service + routes + instructions module per Interfaces. `listIssues` search matches title + description (case-insensitive `ILIKE`) + exact key.
- [ ] **Step 5: Run, verify PASS; commit.** `git commit -m "feat: issues service+routes (KEY-n allocation, timeline, claim/complete/context)"`.

### Task 2.5: PullRequests service — manual URL linking + upsert + merge rule

**Files:**
- Create: `src/server/services/pullRequests.ts`; extend `src/server/routes/issues.ts` (manual link endpoint)
- Test: `tests/integration/pullRequests.test.ts`, `tests/unit/mergeRule.test.ts`

**Interfaces:**
- Consumes: issues service (`getIssueByKey` for existence, project lookup for `onPrMerged`), Task 2.3 parsers not needed here.
- Produces: contract signatures. `linkPullRequestByUrl` parses `https://github.com/{owner}/{repo}/pull/{n}` (also tolerates trailing paths); resolves repository by `github_full_name = owner/repo` (case-insensitive) or explicit `repositoryId`; unknown repo + no id → `ApiError(422, '…register the repository first or pass repository_id…')`; non-GitHub URL with `repositoryId` → `number=null, title=null, state='open'`. Upsert key: `(repositoryId, number)` when number present, else insert; link row inserted with PK-conflict-ignore; `pr_linked` activity written only when the link is newly created (idempotency observable in tests). `applyPullRequestMerged(prId)`: for each linked issue, skip when `done`/`cancelled` or project setting `none`; else set status to `review` (default) or `done`, write `pr_merged` activity with `{pullRequestId, url}` payload. Route: `POST /api/v1/issues/:id/pull-requests {url, repositoryId?}` → 201 PR.

```ts
// merge rule core (exact semantics)
for (const issue of linkedIssues) {
  if (issue.status === 'done' || issue.status === 'cancelled') continue;
  const setting = issue.project.onPrMerged;
  if (setting === 'none') continue;
  const target = setting === 'done' ? 'done' : 'review';
  if (issue.status !== target) await setStatus(issue.id, target);
  await insertActivity(issue.id, 'pr_merged', { pullRequestId, url });
}
```

- [ ] **Step 1: Failing tests:** manual GitHub URL link creates PR row with parsed number + link + exactly one `pr_linked`; linking the same URL again creates no duplicate PR/link/activity; URL for unregistered repo without `repositoryId` → 422; non-GitHub URL with `repositoryId` → row with `number=null`; merge-rule unit/integration: settings `none|review|done` × issue statuses `in_progress|done|cancelled` matrix produces the pinned outcomes (done/cancelled never touched, `none` never moves, default → `review`).
- [ ] **Step 2: Run, verify FAIL.**
- [ ] **Step 3: Implement** service + route per Interfaces.
- [ ] **Step 4: Wire `completeIssue`** (Task 2.4) to call `linkPullRequestByUrl` for each supplied URL; add one test: complete with a GitHub URL creates the link.
- [ ] **Step 5: Run, verify PASS; commit.** `git commit -m "feat: PR manual linking, upsert idempotency, on_pr_merged rule"`.

**Phase 2 gate:** full `npm test` green. Manual curl pass over REST: setup → project → repos → issue `IS-1` → comment → manual PR link. MCP `complete_issue` URL linking works via the service (exposed over MCP in Phase 3).

### Phase 3 — MCP server (Milestone M3: `tools/list` complete; agent flow §9 steps 3–4 + 6 over MCP)

### Task 3.1: Stateless Streamable HTTP endpoint + bearer guard

**Files:**
- Create: `src/server/mcp/server.ts` (`createMcpServer(deps, tokenRecord)` factory), `src/server/mcp/tools.ts` (registrations; full tool set in 3.2 — this task wires transport + one probe tool `list_projects`)
- Modify: `src/server/app.ts` (replace the 501 `/mcp` placeholder)
- Test: `tests/integration/mcpTransport.test.ts`

**Interfaces:**
- Consumes: `requireMcpToken` (Task 1.3), services (projects for the probe tool), Task 0.1 Context7-verified SDK paths.
- Produces: `app.all('/mcp', requireMcpToken, handler)` where the handler builds a fresh server+transport per request:

```ts
const server = createMcpServer(deps, c.get('mcpToken'));
const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
await server.connect(transport);
return transport.handleRequest(c.req.raw);
```

(Transport class/import path exactly as recorded in Task 0.1; if the installed SDK documents the Node transport + `parsedBody` variant for Hono instead, use that variant and record the substitution in the commit body — the per-request/stateless invariant is non-negotiable.)

- [ ] **Step 1: Failing tests (HTTP JSON-RPC against `createApp(...).request`):** no `Authorization` → 401; bad token → 401; `initialize` → 200 with server name `taskboard`; `tools/list` → contains `list_projects`; `tools/call list_projects` → structured content is an array.
- [ ] **Step 2: Run, verify FAIL** (501 placeholder from Task 1.3 fails the initialize assertion).
- [ ] **Step 3: Implement** endpoint + factory with only `list_projects` registered.
- [ ] **Step 4: Run, verify PASS; commit.** `git commit -m "feat: stateless Streamable HTTP /mcp endpoint (per-request server)"`.

### Task 3.2: All MCP tools + `work_on_issue` prompt

**Files:**
- Modify: `src/server/mcp/tools.ts`, `src/server/mcp/server.ts` (prompt registration)
- Test: `tests/integration/mcp.test.ts`

**Interfaces:**
- Consumes: every Phase 2 service (including `linkPullRequestByUrl` for `link_pull_request`/`complete_issue`), `buildInstructionBlock`.
- Produces: tools with the exact snake_case inputs from Service Contracts: `list_projects`, `create_project`, `list_repositories`, `register_repository`, `update_repository`, `create_issue`, `list_issues`, `get_issue`, `update_issue`, `add_comment`, `claim_issue`, `complete_issue`, `link_pull_request`, `get_issue_context`. Each handler: parse via its zod schema from `src/shared/contracts.ts`, call the service, return `{ content: [{type:'text', text: JSON.stringify(output)}], structuredContent: output }`. Service `ApiError`s are caught and rethrown as tool errors with the message intact (agent-correctable). Prompt `work_on_issue` with argument `issue_key`: returns `getIssueContext(issue_key)` rendered as one text message containing the issue, repositories, PRs, recent comments, and the exact instruction block.
- **Prompt API gate (budget 3k, inside this task):** before registering the prompt, Context7-query the installed SDK for prompt registration (`registerPrompt` name/args shape). If the installed major version names it differently, use the documented API and record it in the commit body. Never hand-roll JSON-RPC prompt handlers.

- [ ] **Step 1: Failing tests:** `tools/list` returns exactly the 14 tool names above; call each tool happy-path against seeded project/repo (create_project → register_repository → create_issue with `repository_ids` → get_issue shows link → claim_issue flips status/assignee → add_comment appears → get_issue_context contains repository `folderHint`, linked repo names, and the instruction string containing `IS-1-<slug>`; update_issue priority; link_pull_request with a GitHub URL; complete_issue with summary + PR URL links the PR and posts the summary comment); validation failure (missing title) returns `isError` result naming the field; prompt `work_on_issue {issue_key}` returns the instruction block text.
- [ ] **Step 2: Run, verify FAIL.**
- [ ] **Step 3: Implement** all registrations + prompt per Interfaces.
- [ ] **Step 4: Run, verify PASS; commit.** `git commit -m "feat: full MCP toolset + work_on_issue prompt (14 tools)"`.

### Task 3.3: Agent client config documentation

**Files:**
- Create: `README.md` section "MCP client setup" (no code)

- [ ] **Step 1: Write** the exact Cursor `mcp.json` and Claude Code `.mcp.json` snippets (remote HTTP server: `url: https://<host>/mcp`, header `Authorization: Bearer tb_…`), the token-create flow (Settings UI → token shown once), and the explicit warning: config files hold the plaintext token — never commit them.
- [ ] **Step 2: Commit.** `git commit -m "docs: MCP client setup (Cursor/Claude Code) + token handling warning"`.

**Phase 3 gate:** full `npm test` green; manual check with a real MCP client pointed at a local server: `tools/list` shows 14 tools, `get_issue_context` returns repos + instruction block for a seeded issue.

### Phase 4 — GitHub App (Milestone M4: repo picker imports repos; webhook links PRs and applies merge rule)

### Task 4.1: GitHub App client (installation token, list repos, get PR, status)

**Files:**
- Create: `src/server/github/client.ts`
- Test: `tests/unit/githubClient.test.ts` (mocked fetch; no network)

**Interfaces:**
- Consumes: env `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` (PEM; Coolify env may carry `\n`-escaped newlines — normalize by replacing `\\n` with `\n` before use), `GITHUB_WEBHOOK_SECRET` (used in 4.3).
- Produces: `GitHubAppClient` interface from Service Contracts + `createGitHubAppClient(github: {appId, privateKeyPem} | null, fetchFn = fetch): GitHubAppClient` (null config → methods throw `ApiError(503, 'GitHub App not configured')`, `connectionStatus()` returns `{configured:false, installationIds:[]}`). `verifyGithubSignature(rawBody, header, secret)` also lives here:

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';
export function verifyGithubSignature(rawBody: Buffer, signatureHeader: string | undefined, secret: string): boolean {
  if (!signatureHeader?.startsWith('sha256=')) return false;
  const expected = 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected); const b = Buffer.from(signatureHeader);
  return a.length === b.length && timingSafeEqual(a, b);
}
```

- **Library gate (budget 5k):** Context7-query the installed GitHub App auth approach (e.g. `@octokit/auth-app` `createAppAuth` with `auth({type:'installation', installationId})` → token, or the SDK's current documented equivalent) and `octokit` request shape for `GET /installation/repositories` and `GET /repos/{owner}/{repo}/pulls/{pull_number}`. Isolate all library calls behind `GitHubAppClient`; record the verified calls in the commit body. Token caching: cache installation token in memory until its `expires_at` minus 60s.

- [ ] **Step 1: Failing tests (mocked fetch):** `listInstallationRepositories(42)` maps API response items to `{githubRepoId, fullName, htmlUrl, defaultBranch, description}`; sends `Authorization: Bearer <installation-token>`; token endpoint called once across two list calls (cache); unconfigured client → `connectionStatus().configured=false`, list throws 503 `ApiError`; `verifyGithubSignature` true for correct HMAC, false for wrong secret / missing prefix / tampered body.
- [ ] **Step 2: Run, verify FAIL.**
- [ ] **Step 3: Implement** client + signature helper per Interfaces.
- [ ] **Step 4: Run, verify PASS; commit.** `git commit -m "feat: GitHub App client (installation token cache, repo/PR fetch) + webhook HMAC verify"`.

### Task 4.2: Repo picker API (list installation repos, import selected, status)

**Files:**
- Create: `src/server/routes/github.ts`
- Test: `tests/integration/githubPicker.test.ts` (inject a fake `GitHubAppClient` via `createApp` deps)

**Interfaces:**
- Consumes: `GitHubAppClient`, `createRepository` service.
- Produces: `GET /api/v1/github/status` → `connectionStatus()`; `GET /api/v1/github/installations/:installationId/repositories` → client list (503 passthrough when unconfigured); `POST /api/v1/github/import-repositories {installationId, githubRepoIds[]}` → for each id, fetch the client list once, create rows with `name` = repo short name, `slug` = lowercased short name, `gitUrl` = `htmlUrl`, `defaultBranch`, `descriptionMd` = description, `githubRepoId/fullName/installationId` set; existing `githubRepoId` rows are updated in place, not duplicated (report `{created: n, updated: m}`).

- [ ] **Step 1: Failing tests:** with fake client returning 2 repos → status endpoint reflects fake; import creates 2 rows with GitHub fields; re-import same id updates (row count still 2, `updated=1`); unconfigured client → 503 on list/import.
- [ ] **Step 2: Run, verify FAIL.**
- [ ] **Step 3: Implement** routes; thread `githubClient` through `createApp(deps)` (optional dep, defaults to env-built client in `index.ts`).
- [ ] **Step 4: Run, verify PASS; commit.** `git commit -m "feat: GitHub repo picker API (status/list/import with dedupe)"`.

### Task 4.3: `pull_request` webhook — verify, upsert, link by branch/title, merge rule, idempotency

**Files:**
- Create: `src/server/routes/webhook.ts`, `tests/fixtures/github/pr-opened.json`, `tests/fixtures/github/pr-merged.json`
- Test: `tests/integration/webhook.test.ts`

**Interfaces:**
- Consumes: `verifyGithubSignature`, `upsertGithubPullRequest`, `linkPullRequest`, `applyPullRequestMerged`, `prLink` parsers, issue lookup by key, project `onPrMerged` (via PR service).
- Produces: `POST /webhooks/github`: read raw body bytes first (never parsed JSON before verification), verify header against `GITHUB_WEBHOOK_SECRET` → 401 on failure; require `x-github-event: pull_request` (other events → 204 ignore); `action ∈ opened|reopened|synchronize|closed`. Resolve repository row by `github_repo_id` from `payload.repository.id` (unknown repo → 204 ignore, no row). Map payload → normalized PR `state` (`closed && merged` → `merged`; `closed` → `closed`; else `open`), upsert by `(repository_id, number)`. Linking candidates: `parseIssueKeyFromBranch(payload.pull_request.head.ref)` then `extractIssueKeys(title + '\n' + body)` against all project prefixes; for each distinct key that resolves to an existing issue, `linkPullRequest` (idempotent). When `state` becomes `merged`, call `applyPullRequestMerged`. Always 200 `{ok:true}` on handled events (including duplicates — GitHub retries must not error).

- [ ] **Step 1: Fixtures + failing tests:** `pr-opened.json` = minimal `pull_request.opened` payload (head.ref `IS-15-fix-auth`, title/body containing `IS-15`, `merged:false`) with a helper that signs the exact raw bytes with the test secret. Tests: bad signature → 401; valid opened → PR row + link to `IS-15` + one `pr_linked`; same payload delivered twice → still one PR row/link/activity; opened with no key anywhere → PR row, no links; `pr-merged.json` (closed, `merged:true`, linked issue `in_progress`, project default) → PR `merged`, issue → `review`, `pr_merged` activity; same with project `on_pr_merged='done'` → issue `done`; issue already `cancelled` → status untouched.
- [ ] **Step 2: Run, verify FAIL.**
- [ ] **Step 3: Implement** webhook route per Interfaces (raw-body read via `await c.req.raw.clone().arrayBuffer()` or `c.req.arrayBuffer()`, then `JSON.parse` the text).
- [ ] **Step 4: Run, verify PASS; commit.** `git commit -m "feat: pull_request webhook (HMAC, branch/title linking, merge rule, idempotent)"`.

### Task 4.4: Manual URL verification via GitHub API (closes spec §5 path 3)

**Files:**
- Modify: `src/server/services/pullRequests.ts` (`linkPullRequestByUrl` gains an optional fetcher)
- Test: extend `tests/integration/pullRequests.test.ts`

**Interfaces:**
- Consumes: `GitHubAppClient.getPullRequest`.
- Produces: in `linkPullRequestByUrl`, when the resolved repository has `githubFullName` and the URL yielded a number, best-effort fetch: on success fill `title/state/branch/authorLogin`; on fetch failure keep the manual row as-is (link still succeeds — verification is enrichment, never a hard gate, matching spec "the server verifies it via the API" as best-effort). The fetcher is injected (`deps.githubClient?`) so tests use a fake; production wiring in `index.ts`.

- [ ] **Step 1: Failing tests:** linked GitHub repo + fake client returning title/branch → stored row carries them; fake client throws → link still created with `title=null`.
- [ ] **Step 2: Run, verify FAIL.**
- [ ] **Step 3: Implement** enrichment in the service.
- [ ] **Step 4: Run, verify PASS; commit.** `git commit -m "feat: verify manual PR URLs via GitHub API when repo is linked"`.

**Phase 4 gate:** full `npm test` green; local webhook dry-run with the signed fixture via curl reproduces linking + merge transition.

### Phase 5 — Web UI (Milestone M5: full SPA usable mobile + desktop)

### Task 5.1: App shell, router, API client, auth guard, design tokens

**Files:**
- Create: `src/web/api/client.ts`, `src/web/App.tsx` (rewrite skeleton), `src/web/styles.css` (rewrite), `src/web/components/Markdown.tsx`
- Modify: `src/web/main.tsx`
- Test: `tests/unit/apiClient.test.ts` (CSRF header + error mapping with mocked fetch)

**Interfaces:**
- Produces: `api<T>(path, init?): Promise<T>` — always `credentials: 'include'`; on non-GET sets `x-csrf-token` from the `tb_csrf` cookie; parses JSON; throws `ApiError{status,message}` from `{error}` bodies. Router routes: `/login`, `/setup`, `/issues`, `/issues/:key`, `/board`, `/projects`, `/repositories`, `/settings`. `AuthGuard`: `GET /api/v1/auth/me` → 401 goes to `/login`, except the dedicated probe `GET /api/v1/auth/setup-state` (add in Task 1.2 style here if missing: `{needsSetup: boolean}`) sending unconfigured apps to `/setup`. Layout: top bar (Taskboard wordmark, nav links visible ≥768px, all reachable from a mobile bottom/quick bar), `Cmd/Ctrl+K` listener mounted here (dialog itself in 5.5), quick-create `+` button visible on all authenticated pages (opens the same dialog). `styles.css`: CSS custom-property tokens (bg, surface, text, muted, accent, status colors), system font stack, mobile-first single column, ≥768px two-column/board layouts; focus-visible outlines; 44px min touch targets.

- [ ] **Step 1: Failing test** for `api()`: mutation sends `x-csrf-token` read from `document.cookie`; 401 JSON `{error}` rejects with `ApiError status 401`.
- [ ] **Step 2: Run, verify FAIL.**
- [ ] **Step 3: Implement** client + shell + guard + tokens CSS skeleton (pages are placeholders rendering their route name until their tasks land).
- [ ] **Step 4: Run, verify PASS + `npm run build`** (Vite build green); commit. `git commit -m "feat: SPA shell, router, API client with CSRF, design tokens"`.

### Task 5.2: Setup + login pages

**Files:**
- Create: `src/web/pages/SetupPage.tsx`, `src/web/pages/LoginPage.tsx`
- Modify: `src/server/routes/auth.ts` only if `setup-state` probe from 5.1 is added there

- [ ] **Step 1: Implement** forms posting to `/api/v1/auth/setup|login` (email, password ≥12 hint + client-side check mirroring server validation); on success navigate to `/issues`; server error messages rendered inline (including rate-limit 429 text). Logout button in shell (POST `/auth/logout` → `/login`).
- [ ] **Step 2: Verify manually** against local server (fresh DB): `/setup` creates account and lands on `/issues`; second visit to `/setup` → server 404 → guard redirects to `/login`; wrong password shows 401 message.
- [ ] **Step 3: Typecheck + build; commit.** `git commit -m "feat: setup + login pages with session guard flow"`.

### Task 5.3: Issues list (mobile) + issue detail

**Files:**
- Create: `src/web/pages/IssuesPage.tsx`, `src/web/pages/IssueDetailPage.tsx`, `src/web/components/IssueCard.tsx`, `StatusPill.tsx`, `PriorityPill.tsx`, `RepoChips.tsx`, `PrChips.tsx`, `IssueForm.tsx`, `Timeline.tsx`
- Test: none unit-level (UI); verified by the Phase 5 manual pass + typecheck/build. (Components are presentational over the pinned `IssueListItem`/`IssueDetail` shapes from contracts.)

**Interfaces (consumes REST contracts exactly):** list uses `GET /api/v1/issues` with query params `projectId,status,repositoryId,assigneeKind,search`; filter UI = project chips row + status select + "Assigned to agent" (assigneeKind=agent) toggle + search input; card shows key, title, status pill, priority pill, repo chips, agent badge when `assigneeKind==='agent'`. Detail uses `GET /api/v1/issues/key/:key`: markdown description + acceptance criteria, big-touch status changer (five status buttons, `PATCH`), priority/labels edit in `IssueForm`, repo add/remove (`PUT …/repositories`), manual PR link form (URL input + optional repository select → `POST …/pull-requests`), PR chips colored by state linking out to `url`, timeline (comments with author kind, activities as system lines) + comment composer. All mutations refetch detail on success; errors surface the server message inline.

- [ ] **Step 1: Implement** components + both pages per Interfaces (mobile-first: list stacks vertically, detail status buttons are full-width rows on small screens).
- [ ] **Step 2: Verify:** dev server + seeded data — filter each dimension, open detail, change status, add/remove repo, post comment, paste a PR URL (chip appears, links out).
- [ ] **Step 3: Typecheck + build; commit.** `git commit -m "feat: mobile issues list + detail (markdown, status, repos, comments, PR chips)"`.

### Task 5.4: Projects + Repositories pages (incl. GitHub picker)

**Files:**
- Create: `src/web/pages/ProjectsPage.tsx`, `src/web/pages/RepositoriesPage.tsx`

**Interfaces:** Projects: create/edit form (name, slug, key_prefix on create only — disabled with hint on edit, description, `on_pr_merged` select, default repositories multi-select from `GET /repositories`). Repositories: manual create/edit form (name, slug, git_url, folder_hint, default_branch, description); GitHub section: `GET /api/v1/github/status` gates the "Add from GitHub" flow — installationId input + list from `GET /api/v1/github/installations/:id/repositories`, checkbox-select → `POST /api/v1/github/import-repositories`, then refetch list; when status says unconfigured, show the env-setup hint instead of the picker.

- [ ] **Step 1: Implement** both pages per Interfaces.
- [ ] **Step 2: Verify:** create project+repo via UI; edit `folder_hint`; picker against fake-client backend renders repos and imports (real GitHub App import verified in Task 6.2 smoke with the user's installation, or via fake client locally).
- [ ] **Step 3: Typecheck + build; commit.** `git commit -m "feat: projects + repositories pages with GitHub repo picker"`.

### Task 5.5: Desktop kanban board + Cmd/Ctrl+K quick-create

**Files:**
- Create: `src/web/pages/BoardPage.tsx`, `src/web/components/QuickCreate.tsx`, `src/web/components/BoardColumn.tsx`
- Modify: `src/web/App.tsx` (global Cmd+K mount from 5.1)

**Interfaces:** Board: `GET /api/v1/issues` (project filter via chips) grouped into columns `backlog|todo|in_progress|review|done` (cancelled excluded per derived pin); HTML5 drag-and-drop (`draggable` cards, `dragover`/`drop` on columns) → `PATCH /api/v1/issues/:id {status}` with optimistic move + revert-and-toast on error; visible ≥1024px, below that the page links back to `/issues`. QuickCreate: dialog (project select defaulting to first, title required, description optional, priority select) → `POST /api/v1/issues`, then navigate to the new issue detail; opens from the global `+` button and `Cmd/Ctrl+K` (keydown listener ignoring repeats when typing in inputs is false — Cmd+K works everywhere except it must not hijack browser/OS chords beyond the K key itself).

- [ ] **Step 1: Implement** board + dialog per Interfaces.
- [ ] **Step 2: Verify:** desktop-width board: drag a card across columns (status persists after reload; failed request reverts), Cmd+K opens dialog, create lands on detail with the allocated `KEY-n`.
- [ ] **Step 3: Typecheck + build; commit.** `git commit -m "feat: desktop kanban board (drag-drop) + Cmd/Ctrl+K quick-create"`.

### Task 5.6: Settings page

**Files:**
- Create: `src/web/pages/SettingsPage.tsx`

**Interfaces:** MCP tokens: name input + create → shows `token` once in a dismissible panel with copy button and the "store it in your MCP client config, never commit it" warning; list shows name/created/last-used with revoke buttons (`DELETE /settings/api-tokens/:id`). GitHub App status card from `GET /api/v1/github/status`. Change-password form (current + new, ≥12) → `POST /auth/change-password`. Per-project `on_pr_merged` editing lives on Projects (Task 5.4) — Settings links there.

- [ ] **Step 1: Implement** per Interfaces.
- [ ] **Step 2: Verify:** create token → copy into a local MCP client config → `tools/list` succeeds; revoke → same call 401s; password change then re-login works.
- [ ] **Step 3: Typecheck + build; commit.** `git commit -m "feat: settings page (MCP tokens, GitHub status, password change)"`.

**Phase 5 gate:** `npm run build` green; full manual pass on a phone-sized viewport (list → detail → status change → comment) and desktop viewport (board drag, Cmd+K); spec §9 agent flow executed once end-to-end (UI creates issue with 2 repos → MCP claim → context → complete with PR URL).

### Phase 6 — Deploy & smoke (Milestone M6: Coolify-ready)

### Task 6.1: Dockerfile + compose + final env template

**Files:**
- Create: `Dockerfile`, `docker-compose.yml`, `.dockerignore`
- Modify: `.env.example` (final names only), `README.md` (deploy section)

**Interfaces:** Multi-stage Dockerfile: `node:22-alpine` build stage (`npm ci`, `npm run build` → `dist/web` + `dist/server`, prune/copy `migrations/`), runtime stage `node:22-alpine` running `node dist/server/index.js` as non-root `node` user, `EXPOSE 8787`, `HEALTHCHECK` hitting `/healthz`. Compose: `app` (build ., `env_file`/environment from Coolify, `depends_on: db` with healthcheck condition, restart unless-stopped) + `db` (`postgres:16-alpine`, `POSTGRES_*` from env `DATABASE_URL` components, volume `pgdata`, **no published ports**). `app.ts` static serving resolves `dist/web` relative to the built server file (via `import.meta.url`), not `process.cwd()`.

- [ ] **Step 1: Write files** per Interfaces; confirm SPA fallback excludes `/api`, `/mcp`, `/webhooks`, `/healthz` (unknown API paths → JSON 404, page routes → `index.html`).
- [ ] **Step 2: Verify locally:** `docker compose up --build` (throwaway env file) → `curl localhost:8787/healthz` ok; browser loads SPA; API login works; `docker compose down -v` clean.
- [ ] **Step 3: Commit.** `git commit -m "feat: multi-stage Dockerfile + Coolify compose (app + postgres:16-alpine)"`.

### Task 6.2: Coolify deploy smoke checklist + runbook

**Files:**
- Modify: `README.md` (Deployment section)

- [ ] **Step 1: Write the runbook:** create Coolify compose app from the repo; set envs (`DATABASE_URL` built from the `db` service, `SESSION_SECRET` generated, GitHub App values); attach domain (TLS via Coolify Let's Encrypt); register webhook URL `https://<domain>/webhooks/github` with the same secret in the GitHub App settings; optional Postgres backup schedule note (Coolify backups, spec §12).
- [ ] **Step 2: Execute the smoke (spec §11 deploy smoke):** build succeeds in Coolify, migrations apply on first boot, `/healthz` 200, `/setup` creates the account, login works, MCP `tools/list` with a Settings-issued token returns 14 tools, GitHub webhook test delivery (GitHub UI "redeliver" or signed fixture) returns 200 and links a test PR. Record request + observed response for each check in the task notes (log file before fixing anything that fails).
- [ ] **Step 3: Commit.** `git commit -m "docs: Coolify deploy runbook + smoke checklist"`.

### Task 6.3: Final verification

- [ ] **Step 1:** Run the full gate: `npm test && npm run typecheck && npm run build` — Expected: all green (integration tests against `TEST_DATABASE_URL`).
- [ ] **Step 2:** Fresh-DB boot test: `docker compose down -v && docker compose up --build -d` → setup → create project/repo/issue → MCP claim/context/complete → board shows the issue. Expected: every step succeeds on a cold volume.
- [ ] **Step 3:** Re-check spec coverage (§11 checklist mapping in the Self-Review section below) and confirm zero Phase-2/out-of-scope items were built.
- [ ] **Step 4: Commit** any fixes as `fix: final verification pass` (separate commit per fix).

## Self-Review

**1. Spec coverage** — §2 locked decisions → Global Constraints + Tasks 0.2/1.2/4.x. §3 architecture → `app.ts` single-process assembly (0.1), static+fallback (6.1), service layer (Phases 2–3). §4 data model → schema enumerated in File Structure, built in 0.2. §5 GitHub App → 4.1 (client/token), 4.2 (picker), 4.3 (webhook + 4 linking paths + merge rule + idempotency), 4.4 (path 3 verification). §6 MCP → 3.1 transport/auth, 3.2 all 14 tools + star tool + prompt, 3.3 client configs. §7 UI → 5.1–5.6 (all six routes + board + Cmd+K). §8 auth/security → 1.1–1.3 + secureHeaders/CSRF/rate-limit (1.2). §9 agent flow → exercised at Phase 5 gate + 6.3. §10 phases → Phase 2 items explicitly excluded in Global Constraints; no task implements them. §11 tests → unit (key allocation is integration-asserted in 2.4, parsers 2.3, merge rule 2.5, hashing 1.1), integration (auth 1.2, MCP 3.1/3.2, webhook fixtures 4.3, picker mock 4.2), deploy smoke 6.2. §12 deployment → 6.1/6.2. §13 risks → token-in-config warning (3.3, 5.6), webhook idempotency (4.3 tests).

**2. Placeholder scan** — no task defers unspecified behavior: unspecified library surfaces (MCP package paths, prompt registration, `argon2` options, GitHub App auth calls) are each gated by an explicit Context7 step with a token budget and a recording requirement, and the owned interfaces around them (transport invariant, `GitHubAppClient`, tool schemas) are pinned so the gate cannot change the design. Derived pins are labeled as such in Global Constraints.

**3. Type consistency** — service signatures in Service Contracts are the single source used by every task's Interfaces; MCP snake_case inputs map to those camelCase service inputs in exactly one layer (`mcp/tools.ts`); `IssueDetail.timeline` is the only detail shape referenced by REST (5.3) and MCP `get_issue` (3.2); PR service function names (`linkPullRequestByUrl`, `linkPullRequest`, `upsertGithubPullRequest`, `applyPullRequestMerged`) are identical in 2.4, 2.5, 3.2, 4.3, 4.4.

## Execution Handoff

Plan complete and saved to `docs/superpowers/plans/2026-12-13-taskboard.md`. Two execution options after approval:

**1. Subagent-Driven (recommended)** — fresh subagent per task, review between tasks, fast iteration. Matches the per-task token caps above.

**2. Inline Execution** — execute tasks in this session using executing-plans, batch execution with checkpoints.

Approval of this plan (and choice of option 1 or 2) is required before any scaffold/code/commit lands.
