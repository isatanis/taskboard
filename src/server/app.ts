import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
import {
  createLoginRateLimiter,
  createMcpRateLimiter,
  csrfProtection,
  limitMcpRequests,
  requireMcpToken,
  type AuthEnv,
} from './auth/middleware.js';
import type { Db } from './db/client.js';
import { createGitHubAppClient, type GitHubAppClient } from './github/client.js';
import { createAuthEntryRoutes, createSessionAuthRoutes } from './routes/auth.js';
import { createAutomationsRoutes } from './routes/automations.js';
import { createGithubRoutes } from './routes/github.js';
import { createInsightsRoutes } from './routes/insights.js';
import { createInboxRoutes } from './routes/inbox.js';
import { createAttachmentRoutes, createIssueAttachmentRoutes } from './routes/attachments.js';
import { createMcpAttachmentRoutes } from './routes/mcpAttachments.js';
import { createIssuesRoutes } from './routes/issues.js';
import { createProjectsRoutes } from './routes/projects.js';
import { createPushRoutes } from './routes/push.js';
import type { PushSender } from './services/push.js';
import { createRepositoriesRoutes } from './routes/repositories.js';
import { createSettingsRoutes } from './routes/settings.js';
import { createWebhookRoutes } from './routes/webhook.js';
import { createWorkRoutes } from './routes/work.js';
import { createEventsRoutes } from './routes/events.js';
import { createMcpServer } from './mcp/server.js';
import { connectionStringFromDb, createChangeHub } from './services/changeHints.js';

export interface AppDeps {
  db: Db;
  githubClient?: GitHubAppClient;
  githubWebhookSecret?: string;
  // Opt-in wake hints (7D): enables the bounded `wait_for_work` long
  // poll and its capability advertisement. Default off; index.ts maps
  // TASKBOARD_WAIT_FOR_WORK_ENABLED=true onto it.
  waitForWorkEnabled?: boolean;
  // Commit this build runs, reported on /healthz (`SOURCE_COMMIT`).
  sourceCommit?: string;
  // Absolute path to the built SPA (`dist/web`). When set, the app serves
  // static assets plus an index.html fallback for page routes. `index.ts`
  // derives the default from `import.meta.url` (never `process.cwd()`), so
  // the built server works from any working directory; tests inject a
  // temporary web root. Omit it (unit tests) to disable static serving.
  webRoot?: string;
  // Web push transport; tests inject a fake so nothing leaves the process.
  pushSender?: PushSender;
  // Clock for the `/mcp` per-token rate limiter. Tests inject a fake so
  // the 60-second window can be advanced without waiting.
  now?: () => number;
  // Postgres URL for the LISTEN connection behind `/api/v1/events`.
  // Falls back to the drizzle pool's connection string when omitted.
  databaseUrl?: string;
}

function isNonPagePath(path: string): boolean {
  return (
    path === '/healthz' ||
    path.startsWith('/healthz/') ||
    path === '/mcp' ||
    path.startsWith('/mcp/') ||
    path === '/api' ||
    path.startsWith('/api/') ||
    path === '/webhooks' ||
    path.startsWith('/webhooks/')
  );
}

function hasFileExtension(path: string): boolean {
  const lastSegment = path.split('/').pop() ?? '';
  return lastSegment.includes('.');
}

function hasTraversalSegment(path: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return true;
  }
  if (decoded.includes('\\')) return true;
  return decoded.split('/').some((segment) => segment === '..' || segment === '.');
}

// The HTML shell names the hashed bundles and sw.js drives updates, so a
// heuristically cached copy of either would pin clients to an old deploy.
// serveStatic finalizes the body before onFound, hence the header is set on
// the returned Response.
function revalidated(path: string, response: Response): Response {
  if (path === '/sw.js' || response.headers.get('content-type')?.startsWith('text/html')) {
    response.headers.set('Cache-Control', 'no-cache');
  }
  return response;
}

