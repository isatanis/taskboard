import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { requireSession, type AuthEnv } from '../auth/middleware.js';
import { ApiError } from '../lib/errors.js';
import { createInsightsService } from '../services/insights.js';
import { insightsRangeSchema } from '../../shared/contracts.js';

/**
 * Insights endpoints (TB-5). Read-only: requires a session, and mounted
 * after `csrfProtection` in `createApp` like the other `/api/v1` routes.
 * All aggregation lives in the insights service; this handler only parses
 * the `range` query parameter.
 */
export function createInsightsRoutes(): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  routes.get('/', requireSession, async (c) => {
    const rangeRaw = c.req.query('range');
    const parsed =
      rangeRaw === undefined
        ? insightsRangeSchema.safeParse('all')
        : insightsRangeSchema.safeParse(rangeRaw);
    if (!parsed.success) {
      return c.json(
        { error: 'range must be one of 7d, 30d, 90d, all' },
        400 as ContentfulStatusCode,
      );
    }

    const db = c.get('db');
    if (!db) return c.json({ error: 'Internal server error' }, 500);

    try {
      return c.json(await createInsightsService(db).getInsights(parsed.data));
    } catch (err) {
      if (err instanceof ApiError) {
        return c.json(
          { error: err.message },
          err.status as ContentfulStatusCode,
        );
      }
      throw err;
    }
  });

  return routes;
}
