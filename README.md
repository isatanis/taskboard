# Taskboard

## MCP client setup

Taskboard exposes a remote MCP server over HTTP at `https://<host>/mcp`. MCP clients connect with an `Authorization: Bearer tb_…` header using an API token created for your account.

### 1. Create an API token

Create one in the UI under **Settings → API tokens** (the plaintext token is shown once, at creation), or through the API with a logged-in session:

- `POST /api/v1/settings/api-tokens` with JSON body `{ "name": "<token name>" }`
- Send the session cookie (`tb_session`) from your logged-in browser session, plus the `tb_csrf` cookie value in the `x-csrf-token` header (required for `/api/v1/*` mutations)

```bash
curl -X POST https://<host>/api/v1/settings/api-tokens \
  -H 'Content-Type: application/json' \
  -H 'x-csrf-token: <tb_csrf cookie value>' \
  -b 'tb_session=<session cookie value>' \
  -d '{"name":"Cursor on my laptop"}'
```

A successful request returns `201` with `{ "id", "name", "token" }`. The plaintext `token` (prefixed `tb_`) is shown **once** — copy it immediately. Only its hash is stored server-side, so it cannot be retrieved again later.

### 2. Configure your MCP client

Replace `<host>` with your Taskboard host and `tb_…` with the token from step 1.

Cursor (`mcp.json`):

```json
{
  "mcpServers": {
    "taskboard": {
      "url": "https://<host>/mcp",
      "headers": {
        "Authorization": "Bearer tb_…"
      }
    }
  }
}
```

Claude Code (`.mcp.json`):

```json
{
  "mcpServers": {
    "taskboard": {
      "type": "http",
      "url": "https://<host>/mcp",
      "headers": {
        "Authorization": "Bearer tb_…"
      }
    }
  }
}
```

> **Warning: config files hold your plaintext token.** Both `mcp.json` and `.mcp.json` contain the raw `tb_…` token in the `Authorization` header. Never commit these files (or a project-local copy of them) to git — keep them local only and make sure they are excluded from version control. Anyone with the file has full MCP access as you; if a token leaks, revoke it and create a new one.

### 3. Work on an issue from your client

- **`work_on_issue` prompt:** invoke the `work_on_issue` prompt with an `issue_key` argument (for example `IS-1`). It loads the issue context and presents it as a ready-to-work message: the issue, its repositories (with folder hints), linked pull requests, recent comments, and the instruction block.
- **`get_issue_context` tool:** call the `get_issue_context` tool with `{ "issue_key": "IS-1" }` to fetch the same context programmatically and include it in your workflow.

## Deployment (Docker / Coolify)

`docker-compose.yml` runs two services: `app` (the Hono server, which also
serves the built SPA from `dist/web`) and `db` (`postgres:16-alpine`, data in
the `pgdata` volume, no published port). The app waits for the database to be
healthy, runs Drizzle migrations on boot, and listens on `PORT` (default
`8787`). Migrations are read from `./migrations` relative to the working
directory, so run the built server from the app root (`node
dist/server/index.js`); the Dockerfile sets `WORKDIR /app` and copies
`migrations/` there.

### Environment

Set these variables (see `.env.example` for the full list):

- `SESSION_SECRET` — required; the server refuses to start without it.
- `POSTGRES_PASSWORD` — required by Postgres; use a strong, unique value
  made only of URL-safe characters: `A-Za-z0-9` and `- . _ ~`. Avoid
  `# ? % @ : /` in this password: Compose interpolates it raw into
  `DATABASE_URL` (`postgres://user:<password>@db:5432/db`), so those
  characters truncate or misparse the URL while Postgres itself uses the
  raw value, causing opaque first-deploy authentication failures.
- `POSTGRES_USER` / `POSTGRES_DB` — default to `taskboard`.
- `PORT` — defaults to `8787`.
- `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET` —
  optional. The private key may be a PEM with newlines escaped as literal
  `\n`. Leave all three empty to run without the GitHub integration.

In Coolify, set these as environment variables on the application — do not
commit a `.env` file. In Compose, `DATABASE_URL` is built automatically from
the `POSTGRES_*` values and points at the `db` service.

> **Coolify port routing:** the `app` service publishes
> `127.0.0.1:${PORT:-8787}:${PORT:-8787}` (loopback only) so local
> `docker compose` works with `curl localhost:8787/...` without exposing
> the app on all interfaces; Coolify's proxy is the entry point. For
> Coolify's container-port/domain routing you may remove that `ports:`
> publish and rely on `expose:`/domain routing to the container port
> instead — do not keep both if the host port collides. (This changes
> only the local Compose file; the app itself still listens on `PORT`
> inside the container.)

### Run locally

```bash
cp .env.example .env   # then fill in SESSION_SECRET and POSTGRES_PASSWORD
docker compose up --build
curl localhost:8787/healthz
```

Stop with `docker compose down`. Add `-v` only when you intend to delete the
database volume as well.

### Health check

`GET /healthz` returns `200 {"status":"ok"}` and is what the image
`HEALTHCHECK` polls.

### Coolify deploy (runbook)

Operator steps for the first real deploy. The local-equivalent smoke
(`docker compose up --build` with throwaway env values) already verified
the build, cold-boot migrations, auth flow, MCP tools, and the signed
webhook path — see the split checklist at the end of this section for
what still needs a real Coolify/GitHub at deploy time.

1. **Create the app in Coolify.** Add a new resource → Docker Compose →
   point it at this repository (branch with `docker-compose.yml` +
   `Dockerfile`). Coolify builds the `app` image and starts both services
   (`app` + `db`); `app` waits for `db` to be healthy, runs migrations on
   boot, and serves traffic. Do not commit a `.env` file: set every
   variable below in Coolify's environment settings for the app.

