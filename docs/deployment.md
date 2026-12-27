# Deployment (Docker / Coolify)

`docker-compose.yml` runs two services: `app` (the Hono server, which also serves the built SPA from `dist/web`) and `db` (`postgres:16-alpine`, data in the `pgdata` volume, no published port). The app waits for the database to be healthy, runs Drizzle migrations on boot, and listens on `PORT` (default `8787`). Migrations are read from `./migrations` relative to the working directory, so run the built server from the app root (`node dist/server/index.js`); the Dockerfile sets `WORKDIR /app` and copies `migrations/` there.

## Environment

Variable definitions, defaults, and the URL-safe password rule live in [Configuration](configuration.md). In short, for Compose or Coolify:

- Set `SESSION_SECRET`. The server refuses to start without it.
- Set `POSTGRES_PASSWORD` to a strong unique value using only URL-safe characters: `A-Za-z0-9` and `- . _ ~`. Avoid `# ? % @ : /`. Compose interpolates the password raw into `DATABASE_URL` (`postgres://user:<password>@db:5432/db`), so those characters truncate or misparse the URL while Postgres itself uses the raw value, causing opaque first-deploy authentication failures.
- `POSTGRES_USER` and `POSTGRES_DB` default to `taskboard`.
- `PORT` defaults to `8787`.
- `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, and `GITHUB_WEBHOOK_SECRET` are optional. The private key may be a PEM with newlines escaped as literal `\n`. Leave all three empty to run without the GitHub integration. Empty values count as unset.
- Do **not** set `DATABASE_URL` in Compose or Coolify. Compose builds it from the `POSTGRES_*` values and points it at the `db` service. Set `DATABASE_URL` only when running the server outside Compose.

In Coolify, set these as environment variables on the application — do not commit a `.env` file.

> **Coolify port routing:** the `app` service publishes `127.0.0.1:${PORT:-8787}:${PORT:-8787}` (loopback only) so local `docker compose` works with `curl localhost:8787/...` without exposing the app on all interfaces; Coolify's proxy is the entry point. For Coolify's container-port/domain routing you may remove that `ports:` publish and rely on `expose:`/domain routing to the container port instead — do not keep both if the host port collides. (This changes only the local Compose file; the app itself still listens on `PORT` inside the container.)

## Run locally

```bash
cp .env.example .env   # then fill in SESSION_SECRET and POSTGRES_PASSWORD
docker compose up --build
curl localhost:8787/healthz
```

Stop with `docker compose down`. Add `-v` only when you intend to delete the database volume as well.

A first-time browser visit and `/setup` are covered in [Getting started](getting-started.md).

## Health check

`GET /healthz` returns `200` and `{"status":"ok","commit":<sha or null>}`. That is the path the image `HEALTHCHECK` polls (`wget` against `http://127.0.0.1:$PORT/healthz` inside the container). `commit` is the `SOURCE_COMMIT` environment variable (`null` when unset); see [Post-deploy QA](#post-deploy-qa-and-the-health-url).

## Shutdown

On `SIGTERM` or `SIGINT` the server drains and exits, and it keeps accepting and serving requests while it does. A reverse proxy such as Coolify's Traefik goes on routing to the old container until that container dies, so a listener closed early turns that traffic into `502`s. Background work includes a request handler or MCP tool whose client has disconnected and the conflict check a merge webhook starts. As soon as no request is in flight and that work has finished, the server closes the listener and every remaining connection, closes the database pool, and exits `0`; idle keep-alive connections and connections that never sent a request do not hold it. Responses sent during the drain carry `Connection: close`. A pending `wait_for_work` long poll returns its normal `{ revision, changed: false }` hint instead of hanging until the 15-second cap, and an open event stream (`GET /mcp` or `GET /api/v1/events`) is ended. The push watcher stops scheduling new ticks and finishes a tick already running; delayed factory-merge rechecks that have not started are dropped (they are in-memory only). A second signal, or the 8-second limit (which continuous overlapping traffic can also reach), ends the process immediately with a non-zero code. The limit is below Docker's default 10-second stop timeout, so the server exits before `SIGKILL`.

## Post-deploy QA and the health URL

