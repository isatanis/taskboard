import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { requireSession, type AuthContext, type AuthEnv } from '../auth/middleware.js';
import type { GitHubAppClient } from '../github/client.js';
import { repositories } from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import { createRepositoriesService } from '../services/repositories.js';
import { importRepositoriesRequestSchema } from '../../shared/contracts.js';

function error(c: AuthContext, status: ContentfulStatusCode, message: string) {
  return c.json({ error: message }, status);
}

async function parseJsonBody(c: AuthContext): Promise<unknown> {
  return c.req.json().catch(() => null);
}

function firstIssueMessage(errorObj: { issues: { message: string }[] }): string {
  return errorObj.issues[0]?.message ?? 'Invalid request';
}

/**
 * Maps GitHub client failures to a safe body: `ApiError`s from the client
 * (e.g. the unconfigured 503) pass through, while raw Octokit/network errors
 * collapse to a generic 502 so upstream metadata never reaches the client.
 */
function githubErrorResponse(c: AuthContext, err: unknown) {
  if (err instanceof ApiError) {
    return error(c, err.status as ContentfulStatusCode, err.message);
  }
  return error(c, 502, 'GitHub request failed');
}

/**
 * GitHub repo picker endpoints. Every route requires a session
 * (`requireSession`); mounted after `csrfProtection` in `createApp`, so the
 * import mutation additionally requires the `x-csrf-token` header.
 */
export function createGithubRoutes(githubClient: GitHubAppClient): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  routes.get('/status', requireSession, async (c) => {
    try {
      return c.json(await githubClient.connectionStatus());
    } catch (err) {
      return githubErrorResponse(c, err);
    }
  });

  routes.get('/installations/:installationId/repositories', requireSession, async (c) => {
    const installationId = Number(c.req.param('installationId'));
    if (!Number.isInteger(installationId) || installationId <= 0) {
      return error(c, 404, 'Not found');
    }

    try {
      return c.json(await githubClient.listInstallationRepositories(installationId));
    } catch (err) {
      return githubErrorResponse(c, err);
    }
  });

  routes.post('/import-repositories', requireSession, async (c) => {
    const parsed = importRepositoriesRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    const { installationId, githubRepoIds } = parsed.data;

    const db = c.get('db');
    if (!db) return error(c, 500, 'Internal server error');

    let available;
    try {
      available = await githubClient.listInstallationRepositories(installationId);
    } catch (err) {
      return githubErrorResponse(c, err);
    }
    const byGithubRepoId = new Map(available.map((repo) => [repo.githubRepoId, repo]));
    const service = createRepositoriesService(db);

    let created = 0;
    let updated = 0;
    const failed: Array<{ githubRepoId: number; error: string }> = [];

    for (const githubRepoId of [...new Set(githubRepoIds)]) {
      const repo = byGithubRepoId.get(githubRepoId);
      if (!repo) {
        failed.push({
          githubRepoId,
          error: `GitHub repository ${githubRepoId} not found in installation ${installationId}`,
        });
        continue;
      }

      const shortName = repo.fullName.split('/').pop() ?? repo.fullName;
      const input = {
        name: shortName,
        slug: shortName.toLowerCase(),
        gitUrl: repo.htmlUrl,
        defaultBranch: repo.defaultBranch,
        descriptionMd: repo.description ?? '',
        githubRepoId: repo.githubRepoId,
        githubFullName: repo.fullName,
        githubInstallationId: installationId,
      };

      try {
        const [existing] = await db
          .select({ id: repositories.id })
          .from(repositories)
          .where(eq(repositories.githubRepoId, githubRepoId))
          .limit(1);
        if (existing) {
          await service.updateRepository(existing.id, input);
          updated += 1;
        } else {
          await service.createRepository(input);
          created += 1;
        }
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        failed.push({ githubRepoId, error: err.message });
      }
    }

    return c.json({ created, updated, failed });
  });

  return routes;
}
