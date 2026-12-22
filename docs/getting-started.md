# Getting started

Two ways to run Taskboard: Docker Compose (app, Postgres, and backups together) or a local Node process with Postgres you already have.

## Prerequisites

- **Docker Compose path:** Docker with Compose. The app image builds on Node 22. You do not need a host Node install.
- **Local development:** Node.js 22 or newer (`package.json` `engines`), npm, and PostgreSQL. Postgres can be your own server or the `db` service from `docker-compose.yml`.

## Docker Compose

From the repository root:

```bash
cp .env.example .env
```

Edit `.env` and set:

- `SESSION_SECRET` — any non-empty secret. The server will not start without it. `openssl rand -hex 32` is a reasonable value.
- `POSTGRES_PASSWORD` — required by Postgres. **URL-safe characters only:** `A-Za-z0-9` and `- . _ ~`. Do not use `# ? % @ : /`. Compose interpolates the password raw into `DATABASE_URL`. Those characters truncate or misparse the URL while Postgres uses the raw password, which shows up as an authentication failure on first boot.

`POSTGRES_USER` and `POSTGRES_DB` default to `taskboard`. Do not set `DATABASE_URL` in this file when using Compose; Compose builds it and points the app at the `db` service. Details: [Configuration](configuration.md).

```bash
docker compose up --build
curl localhost:8787/healthz
```

`GET /healthz` returns `200` and `{"status":"ok","commit":null}` (`commit` is `SOURCE_COMMIT` when set). The Compose file publishes the app on loopback only (`127.0.0.1`), so `curl localhost:8787/healthz` works and the port is not bound on every interface.

Open `http://localhost:8787/`. The first visit goes to `/setup` (see below).

Stop with `docker compose down`. Add `-v` only when you mean to delete the `pgdata` volume as well.

Production-style deploy, including Coolify, is in [Deployment](deployment.md).

## Local development

The dev API does not build or watch the SPA. `npm run dev:server` serves `dist/web` on port 8787 only when a build is already there (that copy stays stale until you rebuild). With no build, port 8787 has no SPA. Develop the UI with Vite on port 5173. Vite proxies `/api`, `/mcp`, `/webhooks`, and `/healthz` to the API.

1. Create `.env` from `.env.example` and set `SESSION_SECRET`.
2. Point `DATABASE_URL` at a Postgres instance the host process can reach. Outside Compose the server reads `DATABASE_URL` directly, for example:

   ```bash
   DATABASE_URL=postgres://taskboard:change-me@localhost:5432/taskboard
   ```

   Percent-encode the password in that URL when it contains reserved characters. Compose is a different path: it inserts `POSTGRES_PASSWORD` into `DATABASE_URL` without encoding, which is why that password must be URL-safe (see above).

   The Compose `db` service does not publish a port, so a Node process on the host cannot use it as `localhost`. Run Postgres yourself for local development. The database in [Development](development.md) is for tests.

3. Start the API and the web app:

   ```bash
   npm run dev:server   # http://localhost:8787 — API, MCP, webhooks, /healthz
   npm run dev:web      # Vite dev server
   ```

`vite.config.ts` proxies those four prefixes to `http://localhost:8787` and does not set `server.port`. Vite's default dev-server port is 5173, so open `http://localhost:5173/` for the UI. Requests to the API from the browser go through that proxy.

## Build and start

```bash
npm run build    # dist/web (Vite) and dist/server (tsc)
npm start        # node dist/server/index.js
```

Run `npm start` from the repository root. The built server serves `dist/web` using a path derived from `import.meta.url` (the SPA location does not depend on the working directory). Migrations are different: `runMigrations` reads `./migrations` **relative to the process working directory**. The Docker image sets `WORKDIR /app` and copies `migrations/` there for the same reason.

Develop the UI with Vite on port 5173. `npm run dev:server` and `npm start` both serve `dist/web` on port 8787 when that directory exists; the dev server does not rebuild it. Run `npm run build` before `npm start` so `dist/server` and a current `dist/web` are both present.

## First run

`GET /api/v1/auth/setup-state` returns `{"needsSetup":true}` until a user exists. The SPA then routes to `/setup`.

`/setup` creates the first account (email and password). Setup is serialized so two concurrent requests cannot create two users. After one user exists, further setup attempts do not create another account. Sign in at `/login`. New projects are managed: eligible backlog issues queue automatically, and a runner with `RUNNER_MODE=managed` (the default) takes that work. See [MCP](mcp.md) and [Agent runner](runner.md).

## Install as an app

The production UI (`npm run build` then `npm start`, or Docker Compose) is a progressive web app. Open the HTTPS origin, or `http://localhost:8787/` for a local install, and use the browser's install or Add to Home Screen action. The Vite dev server on port 5173 does not register the service worker.

`GET /manifest.webmanifest` returns the install manifest. `GET /sw.js` returns the service worker. The worker keeps an offline copy of the app shell, hashed bundles, manifest, and icons; pages, manifest, and icons are fetched from the network first, so a deploy shows up on the next load, and bundles the new page no longer references are removed. It does not cache `/api`, `/mcp`, `/webhooks`, or `/healthz`, so a signed-in session still talks to the live server.

Session and CSRF cookies are set with `Secure`. Non-browser clients talking to plain `http://localhost` must read `Set-Cookie` and send those cookies themselves. See [Deployment](deployment.md#verify-after-deploy).

## Notifications

Open **Settings → Notifications** on each device that should be notified and choose **Enable on this device**, then **Send test notification** to check it. It needs the production UI (the Vite dev server has no service worker) on an HTTPS origin or `localhost`. On iPhone and iPad (iOS 16.4 or later), first add Taskboard to the Home Screen and enable it from the installed app.

You are notified when an issue stays in a state that needs you for two minutes (an expired run: ten), and when an enabled runner that has checked in before stays silent for 15 minutes while it has ready or running work. A runner that pauses itself at a usage limit stops checking in and is reported the same way. Waiting on a prerequisite, a duplicate link and a retry cooldown are not announced. Each problem is announced once, and again if it returns; more than three new ones at a time arrive as one summary. Whatever already needs you when the first device is enabled is not announced.

Signing out removes that browser's device. A session that merely expires does not, and neither does changing the password: remove a lost device from the list.

The server needs outbound HTTPS to the browser vendors' push services (`fcm.googleapis.com`, `*.push.services.mozilla.com`, `*.push.apple.com`, `*.notify.windows.com`). Payloads are encrypted to the device and contain the issue key and title, or the runner name.

## Health check

`GET /healthz` returns `200` and `{"status":"ok","commit":null}` (`commit` is `SOURCE_COMMIT` when set). It does not check the database. The image `HEALTHCHECK` polls the same path inside the container.

## See also

- [Configuration](configuration.md)
- [Deployment](deployment.md)
- [Development](development.md)