When a project's factory settings carry a QA health URL and app URL, the factory waits for the deployed app to report the merged commit, or a newer one that contains it, before a deploy check or a full QA runs. **Your app must expose the commit it runs on the health URL**: `GET <healthUrl>` answers `200` with JSON `{"commit":"<full or 7+ character sha>"}`. This is the only per-project app change; no Coolify API token or webhook is used. In Coolify the value comes from the predefined `SOURCE_COMMIT` variable, which you pass to the app process (verify it is available to the application at runtime: Compose passes it through as in this repository's `docker-compose.yml`, and a plain Dockerfile application needs it as an `ENV`/build argument). Taskboard does this itself, so a Taskboard project can QA Taskboard changes by using `https://<domain>/healthz` as the health URL. If no such commit is reported within the deploy timeout, the QA order is held as `deploy_not_observed`; see [Runner](runner.md#troubleshooting).

## Coolify deploy

1. **Create the app in Coolify.** Add a new resource → Docker Compose → point it at this repository (branch with `docker-compose.yml` and `Dockerfile`). Coolify builds the `app` image and starts both services (`app` and `db`); `app` waits for `db` to be healthy, runs migrations on boot, and serves traffic. Do not commit a `.env` file: set every variable in Coolify's environment settings for the app.

2. **Set environment variables.** Full meanings and defaults: [Configuration](configuration.md). Coolify-specific values:

   | Variable | Value in Coolify |
   |---|---|
   | `SESSION_SECRET` | Required. Generate a long random value, for example `openssl rand -hex 32`. The server refuses to start without it. |
   | `POSTGRES_PASSWORD` | Required by Postgres. Strong and unique, **URL-safe characters only** (`A-Za-z0-9` and `- . _ ~`). Compose interpolates it raw into `DATABASE_URL`, so `# ? % @ : /` break the URL while Postgres uses the raw value. |
   | `POSTGRES_USER` / `POSTGRES_DB` | Optional; default to `taskboard`. |
   | `PORT` | Optional; default `8787` (the container port Coolify routes to). |
   | `DATABASE_URL` | Do **not** set it. Compose builds `postgres://<POSTGRES_USER>:<POSTGRES_PASSWORD>@db:5432/<POSTGRES_DB>` pointing at the `db` service. Set `DATABASE_URL` directly only when running the server outside Compose. |
   | `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET` | Optional; set all three to enable the GitHub integration (step 4). The private key may be a PEM with newlines escaped as literal `\n`. Leave all three empty to run without GitHub. |
   | `SOURCE_COMMIT` | Optional. Coolify provides it automatically as a predefined variable; Compose passes it to the app container and `GET /healthz` reports it as `commit`. Leave it alone unless you deploy outside Coolify. |
   | `TASKBOARD_WAIT_FOR_WORK_ENABLED` | Optional hints-only long-poll wake-up (see [Runner](runner.md)). Exact value `true` enables it; anything else (including empty) keeps it off. Compose passes it through to the app container. |

3. **Attach the domain (TLS via Coolify).** Assign your domain to the `app` service in Coolify and let Coolify terminate TLS (Let's Encrypt is automatic). Only the `app` service is exposed; `db` publishes no port. The default `ports:` publish is loopback-only (`127.0.0.1:${PORT:-8787}:...`); if Coolify routes by container port/domain, remove `ports:` from the `app` service and rely on `expose:`/domain routing to the container port (the note above) — the app itself still listens on `PORT` inside the container.

4. **Create and register the GitHub App** (only for the GitHub integration; skip this if you leave the `GITHUB_*` variables empty). Behavior of linking and `onPrMerged` is documented in [GitHub integration](github-integration.md).

   - On GitHub: **Settings → Developer settings → GitHub Apps → New GitHub App**. Set the homepage URL to `https://<domain>`.
   - **Webhook:** set the webhook URL to `https://<domain>/webhooks/github` and the webhook secret to the same value as `GITHUB_WEBHOOK_SECRET` in Coolify; subscribe to the **Pull request** (`pull_request`), **Check suite** (`check_suite`), and **Status** (`status`) events.
   - **Permissions (minimal):** Repository permissions → **Metadata: Read** (GitHub marks this required) and **Pull requests: Read**. Nothing else for linking only. For independent-review posting and the factory merge also grant **Pull requests: Read and write**, **Contents: Read and write** (required to merge through the API), **Checks: Read**, and **Commit statuses: Read**. See [GitHub integration](github-integration.md#merge-and-ci-repair).
   - **Generate a private key** (`.pem` download), then set `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, and `GITHUB_WEBHOOK_SECRET` in Coolify env. The private key and webhook secret live only in Coolify env — never in the repo.
   - **Install the app** on the account or organization and select the repositories Taskboard should see. Installations then show up under **Settings → GitHub App** in the UI.
   - **Test the webhook:** open (or redeliver the `pull_request` event for) a real pull request whose branch, title, or body mentions an issue key (for example branch `IS-15-fix-auth`). GitHub's delivery log should show `200`, and the pull request appears linked on that issue. An unsigned or wrongly signed delivery is rejected with `401` before the body is parsed as JSON. Redelivering the same merged event is safe — the merge records once — and a late, older open/synchronize delivery after a merge is ignored. Merged deliveries also store a verified merge observation (the PR head SHA) automatically for managed delivery reconciliation; no extra webhook setup or operator action is needed beyond the steps above, and the migration carrying it applies on boot like every other migration. See [GitHub integration](github-integration.md).

5. **First check after deploy** (at the real domain): `curl https://<domain>/healthz` returns `200` and `{"status":"ok","commit":"<deployed sha>"}`. Open `https://<domain>/`. `/setup` creates the first account. Log in, create an MCP token under **Settings → MCP tokens**, and put it in your Cursor or Claude Code MCP client config ([MCP](mcp.md) — never commit that config). Confirm the client lists the tools. Register a repository and open an issue's context if you use agents.

6. **Backups (optional).** Taskboard does not back up its database; that is up to you. As of 4.7.13, Coolify's database backup schedules do not cover a database inside a Git-based Compose application, so check that yours really includes the `db` service. The data lives in the `pgdata` volume. `docker compose down -v`, or redeploying onto a fresh volume, deletes it.

7. **Managed execution.** New projects are `managed`. Boot applies the migration that converts leftover `legacy` rows and then backfills eligible backlog leaves into the queue. Order matters for runners: deploy/upgrade the **server first** (it advertises `managed_v2` only with the complete managed tool set), then start upgraded runners (`RUNNER_MODE` defaults to `managed` and requires `RUNNER_AGENT_ID`); a managed runner refuses an older server instead of claiming against it. `RUNNER_MODE=legacy` refuses to start. Rollback posture: pause the project (admission stops; verified evidence can still be accepted by the owner), drain or explicitly cancel active attempts, and reconcile expired leases from the issue/project controls — never force a project back to `legacy` (the server refuses), never downgrade to a binary that ignores managed mode, and never drop data to "undo" activation. See [Agent runner](runner.md) and [Architecture](architecture.md).

## Verify after deploy

Use this after a deploy. Nothing here is pre-checked.

- [ ] Image build succeeds and both containers become healthy. The app waits until `db` is healthy, then applies migrations on boot.
- [ ] `GET /healthz` returns `200` and `{"status":"ok","commit":…}`. The SPA is served at `/`.
- [ ] `GET /manifest.webmanifest` returns the Taskboard install manifest, and `GET /sw.js` returns the service worker with `Cache-Control: no-cache`. The HTML page is served with the same header, so browsers revalidate it after a deploy. Missing files and unknown API paths return 404 with `Cache-Control: no-store`, so a CDN cannot keep a bundle's 404 from the moment the old and new containers overlap. Install prompts need HTTPS, except on `localhost`.

  If the public site is proxied through Cloudflare, Cloudflare can replace that origin `Cache-Control` on `/sw.js`. The default Browser Cache TTL is 4 hours, and Cloudflare can rewrite the public header to `max-age=14400`. To keep the app's `no-cache`, set **Browser Cache TTL** to **Respect Existing Headers** (Caching → Configuration). Unless a Cache Rule sets otherwise, that option tells Cloudflare to honor the origin `Cache-Control` and not override or insert its own. Alternatively, add a Cache Rule for `/sw.js` with **Browser TTL** set to **Respect origin**. Confirm the public header after either change:

  ```bash
  curl -sSI https://<domain>/sw.js
  curl -sSI "https://<domain>/sw.js?qa=$(date +%s)"
  ```

  Both responses should include `Cache-Control: no-cache`. The origin already sends that header for `/sw.js`. If the public URL still returns `max-age=14400`, check the Cloudflare Browser Cache TTL setting.

- [ ] With an empty database, opening the app leads to `/setup`. Creating the account and logging in works.
- [ ] A token created under **Settings → MCP tokens** authenticates `POST /mcp`. The client lists the tools. The plaintext token was copied at creation; the config that holds it is not committed. See [MCP](mcp.md).
- [ ] If GitHub is enabled: a signed `pull_request` delivery returns `200` and `{"ok":true}`, and a pull request that mentions an issue key is linked on that issue. An unsigned or wrong-secret delivery returns `401`. See [GitHub integration](github-integration.md).
- [ ] (Optional) Postgres backups are scheduled for `db`. You know that deleting the `pgdata` volume deletes the data.

Session and CSRF cookies are set with `Secure`. Over plain `http://localhost`, smoke scripts must read them from `Set-Cookie` and send them on later requests. Behind the HTTPS Coolify domain, the browser stores and sends them.

## See also

- [Configuration](configuration.md)
- [Getting started](getting-started.md)
- [MCP](mcp.md)
- [GitHub integration](github-integration.md)