2. **Set environment variables:**

   | Variable | Value |
   |---|---|
   | `SESSION_SECRET` | Required. Generate a long random value, e.g. `openssl rand -hex 32`. The server refuses to start without it. |
   | `POSTGRES_PASSWORD` | Required by Postgres. Strong and unique, **URL-safe characters only** (`A-Za-z0-9` and `- . _ ~`) — see the warning above: Compose interpolates it raw into `DATABASE_URL`, so `# ? % @ : /` break the URL while Postgres uses the raw value. |
   | `POSTGRES_USER` / `POSTGRES_DB` | Optional; default to `taskboard`. |
   | `PORT` | Optional; default `8787` (the container port Coolify routes to). |
   | `DATABASE_URL` | Do **not** set it in Coolify/Compose: it is built automatically as `postgres://<POSTGRES_USER>:<POSTGRES_PASSWORD>@db:5432/<POSTGRES_DB>` pointing at the `db` service. (It is only set directly when running the server outside Compose.) |
   | `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET` | Optional; set all three to enable the GitHub integration (step 4). The private key may be a PEM with newlines escaped as literal `\n`. Leave all three empty to run without GitHub. |

3. **Attach the domain (TLS via Coolify).** Assign your domain to the
   `app` service in Coolify and let Coolify terminate TLS (Let's Encrypt
   is automatic). Only the `app` service is exposed; `db` publishes no
   port. The default `ports:` publish is loopback-only
   (`127.0.0.1:${PORT:-8787}:...`); if Coolify routes by container
   port/domain, remove `ports:` from the `app` service and rely on
   `expose:`/domain routing to the container port (the note above) —
   the app itself still listens on `PORT` inside the container.

4. **Create and register the GitHub App** (only needed for the GitHub
   integration; skip if you leave the `GITHUB_*` variables empty):
   - On GitHub: **Settings → Developer settings → GitHub Apps → New
     GitHub App**. Set the homepage URL to `https://<domain>`.
   - **Webhook:** set the webhook URL to
     `https://<domain>/webhooks/github` and the webhook secret to the
     same value as `GITHUB_WEBHOOK_SECRET` in Coolify; subscribe to the
     **Pull requests** (`pull_request`) event only.
   - **Permissions (minimal):** Repository permissions → **Metadata:
     Read** (GitHub marks this required) and **Pull requests: Read**.
     Nothing else.
   - **Generate a private key** (`.pem` download), then set
     `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, and
     `GITHUB_WEBHOOK_SECRET` in Coolify env. The private key and webhook
     secret live only in Coolify env — never in the repo.
   - **Install the app** on the account/organization and select the
     repositories Taskboard should see (the installation id then shows
     up under Settings → GitHub in the UI).
   - **Test the webhook:** open (or redeliver the `pull_request` event
     for) a real PR whose branch or title/body mentions an issue key
     (e.g. branch `IS-15-fix-auth`). GitHub's delivery log should show
     `200`, and the PR appears linked on that issue. An unsigned or
     wrongly-signed delivery is rejected with `401`.

5. **First smoke after deploy** (at the real domain):
   `curl https://<domain>/healthz` → `200 {"status":"ok"}`;
   open `https://<domain>/` → `/setup` creates the first account;
   log in; create an MCP token under **Settings → API tokens**; put it
   in your Cursor/Claude MCP client config (see "MCP client setup"
   above — never commit that config) and confirm the client lists the
   tools; register a repository and check an issue's context.

6. **Backups (optional).** Schedule Postgres backups for the `db`
   service using Coolify's database backup scheduling (spec §12). The
   data lives in the `pgdata` volume; note that `docker compose down -v`
   / redeploying with a fresh volume deletes it.

### First Coolify deploy — operator checklist

**Done locally** (Task 6.2 local-equivalent smoke, `docker compose up
--build` with throwaway env values on a fresh volume):

- [x] Image build succeeds; both containers healthy.
- [x] Migrations apply on first (cold) boot — all tables created.
- [x] `GET /healthz` → `200 {"status":"ok"}`; SPA served at `/`.
- [x] `GET /api/v1/auth/setup-state` → `{"needsSetup":true}`; setup
  (`201`), login (`200`), and `GET /auth/me` all work. (Note: session
  cookies are `Secure`, so over plain `http://localhost` smoke scripts
  must extract them from `Set-Cookie` headers and replay them manually;
  behind the HTTPS Coolify domain the browser handles this normally.)
- [x] Settings-issued MCP token: `tools/list` returns 14 tools;
  `get_issue_context` returns the seeded issue, its repositories, and
  the instruction block.
- [x] Signed webhook fixture delivery → `200 {"ok":true}` and PR 42
  linked on the seeded issue; unsigned delivery → `401`.

**Operator at deploy** (needs the real Coolify instance/domain/GitHub):

- [ ] Create the Compose app in Coolify from this repo; set the env
  vars from step 2 (generated `SESSION_SECRET`, URL-safe
  `POSTGRES_PASSWORD`; `DATABASE_URL` is built from the `db` service).
- [ ] Attach the domain; confirm TLS (Let's Encrypt) and container-port
  routing work (`https://<domain>/healthz` → 200 over the public URL).
- [ ] Create/install the real GitHub App (Metadata read + Pull requests
  read, `pull_request` webhook at `https://<domain>/webhooks/github`
  with the shared secret); run GitHub's test delivery/redelivery and
  verify the PR chip on the issue.
- [ ] Browser smoke at the domain: `/setup`, login, create a real MCP
  token in Settings, paste it into the real Cursor/Claude config, and
  confirm `tools/list` from the client.
- [ ] (Optional) Enable the Coolify Postgres backup schedule for `db`.
