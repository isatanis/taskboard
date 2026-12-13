import { McpServer } from '@modelcontextprotocol/server';
import type { AppDeps } from '../app.js';
import type { McpToken } from '../auth/middleware.js';
import { createProjectsService } from '../services/projects.js';
import { registerTools, type McpServices } from './tools.js';

/**
 * Builds a fresh MCP server for a single HTTP request (stateless
 * Streamable HTTP: the caller creates a new server + transport per
 * request and passes `sessionIdGenerator: undefined`).
 *
 * `tokenRecord` is the narrowed bearer-token identity (`{ id, name }`)
 * set by `requireMcpToken` — never the full `api_tokens` row. The probe
 * tool does not need it yet; later tools receive it for attribution.
 */
export function createMcpServer(deps: AppDeps, _tokenRecord: McpToken): McpServer {
  const services: McpServices = {
    projects: createProjectsService(deps.db),
  };
  const server = new McpServer({ name: 'taskboard', version: '0.1.0' });
  registerTools(server, services);
  return server;
}
