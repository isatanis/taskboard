# Deployment (Docker / Coolify)

`docker-compose.yml` runs three services: `app` (the Hono server, which also serves the built SPA from `dist/web`), `db` (`postgres:16-alpine`, data in the `pgdata` volume, no published port), and `backup` (verified [database backups](#backups-and-restore) in the `backups` volume). The app waits for the database to be healthy, runs Drizzle migrations on boot, and listens on `PORT` (default `8787`). Migrations are read from `./migrations` relative to the working directory, so run the built server from the app root (`node dist/server/index.js`); the Dockerfile sets `WORKDIR /app` and copies `migrations/` there.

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

## Post-deploy QA and the health URL

When a project's factory settings carry a QA health URL and app URL, the factory waits for the deployed app to report the merged commit before it tests it. **Your app must expose the commit it runs on the health URL**: `GET <healthUrl>` answers `200` with JSON `{"commit":"<full or 7+ character sha>"}`. This is the only per-project app change; no Coolify API token or webhook is used. In Coolify the value comes from the predefined `SOURCE_COMMIT` variable, which you pass to the app process (verify it is available to the application at runtime: Compose passes it through as in this repository's `docker-compose.yml`, and a plain Dockerfile application needs it as an `ENV`/build argument). Taskboard does this itself, so a Taskboard project can QA Taskboard changes by using `https://<domain>/healthz` as the health URL. If the commit never matches within the deploy timeout, the QA order is held as `deploy_not_observed`; see [Runner](runner.md#troubleshooting).

## Coolify deploy

1. **Create the app in Coolify.** Add a new resource → Docker Compose → point it at this repository (branch with `docker-compose.yml` and `Dockerfile`). Coolify builds the `app` and `backup` images and starts all three services; `app` waits for `db` to be healthy, runs migrations on boot, and serves traffic. Do not commit a `.env` file: set every variable in Coolify's environment settings for the app.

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

6. **Off-site backups (required).** Local backups start on their own, but they are lost with the server. Set up the off-site copy described in [Backups and restore](#backups-and-restore).

7. **Managed execution.** New projects are `managed`. Boot applies the migration that converts leftover `legacy` rows and then backfills eligible backlog leaves into the queue. Order matters for runners: deploy/upgrade the **server first** (it advertises `managed_v2` only with the complete managed tool set), then start upgraded runners (`RUNNER_MODE` defaults to `managed` and requires `RUNNER_AGENT_ID`); a managed runner refuses an older server instead of claiming against it. `RUNNER_MODE=legacy` refuses to start. Rollback posture: pause the project (admission stops; verified evidence can still be accepted by the owner), drain or explicitly cancel active attempts, and reconcile expired leases from the issue/project controls — never force a project back to `legacy` (the server refuses), never downgrade to a binary that ignores managed mode, and never drop data to "undo" activation. See [Agent runner](runner.md) and [Architecture](architecture.md).

## Backups and restore

The database holds everything, including password and token hashes. Treat every backup file as a secret: keep storage private and never attach one to an issue or a pull request.

### What is backed up automatically

| Backup | When | Kept | File in the `backups` volume |
|---|---|---|---|
| Daily | By the `backup` service, when the newest one is 24 hours old (including soon after the first start) | 14 (`BACKUP_KEEP_DAILY`) | `daily-<UTC time>.dump` |
| Pre-migration | By `app` on boot, only when migrations are pending on a database that has tables | 10 | `premigrate-<UTC time>-to-<migration>.dump` |

Both use `backup/backup.sh`: `pg_dump` custom format written to a temporary name, read back completely with `pg_restore`, then renamed, with a `.sha256` file beside it. `pg_dump` gives up after 60 seconds waiting for a table lock; the whole pre-migration backup is limited to 10 minutes (daily: 1 hour) and logs `TIMED OUT`. Files are readable only by uid 1000. Retention counts files and runs only after a successful backup, so a failing backup never removes older ones. A pre-migration backup also removes the previous one when both hold exactly the same data, so a deploy that keeps restarting on a failing migration does not push out older ones.

### When a backup fails

- **Daily:** the `backup` container logs `DAILY BACKUP FAILED` and retries every 5 minutes. It turns **unhealthy** once the newest daily backup is older than 26 hours (at once if there is none). Coolify shows the unhealthy state; it is not an alert, so also enable the notifications in the off-site setup.
- **Pre-migration:** `app` logs `REFUSING TO MIGRATE` with the `pg_dump` error and exits without touching the schema. It restarts and tries again, so the app is down until the cause is fixed. This is deliberate: the backup only needs the local volume and the database, so it fails when the server itself is in trouble (usually a full disk), which is the worst time to change a schema. An off-site destination is never involved. To deploy anyway, set `BACKUP_ALLOW_UNBACKED_MIGRATION=true`, redeploy, and remove the variable afterwards.

### Off-site copy (owner setup)

Nothing in this repository copies backups off the server. Until you configure it, losing the server (or running `docker compose down -v`, which deletes both volumes) loses the database and every backup.

Each dump holds the whole database, including password and token hashes, and one copy of the volume holds all of them. The destination must be private.

**Coolify (4.3.0 or newer): back up the `backups` volume.** This archives the dump files as they are and uploads them to S3 ([Coolify storage backup docs](https://coolify.io/docs/core/persistent-storage/storage-mounts/backups)). These steps come from Coolify's documentation and source; they have not been tried on a Coolify server.

1. Create a **private** bucket at an S3-compatible provider outside this server, and add it in Coolify under **Storages**.
2. Open the Taskboard application → **Persistent Storage**, and on the volume whose name ends in `_backups` choose **Backup**. Do not pick `pgdata`: a file copy of a running database is not a usable backup.
3. Set a daily schedule, select the S3 storage, set the S3 retention, and keep **Keep containers running**. **Stop containers during archive** would take the app down, and it is not needed because a finished dump file never changes.
4. Run it once with **Back Up Now** and check that the `.tar.gz` is in the bucket.
5. Enable Coolify notifications for failed backups. They cover the upload, not the age of the dumps inside; that is the `backup` container's health.
6. Download that archive, unpack it (`tar -xzf <archive>`), and check one dump as described [below](#check-that-a-backup-restores).

Coolify's database backup schedules are not an option here yet: as of 4.7.13 they do not cover a database inside a Git-based Compose application.

**Without Coolify: pull the files from another machine.** Run this there on a daily schedule, over SSH, and keep the resulting files private:

```sh
umask 077
ssh root@<server> 'docker exec "$(docker ps -qf label=com.docker.compose.service=backup)" tar -C /backups -cf - .' \
  > "taskboard-backups-$(date +%F).tar"
```

If the server runs more than one stack with a `backup` service, add a second `-f` filter. Delete old archives yourself.

### Check that a backup restores

Open a shell in the `backup` container (Coolify: the application's **Terminal**; Compose: `docker compose exec backup sh`):

```sh
ls -l /backups
restore.sh verify                        # newest file
restore.sh verify /backups/<file>.dump   # a specific file
```

It checks the checksum and reads the whole archive, restores into a scratch database, checks the migration history and identity sequences, prints row counts, and drops the scratch database. The live database is not touched. It needs free disk space for one copy of the database. Run it after the first deploy and then from time to time.

To bring in an off-site file first (from the Docker host):

```sh
docker exec -i <backup-container> sh -c 'cat > /backups/offsite.dmp' < downloaded-file.dmp
```

### Restore the live database

1. If a bad release or migration caused the damage, first deploy the last good version (revert the merge). Otherwise the restart in step 4 applies the same migration again.
2. In the `backup` container, pick a file from `ls -l /backups` and run `restore.sh verify /backups/<file>.dump`. To undo a migration, pick the `premigrate-` file taken just before it. Everything written after the backup was taken is not in it.
3. Run `restore.sh apply /backups/<file>.dump`. It restores into a new database and, only if that passes the checks, swaps the names. The app's connections are dropped, and it may restart once.
4. Restart the application.
5. Sign in and check your data. The old database is kept as `taskboard_before_restore_<time>`; drop it with `dropdb <name>` once you no longer need it.

If `apply` is killed outright during the swap, the app can log `database "taskboard" is not currently accepting connections`. Your data is intact; reopen it from the `backup` container with `psql -d postgres -c 'ALTER DATABASE "taskboard" WITH ALLOW_CONNECTIONS true'` (use your `POSTGRES_DB`).

**Lost server or volume:** deploy the app on the new server with the same environment variables, copy the off-site file in as above, then follow steps 2–5. Restore before creating an account on `/setup`.

## Verify after deploy

Use this after a deploy. Nothing here is pre-checked.

- [ ] Image build succeeds and all containers become healthy. The app waits until `db` is healthy, then applies migrations on boot.
- [ ] `GET /healthz` returns `200` and `{"status":"ok","commit":…}`. The SPA is served at `/`.
- [ ] `GET /manifest.webmanifest` returns the Taskboard install manifest, and `GET /sw.js` returns the service worker with `Cache-Control: no-cache`. The HTML page is served with the same header, so browsers revalidate it after a deploy. Missing files and unknown API paths return 404 with `Cache-Control: no-store`, so a CDN cannot keep a bundle's 404 from the moment the old and new containers overlap. Install prompts need HTTPS, except on `localhost`.
- [ ] With an empty database, opening the app leads to `/setup`. Creating the account and logging in works.
- [ ] A token created under **Settings → MCP tokens** authenticates `POST /mcp`. The client lists the tools. The plaintext token was copied at creation; the config that holds it is not committed. See [MCP](mcp.md).
- [ ] If GitHub is enabled: a signed `pull_request` delivery returns `200` and `{"ok":true}`, and a pull request that mentions an issue key is linked on that issue. An unsigned or wrong-secret delivery returns `401`. See [GitHub integration](github-integration.md).
- [ ] The `backup` log shows `backup: wrote /backups/daily-…` and `restore.sh verify` in the `backup` container prints `verify OK` ([Backups and restore](#backups-and-restore)).
- [ ] An off-site copy is configured and one file from it has been verified.

Session and CSRF cookies are set with `Secure`. Over plain `http://localhost`, smoke scripts must read them from `Set-Cookie` and send them on later requests. Behind the HTTPS Coolify domain, the browser stores and sends them.

## See also

- [Configuration](configuration.md)
- [Getting started](getting-started.md)
- [MCP](mcp.md)
- [GitHub integration](github-integration.md)
