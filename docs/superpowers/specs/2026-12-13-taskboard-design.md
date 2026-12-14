# Taskboard — Design Spec

- **Date:** December 13, 2026
- **Status:** Design approved, spec review pending
- **Scope:** Self-hosted issue tracker (Coolify) + MCP server for personal use

## 1. Summary

Centralized task management for multiple scattered repos/projects. Each issue can be
linked to one or more repos. Issues can be created from the web UI (mobile-first), and
AI agents (Cursor / Claude Code) can read and update the same issues over a remote MCP
endpoint. Code is written in local repos on the agent's machine; the server never clones
or writes code — it knows repos only by name/context.

The GitHub App integration registers repos with their GitHub identity and provides PR
linking + status sync, like Linear.

## 2. Locked decisions

| Topic | Decision |
|---|---|
| Architecture | Self-hosted, a single `app` container + Postgres on Coolify |
| User | Single user (personal). No registration; one account on first setup |
| Repo model | Global repo records; issue↔repo is many-to-many; default repos per project |
| Repo→folder mapping | Name + optional `folder_hint` field; returned to the MCP agent, the server never touches files |
| Auth | In-app email + password login (Argon2id, session cookie) + a separate MCP bearer token |
| GitHub | GitHub App: repo picker + `pull_request` webhook sync in the MVP |
| Where code is written | Cursor / Claude Code on the agent's machine (local repos) |
| MCP transport | Streamable HTTP (`/mcp`), protected by a bearer token, stateless |

Deliberately out of scope: multi-user/permissions, two-way GitHub Issues sync,
server-side repo cloning, an automatic (headless) agent runner, push notifications.

## 3. Architecture

```
Mobile/desktop browser ─┐
Cursor (mcp.json) ───────┼─ HTTPS ─→ app container ─→ Postgres
Claude Code (.mcp.json) ─┘            │
                                      └─ GitHub API (App installation token)
GitHub webhook ─────────────────────→ POST /webhooks/github
```

- **Stack:** TypeScript, Node 22, a **Hono** server + a **Vite/React SPA** (same process,
  static files served by Hono), **Drizzle ORM** + **Postgres**.
- **Service layer:** Business logic lives in a single layer; REST (`/api/v1/*`) and the MCP tools
  call the same services. Everything doable in the UI can also be done over MCP.
- **Single container:** The built SPA + API + MCP are in the same Docker image. Coolify compose:
  `app` (domain + TLS in Coolify) + `db` (`postgres:16-alpine`, `pgdata` volume, port closed externally).
- Migrations run idempotently at app startup. `GET /healthz` is the health check.
- Next.js was deliberately not chosen: SSR is not needed (a personal app behind login), the
  MCP SDK's HTTP transport works most smoothly in a standalone server, and the image stays light.

## 4. Data model

- `users` — a single row: email, `password_hash` (Argon2id).
- `sessions` — opaque token hash, last used, expiry (30 days).
- `api_tokens` — MCP tokens: name, `token_hash` (SHA-256), last used, revocation time.
  The plaintext token is shown only once, at creation time.
- `projects` — name, slug, description, `key_prefix` (2–5 uppercase letters, unique across projects;
  e.g. `IS`), `issue_counter` (atomically incremented counter), `on_pr_merged` setting (`none` | `review` | `done`, default `review`).
- `repositories` — name/slug, `git_url?`, `folder_hint?` (folder name or path template),
  `default_branch`, description/stack note (markdown), `github_repo_id?`, `github_full_name?`
  (`owner/name`), `github_installation_id?`. Manual registration without GitHub is also supported.
- `project_repositories` — the project's default repos (project_id, repository_id).
- `issues` — project_id, key (`{PREFIX}-{n}`, unique within a project), title,
  `description_md`, `acceptance_criteria_md?`, status, priority, labels (text array),
  `assignee_kind` (`unassigned` | `user` | `agent`), timestamps.
  Status enum: `backlog | todo | in_progress | review | done | cancelled`.
  Priority enum: `urgent | high | medium | low | none`.
