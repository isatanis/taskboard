# Contributing

Thanks for helping with Taskboard. Issues and pull requests are welcome. The short version: change one thing, prove it with the commands below, and update the docs in the same pull request when behavior changes.

## Prerequisites

Node.js 22 or newer, npm, and Docker (for the Compose app and for the test database). PostgreSQL is required for integration tests. See [Getting started](docs/getting-started.md).

## Setup

Follow [Getting started](docs/getting-started.md) for either Docker Compose or a local API plus the Vite dev server. Copy `.env.example` to `.env` for local runs. Never commit `.env`.

## Branches

Branch off `main`. This repo uses git worktrees under `.worktrees/` so feature work stays off the primary checkout. Keep each pull request to a single concern.

If the change is for a Taskboard issue, mention its key (for example `IS-15`) in the branch name, the title, or the body. That is also what links the pull request back to the issue when GitHub integration is on.

## Before you open a pull request

1. `npm run typecheck`
2. `npm test` with `TEST_DATABASE_URL` set when the change touches routes, services, auth, MCP, or webhooks. Integration tests skip silently when that variable is unset. A green run without it is not evidence that those paths passed. The exact command is in [Development](docs/development.md#tests).
3. Update the living docs in the same pull request when the change needs it. The mapping (env vars, MCP, GitHub, deployment, setup, features, architecture, workflow, contribution text) is the **Documentation (pre-PR gate)** in [AGENTS.md](AGENTS.md#documentation-pre-pr-gate). Detail for a topic lives on one page; link to it from the others.
4. Schema changes include the migration from `npm run db:generate` in the same pull request. Do not hand-edit generated SQL or `migrations/meta/` snapshots. New or changed environment variables update `.env.example` and [docs/configuration.md](docs/configuration.md) in the same pull request.

## Commits

Match existing history: a `feat:`, `fix:`, or `docs:` prefix and an imperative summary. Example: `fix: serialize setup with advisory lock`.

## Pull request description

State what changed and why. Paste the typecheck result and the test command you actually ran, including whether `TEST_DATABASE_URL` was set, and paste the output you saw.

Include a docs line:

- `Docs updated:` followed by the files you changed, or
- `Docs updated: none — <one-line reason>` when nothing user-visible or developer-visible changed.

`Docs updated: none` without a reason is not enough.

## Security

Do not commit `.env`, MCP client configs that contain a `tb_…` token, or any other secret. `node_modules/` and `dist/` stay untracked.

Report vulnerabilities through the process in [Security](SECURITY.md). Do not file a public issue for a security bug, and do not paste tokens or passwords into issues or pull requests.
