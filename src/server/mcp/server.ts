import { McpServer } from '@modelcontextprotocol/server';
import type { AppDeps } from '../app.js';
import type { McpToken } from '../auth/middleware.js';
import { createAgentsService } from '../services/agents.js';
import { createAutomationsService } from '../services/automations.js';
import { createIssuesService } from '../services/issues.js';
import { createProjectsService } from '../services/projects.js';
import { createPullRequestsService } from '../services/pullRequests.js';
import { createRepositoriesService } from '../services/repositories.js';
import { createRunsService } from '../services/runs.js';
import { createWorkQueueService } from '../services/workQueue.js';
import { createDeliveriesService } from '../services/deliveries.js';
import { listAgentAttachments, readAgentAttachmentText } from '../services/attachments.js';
import { registerTools, registerWorkOnIssuePrompt, type McpServices } from './tools.js';

/**
 * Builds a fresh MCP server for a single HTTP request (stateless
 * Streamable HTTP: the caller creates a new server + transport per
 * request and passes `sessionIdGenerator: undefined`).
 *
 * `tokenRecord` is the narrowed bearer-token identity (`{ id, name }`)
 * set by `requireMcpToken` — never the full `api_tokens` row. It is
 * threaded into the mutating tools so the service layer can record token
 * attribution in activity payloads; the hash/plaintext never reach here.
 */
export function createMcpServer(deps: AppDeps, tokenRecord: McpToken): McpServer {
  const automations = createAutomationsService(deps.db);
  const services: McpServices = {
    agents: createAgentsService(deps.db),
    projects: createProjectsService(deps.db),
    repositories: createRepositoriesService(deps.db),
    issues: createIssuesService(deps.db, { githubClient: deps.githubClient }),
    pullRequests: createPullRequestsService(deps.db, {
      githubClient: deps.githubClient,
    }),
    automations,
    runs: createRunsService(deps.db, { automations }),
    workQueue: createWorkQueueService(deps.db, {
      waitEnabled: deps.waitForWorkEnabled ?? false,
      automations,
    }),
    deliveries: createDeliveriesService(deps.db, {
      automations,
      githubClient: deps.githubClient,
    }),
    listAgentAttachments: (issueId) => listAgentAttachments(deps.db, issueId),
    readAgentAttachmentText: (attachmentId, offset, limit) =>
      readAgentAttachmentText(deps.db, attachmentId, offset, limit),
  };
  const server = new McpServer({ name: 'taskboard', version: '0.1.0' });
  registerTools(server, services, tokenRecord, {
    waitForWorkEnabled: deps.waitForWorkEnabled ?? false,
  });
  registerWorkOnIssuePrompt(server, services);
  return server;
}