- `issue_repositories` — issue↔repo link (issue_id, repository_id).
- `pull_requests` — repository_id, number (nullable for manual URL links), title, url,
  state (`open | merged | closed`), branch, author login. Unique: (repository_id, number).
- `issue_pull_requests` — issue↔PR link (issue_id, pull_request_id), unique pair.
- `comments` — issue_id, `author_kind` (`user` | `agent` | `github`), `body_md`.
- `activities` — issue_id, kind (`created | status_changed | repo_linked | pr_linked | pr_merged`),
  payload (jsonb), timestamps. Merged with comments in the UI timeline.

## 5. GitHub App integration

- **Permissions (minimal):** Metadata (read), Pull requests (read). Webhook: `pull_request`.
- **Repo registration:** In the UI, "Add from GitHub" → the App installation's repos are listed,
  and the selected ones are saved with their `full_name`, URL, and default branch. The installation token is produced only
  server-side, via the App JWT → installation token flow; the private key and webhook
  secret live in the Coolify env and never reach the agent/browser.
- **PR linking paths:**
  1. *Branch name:* the `{KEY}-{slug}` pattern (e.g. `IS-15-fix-auth`) — the webhook links from the branch name.
  2. *PR description/title:* links if the issue key appears (regex `\b{PREFIX}-\d+\b`, case-insensitive).
  3. *Manual:* a PR URL is pasted in the UI; if the repo is linked to GitHub, the server verifies it via the API.
  4. *Agent:* the `link_pull_request` tool — links as soon as the PR is opened (no waiting for webhook delay).
- **Webhook handling:** `X-Hub-Signature-256` HMAC verification is mandatory. Events:
  `opened`/`reopened`/`synchronize` → PR upsert + linking; `closed` + `merged=true` →
  state `merged`, a `pr_merged` activity, and the issue status is updated to `review`
  (default) or `done` according to the project setting (`done`/`cancelled` issues are not touched).
  For idempotency on redeliveries: no duplicate records are created, thanks to the PR upsert + the unique (issue, PR) link.
- **Boundary:** No GitHub Issues sync. PR CI/check status is out of MVP scope (phase 2).

## 6. MCP server

- **Endpoint:** `POST/GET /mcp`, Streamable HTTP (stateless), `Authorization: Bearer <token>` required.
  Without a token or with an invalid token: 401. All tool inputs are validated with zod schemas; errors return
  structured messages that the agent can correct and retry with.
- **Tools:**

  | Group | Tools |
  |---|---|
  | Projects | `list_projects`, `create_project` |
  | Repositories | `list_repositories`, `register_repository`, `update_repository` |
  | Issues | `create_issue`, `list_issues`, `get_issue`, `update_issue`, `add_comment`, `claim_issue`, `complete_issue` |
  | PR | `link_pull_request` |

  `create_issue`: project, title, description, acceptance criteria, `repository_ids[]`,
  label/priority. `list_issues`: project/status/repo/assignee filters + search.
  `complete_issue`: summary + PR URLs; also adds a custom completion note as a comment.
- ⭐ **`get_issue_context(issue_key)`** — the agent's main tool, in a single response:
  issue (key, title, description, acceptance criteria, status, priority) +
  repositories (name, `github_full_name?`, `folder_hint?`, default branch) +
  linked pull requests (state, url, branch) + recent comments +
  **instruction block:** *"Work only in the repositories listed above. In each repository, create a branch named `{KEY}-<slug>`.
  Mention the issue key in the PR description. Run the tests. Report progress with `add_comment`;
  when finished call `complete_issue` with the PR links. If `folder_hint` is missing, find the folder in the workspace
  with the same name as the repository slug; if you cannot find it, ask the user."*
- The same content is also served as an MCP **Prompt** (`work_on_issue`).
- **Client config:** the remote HTTP server definition (url + header) in Cursor's `mcp.json` and Claude Code's `.mcp.json`.
  The token lives in the config file on the machine; the setup notes state that it must not be
  committed to the repo.

## 7. UI

A mobile-first responsive SPA. Pages: `/login`, `/setup` (only on first setup),
`/issues`, `/projects`, `/repositories`, `/settings`.