export function createApp(deps: AppDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const githubClient = deps.githubClient ?? createGitHubAppClient(null);

  app.use('*', secureHeaders());
  // Make the Db available to auth middleware/handlers via context variables.
  // `deps.db` may be undefined when the app is constructed only for /healthz
  // (tests/unit/healthz.test.ts); auth routes then fail closed (401/500).
  app.use('*', async (c, next) => {
    c.set('db', deps.db);
    await next();
  });

  app.get('/healthz', (c) => c.json({ status: 'ok', commit: deps.sourceCommit ?? null }));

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
  app.route('/api/v1/issues', createIssueAttachmentRoutes());
  app.route('/api/v1/issues', createIssuesRoutes(githubClient));
  app.route('/api/v1/attachments', createAttachmentRoutes());
  app.route('/api/v1/insights', createInsightsRoutes());
  app.route('/api/v1/automations', createAutomationsRoutes());
  app.route('/api/v1/inbox', createInboxRoutes());
  app.route('/api/v1/push', createPushRoutes(deps.pushSender));
  app.route('/api/v1/github', createGithubRoutes(githubClient));
  // Human work controls (4C): session + CSRF surface for managed-mode
  // activation and delivery decisions. Registered after csrfProtection
  // like every other /api/v1 route above; never move it above that line.
  app.route('/api/v1/work', createWorkRoutes(githubClient));
  // Session-only change hints. GET, so CSRF does not apply; API tokens
  // are rejected because requireSession looks only at the session cookie.
  const changeHub = createChangeHub(
    deps.databaseUrl ?? (deps.db ? connectionStringFromDb(deps.db) : null),
  );
  app.route('/api/v1/events', createEventsRoutes(changeHub));

  // Authenticated by HMAC signature, not session/CSRF: mounted outside
  // `/api/v1` so the CSRF middleware above never applies to it.
  app.route('/webhooks/github', createWebhookRoutes(deps.githubWebhookSecret, githubClient));

  // Bearer-token guard for the MCP endpoint. Registered outside
  // `/api/v1/*` on purpose: it requires neither a session cookie nor
  // CSRF — only the bearer token. Stateless Streamable HTTP: a fresh
  // server + transport per request, no session ids.
  const mcpRateLimiter = createMcpRateLimiter({ now: deps.now });
  // Raw attachment bytes for agents. Same bearer token and per-token
  // limit as `/mcp`; a session cookie is not accepted. Mounted on the
  // download path only so `/mcp` itself is not counted twice.
  app.use('/mcp/attachments/*', requireMcpToken, limitMcpRequests(mcpRateLimiter));
  app.route('/mcp', createMcpAttachmentRoutes());
  app.all('/mcp', requireMcpToken, limitMcpRequests(mcpRateLimiter), async (c) => {
    const server = createMcpServer({ ...deps, githubClient }, c.get('mcpToken'));
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    await server.connect(transport);
    const response = await transport.handleRequest(c.req.raw);
    // The SDK's `keep-alive` on event streams would override the
    // `Connection: close` that shutdown sets; HTTP/1.1 keeps alive anyway.
    response.headers.delete('connection');
    return response;
  });

  if (deps.webRoot) {
    const webRoot = deps.webRoot;
    const staticMiddleware = serveStatic({ root: webRoot });
    const indexMiddleware = serveStatic({ root: webRoot, path: 'index.html' });
    app.use('*', async (c, next) => {
      if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return next();
      if (isNonPagePath(c.req.path) || hasTraversalSegment(c.req.path)) return next();
      const file = await staticMiddleware(c, async () => undefined);
      if (file) return revalidated(c.req.path, file);
      if (hasFileExtension(c.req.path)) return next();
      const index = await indexMiddleware(c, async () => undefined);
      if (index) return revalidated(c.req.path, index);
      return next();
    });
  }

  // During a rolling deploy the old container answers for bundles only the new
  // one has. A CDN caches a 404 without Cache-Control by file extension, which
  // would keep the page blank after the rollout ends.
  app.notFound((c) => c.json({ error: 'Not found' }, 404, { 'Cache-Control': 'no-store' }));

  return app;
}
