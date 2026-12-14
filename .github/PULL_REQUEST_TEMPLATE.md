## What changed

## Why

## Test evidence

- Typecheck (`npm run typecheck`):
- Test command actually run (include whether `TEST_DATABASE_URL` was set). Integration tests skip silently without it; do not describe that run as integration-green.
- Output:

## Docs

Docs updated: <!-- list files, or `none — <one-line reason>`. A bare `none` is not enough. -->

Reminders when they apply:

- Env vars (`src/server/env.ts`, `.env.example`, Compose) → [docs/configuration.md](docs/configuration.md)
- MCP tools, prompt, tokens, or MCP auth → [docs/mcp.md](docs/mcp.md) (and the README MCP summary if the quick start changes)
- GitHub App, webhook, PR linking, or `onPrMerged` → [docs/github-integration.md](docs/github-integration.md)
- Deployment, Docker, Compose, ports, `/healthz`, or migrations on boot → [docs/deployment.md](docs/deployment.md)
- User-visible feature or project/issue model → README Features (and the relevant page under `docs/`)

## Migrations and env

- [ ] `npm run db:generate` migration is included / N/A
- [ ] `.env.example` updated / N/A
