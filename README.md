# Taskboard

## MCP client setup

Taskboard exposes a remote MCP server over HTTP at `https://<host>/mcp`. MCP clients connect with an `Authorization: Bearer tb_…` header using an API token created for your account.

### 1. Create an API token

There is no Settings UI for tokens yet (it lands in Task 5.6), so create one through the API with a logged-in session:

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
> `${PORT:-8787}:${PORT:-8787}` so local `docker compose` works with
> `curl localhost:8787/...`. For Coolify's container-port/domain routing
> you may remove that `ports:` publish and rely on `expose:`/domain
> routing to the container port instead — do not keep both if the host
> port collides. (This changes only the local Compose file; the app
> itself still listens on `PORT` inside the container.)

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
