import { Hono } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
import {
  createLoginRateLimiter,
  csrfProtection,
  type AuthEnv,
} from './auth/middleware.js';
import type { Db } from './db/client.js';
import { createAuthEntryRoutes, createSessionAuthRoutes } from './routes/auth.js';

export interface AppDeps {
  db: Db;
}

export function createApp(deps: AppDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  app.use('*', secureHeaders());
  // Make the Db available to auth middleware/handlers via context variables.
  // `deps.db` may be undefined when the app is constructed only for /healthz
  // (tests/unit/healthz.test.ts); auth routes then fail closed (401/500).
  app.use('*', async (c, next) => {
    c.set('db', deps.db);
    await next();
  });

  app.get('/healthz', (c) => c.json({ status: 'ok' }));

  // Pre-session entry points (setup/login) are registered BEFORE
  // csrfProtection so they are exempt from the double-submit check by
  // mounting order. All routes registered after the csrfProtection line
  // (session auth below, and every later /api/v1 route) require a matching
  // x-csrf-token header on mutations. Do not move routes above that line.
  const rateLimiter = createLoginRateLimiter();
  app.route('/api/v1/auth', createAuthEntryRoutes(rateLimiter));

  app.use('/api/v1/*', csrfProtection);
  app.route('/api/v1/auth', createSessionAuthRoutes());

  return app;
}
