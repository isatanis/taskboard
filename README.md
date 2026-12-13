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
