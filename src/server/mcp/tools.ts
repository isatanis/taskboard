import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { ApiError } from '../lib/errors.js';
import type { ProjectsService } from '../services/projects.js';

export interface McpServices {
  projects: ProjectsService;
}

const projectOutputSchema = z.object({
  id: z.number(),
  name: z.string(),
  slug: z.string(),
  descriptionMd: z.string(),
  keyPrefix: z.string(),
  issueCounter: z.number(),
  onPrMerged: z.enum(['none', 'review', 'done']),
  defaultRepositoryIds: z.array(z.number()),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/**
 * Registers MCP tools on a fresh server instance. Task 3.1 wires only the
 * `list_projects` probe; the full tool set lands in Task 3.2. Handlers
 * follow the plan shape: text content mirroring the structured output as
 * JSON, `structuredContent` carrying the same output object, and service
 * `ApiError`s surfaced as tool errors with the message intact.
 */
export function registerTools(server: McpServer, services: McpServices): void {
  server.registerTool(
    'list_projects',
    {
      title: 'List projects',
      description: 'List all projects in this taskboard.',
      outputSchema: z.object({ projects: z.array(projectOutputSchema) }),
    },
    async () => {
      try {
        const projects = await services.projects.listProjects();
        const output = {
          projects: projects.map((p) => ({
            ...p,
            createdAt: p.createdAt.toISOString(),
            updatedAt: p.updatedAt.toISOString(),
          })),
        };
        return {
          content: [{ type: 'text', text: JSON.stringify(output) }],
          structuredContent: output,
        };
      } catch (err) {
        if (err instanceof ApiError) {
          return {
            content: [{ type: 'text', text: err.message }],
            isError: true,
          };
        }
        throw err;
      }
    },
  );
}
