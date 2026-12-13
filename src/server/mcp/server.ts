import { McpServer } from '@modelcontextprotocol/server';
import type { AppDeps } from '../app.js';
import type { McpToken } from '../auth/middleware.js';
import { createIssuesService } from '../services/issues.js';
import { createProjectsService } from '../services/projects.js';
import { createPullRequestsService } from '../services/pullRequests.js';
import { createRepositoriesService } from '../services/repositories.js';
import { registerTools, registerWorkOnIssuePrompt, type McpServices } from './tools.js';

/**
 * Builds a fresh MCP server for a single HTTP request (stateless
 * Streamable HTTP: the caller creates a new server + transport per
 * request and passes `sessionIdGenerator: undefined`).
 *
 * `tokenRecord` is the narrowed bearer-token identity (`{ id, name }`)
 * set by `requireMcpToken` — never the full `api_tokens` row. Tools do
 * not need it yet; later tools receive it for attribution.
 */
export function createMcpServer(deps: AppDeps, _tokenRecord: McpToken): McpServer {
  const services: McpServices = {
    projects: createProjectsService(deps.db),
    repositories: createRepositoriesService(deps.db),
    issues: createIssuesService(deps.db, { githubClient: deps.githubClient }),
    pullRequests: createPullRequestsService(deps.db, {
      githubClient: deps.githubClient,
    }),
  };
  const server = new McpServer({ name: 'taskboard', version: '0.1.0' });
  registerTools(server, services);
  registerWorkOnIssuePrompt(server, services);
  return server;
}
