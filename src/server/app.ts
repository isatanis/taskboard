import { Hono } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
import {
  createLoginRateLimiter,
  csrfProtection,
  requireMcpToken,
  type AuthEnv,
} from './auth/middleware.js';
import type { Db } from './db/client.js';
import { createAuthEntryRoutes, createSessionAuthRoutes } from './routes/auth.js';
import { createIssuesRoutes } from './routes/issues.js';
import { createProjectsRoutes } from './routes/projects.js';
import { createRepositoriesRoutes } from './routes/repositories.js';
import { createSettingsRoutes } from './routes/settings.js';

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
  app.route('/api/v1/settings', createSettingsRoutes());
  app.route('/api/v1/projects', createProjectsRoutes());
  app.route('/api/v1/repositories', createRepositoriesRoutes());
  app.route('/api/v1/issues', createIssuesRoutes());

  // Bearer-token guard for the MCP endpoint (Task 3.1 replaces the
  // placeholder handler). Registered outside `/api/v1/*` on purpose: it
  // requires neither a session cookie nor CSRF — only the bearer token.
  app.all('/mcp', requireMcpToken, (c) => c.json({ error: 'not implemented' }, 501));

  return app;
}
