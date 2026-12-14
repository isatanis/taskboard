import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { requireSession, type AuthContext, type AuthEnv } from '../auth/middleware.js';
import { issues as issuesTable } from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import { createIssuesService, type ListIssuesFilters } from '../services/issues.js';
import type { GitHubAppClient } from '../github/client.js';
import { createPullRequestsService } from '../services/pullRequests.js';
import {
  addCommentRequestSchema,
  answerQuestionRequestSchema,
  assigneeKindSchema,
  createIssueRequestSchema,
  issueStatusSchema,
  linkPullRequestByUrlRequestSchema,
  setIssueRepositoriesRequestSchema,
  updateIssueRequestSchema,
} from '../../shared/contracts.js';

function error(c: AuthContext, status: ContentfulStatusCode, message: string) {
  return c.json({ error: message }, status);
}

async function parseJsonBody(c: AuthContext): Promise<unknown> {
  return c.req.json().catch(() => null);
}

function firstIssueMessage(errorObj: { issues: { message: string }[] }): string {
  return errorObj.issues[0]?.message ?? 'Invalid request';
}

/** Translates a service `ApiError` into the `{ error }` body; null otherwise. */
function apiErrorResponse(c: AuthContext, err: unknown) {
  if (err instanceof ApiError) {
    return error(c, err.status as ContentfulStatusCode, err.message);
  }
  return null;
}

function parseListFilters(c: AuthContext):
  | { ok: true; filters: ListIssuesFilters }
  | { ok: false; response: ReturnType<typeof error> } {
  const filters: ListIssuesFilters = {};

  const projectIdRaw = c.req.query('projectId');
  if (projectIdRaw !== undefined) {
    const projectId = Number(projectIdRaw);
    if (!Number.isInteger(projectId) || projectId <= 0) {
      return { ok: false, response: error(c, 400, 'projectId must be a positive integer') };
    }
    filters.projectId = projectId;
  }

  const repositoryIdRaw = c.req.query('repositoryId');
  if (repositoryIdRaw !== undefined) {
    const repositoryId = Number(repositoryIdRaw);
    if (!Number.isInteger(repositoryId) || repositoryId <= 0) {
      return { ok: false, response: error(c, 400, 'repositoryId must be a positive integer') };
    }
    filters.repositoryId = repositoryId;
  }

  const statusRaw = c.req.query('status');
  if (statusRaw !== undefined) {
    const parsed = issueStatusSchema.safeParse(statusRaw);
    if (!parsed.success) {
      return { ok: false, response: error(c, 400, firstIssueMessage(parsed.error)) };
    }
    filters.status = parsed.data;
  }

  const assigneeRaw = c.req.query('assigneeKind');
  if (assigneeRaw !== undefined) {
    const parsed = assigneeKindSchema.safeParse(assigneeRaw);
    if (!parsed.success) {
      return { ok: false, response: error(c, 400, firstIssueMessage(parsed.error)) };
    }
    filters.assigneeKind = parsed.data;
  }

  const search = c.req.query('search');
  if (search !== undefined) filters.search = search;

  return { ok: true, filters };
}

/**
 * Issue endpoints. Every route requires a session (`requireSession`);
 * mounted after `csrfProtection` in `createApp`, so mutations additionally
 * require the `x-csrf-token` header.
 */
export function createIssuesRoutes(
  githubClient?: Pick<GitHubAppClient, 'getPullRequest'>,
): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  routes.get('/', requireSession, async (c) => {
    const parsedFilters = parseListFilters(c);
    if (!parsedFilters.ok) return parsedFilters.response;

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      return c.json(await createIssuesService(db).listIssues(parsedFilters.filters));
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/', requireSession, async (c) => {
    const parsed = createIssueRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      const issue = await createIssuesService(db).createIssue({ ...parsed.data, actorKind: 'user' });
      return c.json(issue, 201);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.get('/key/:key', requireSession, async (c) => {
    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      return c.json(await createIssuesService(db).getIssueByKey(c.req.param('key')));
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.patch('/:id', requireSession, async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) return error(c, 404, 'Not found');

    const parsed = updateIssueRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      const issue = await createIssuesService(db).updateIssue(id, { ...parsed.data, actorKind: 'user' });
      return c.json(issue);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.delete('/:id', requireSession, async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) return error(c, 404, 'Not found');

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      // Deleting a parent cascades to its sub-issues via the parent_id FK.
      await createIssuesService(db).deleteIssue(id);
      return c.body(null, 204);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.put('/:id/repositories', requireSession, async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) return error(c, 404, 'Not found');

    const parsed = setIssueRepositoriesRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      const issue = await createIssuesService(db).setIssueRepositories(
        id,
        parsed.data.repositoryIds,
      );
      return c.json(issue);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/:id/comments', requireSession, async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) return error(c, 404, 'Not found');

    const parsed = addCommentRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      const comment = await createIssuesService(db).addComment(id, {
        authorKind: parsed.data.authorKind ?? 'user',
        bodyMd: parsed.data.bodyMd,
      });
      return c.json(comment, 201);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/:id/pull-requests', requireSession, async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) return error(c, 404, 'Not found');

    const parsed = linkPullRequestByUrlRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      const [issue] = await db
        .select({ key: issuesTable.key })
        .from(issuesTable)
        .where(eq(issuesTable.id, id))
        .limit(1);
      if (!issue) return error(c, 404, `Issue ${id} not found`);

      const pr = await createPullRequestsService(db, { githubClient }).linkPullRequestByUrl(
        issue.key,
        {
          url: parsed.data.url,
          repositoryId: parsed.data.repositoryId,
          actorKind: 'user',
        },
      );
      return c.json(pr, 201);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.get('/:id/questions', requireSession, async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) return error(c, 404, 'Not found');

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      return c.json(await createIssuesService(db).listQuestions(id));
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  routes.post('/:id/questions/:questionId/answer', requireSession, async (c) => {
    const id = Number(c.req.param('id'));
    const questionId = Number(c.req.param('questionId'));
    if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(questionId) || questionId <= 0) {
      return error(c, 404, 'Not found');
    }

    const parsed = answerQuestionRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    try {
      const question = await createIssuesService(db).answerQuestionById(id, questionId, {
        answerMd: parsed.data.answerMd,
        answeredByKind: 'user',
      });
      return c.json(question);
    } catch (err) {
      const response = apiErrorResponse(c, err);
      if (response) return response;
      throw err;
    }
  });

  return routes;
}
