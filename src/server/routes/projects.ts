import { Hono } from 'hono';
import { requireSession, type AuthEnv } from '../auth/middleware.js';
import { firstIssueMessage } from '../lib/errors.js';
import { createProjectsService } from '../services/projects.js';
import {
  createProjectRequestSchema,
  updateProjectRequestSchema,
} from '../../shared/contracts.js';
import { apiErrorResponse, error, parseJsonBody } from './http.js';

/**
 * Project endpoints. Every route requires a session (`requireSession`);
 * mounted after `csrfProtection` in `createApp`, so mutations additionally
 * require the `x-csrf-token` header. `keyPrefix` is create-only in the
 * shared update schema, so a PATCH carrying it leaves the prefix unchanged.
 */
export function createProjectsRoutes(): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  routes.get('/', requireSession, async (c) => {
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');
    return c.json(await createProjectsService(db).listProjects());
  });

  routes.post('/', requireSession, async (c) => {
    const parsed = createProjectRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      const project = await createProjectsService(db).createProject(parsed.data);
      return c.json(project, 201);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.patch('/:id', requireSession, async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) return error(c, 404, 'Not found');

    const parsed = updateProjectRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      const project = await createProjectsService(db).updateProject(id, parsed.data);
      return c.json(project);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  return routes;
}