- **Mobile:** project chips, a filterable (project/status/"assigned to agent"/search) issue card
  list — key, title, status, priority, repo chips, agent label. Detail: markdown
  reading, a large touch-friendly status changer, add/remove repo, writing comments, PR chips
  (colored by status, opening in GitHub on tap). A quick-create button on every page.
- **Desktop:** the same list + a drag-and-drop kanban board with status columns;
  `Cmd/Ctrl+K` quick issue creation.
- **Repositories page:** the "Add from GitHub" flow + manual repo addition, `folder_hint` editing.
- **Settings:** create/revoke MCP tokens, GitHub App connection status, the per-project
  `on_pr_merged` setting, change password.

## 8. Auth and security

- Single user; the first-setup endpoint (`/setup`) is closed (404) while a user exists.
- Passwords are hashed with Argon2id, minimum 12 characters.
- Session: an opaque token, hashed in the DB; cookie `httpOnly; Secure; SameSite=Lax; Path=/`.
- CSRF: SameSite + a double-submit CSRF token header on mutations.
- Login rate limiting (IP + email, e.g. 5 attempts in 15 minutes), security headers (Hono secureHeaders).
- The MCP token is independent of the session: if it leaks, only the token is revoked and the account is unaffected.
  The DB stores a SHA-256 hash; the token is a `tb_` prefix + 32 random bytes.
- Secrets (SESSION_SECRET, GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET,
  DATABASE_URL) live in the Coolify env; the repo holds only `.env.example` (a valueless template).
- TLS via Coolify (Let's Encrypt). No additional paid service.

## 9. End-to-end agent flow (multi-repo example)

1. The user registers a project + repos from the UI (`api` from GitHub, `web` manually with a hint).
2. An issue is created (`IS-15`), two repos are linked — from the UI or via the agent's `create_issue`.
3. The user says *"work on IS-15"* in Cursor/Claude Code; the agent calls `claim_issue`
   (status `in_progress`, assignee: agent).
4. The agent gets `get_issue_context`; finds the local folders from the hints and, in each one,
   works on the `IS-15-<slug>` branch and runs the tests.
5. The agent opens a PR in each repo and calls `link_pull_request`; the webhook also links the same PRs
   (idempotent). Two PR chips appear in the UI.
6. The agent finishes with `add_comment` + `complete_issue`. When the PR is merged, the webhook moves the issue
   to the `review` status per the default rule.

## 10. Phases

- **MVP:** Auth + MCP token, project/repo/issue CRUD, the GitHub repo picker, MCP tools +
  the `work_on_issue` prompt, PR webhook sync (the `on_pr_merged` rule), the mobile
  list + detail, the desktop board, the Coolify compose deploy.
- **Phase 2:** PR CI/check status chips, linking from commit messages, a PWA manifest,
  JSON export/import, issue relations (e.g. blocked-by), a light theme.
- **Out of scope:** the items listed in Section 2 above.

## 11. Test strategy

- **Unit:** issue key generation (counter + prefix), the PR linking parser (branch name/description),
  the merge→status rule, token/session hashing.
- **Integration:** API + auth flows, MCP tools (in-memory test with the SDK client),
  webhook signature verification + idempotency (with fixture payloads), the repo picker with a mocked GitHub API.
- **Deploy smoke:** build + migration + `/healthz` + login + MCP `tools/list` on Coolify.

## 12. Deployment (Coolify)

- A single repo, a single Dockerfile (multi-stage: web build + server build, a single Node runtime).
- Compose: `app` + `db`; only `app` is exposed to the domain. The env template is in `.env.example`.
- Migrations run at startup. Postgres backups via Coolify's backup scheduling (optional setting).

## 13. Risks and notes

- The MCP token sits in plaintext in config files on agent machines — an acceptable risk for personal use;
  revoking the token provides immediate protection. Configs must not enter the repo.
- `folder_hint` may contain an absolute path; this information is returned to the agent only via an authenticated MCP call.
- The GitHub App only sees the organization/account repos installed by the user;
  repos outside the installation scope are added via manual registration.
- Webhook deliveries can repeat; idempotency is ensured by the unique constraints in Section 5.
