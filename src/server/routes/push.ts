import { Hono } from 'hono';
import { createPushSubscriptionRequestSchema } from '../../shared/contracts.js';
import { requireSession, type AuthEnv } from '../auth/middleware.js';
import { firstIssueMessage } from '../lib/errors.js';
import { safeErrorText } from '../lib/safeErrorText.js';
import { createPushService, type PushSender } from '../services/push.js';
import { apiErrorResponse, error, parseJsonBody } from './http.js';

/** Web push devices. Session-only; mounted after `csrfProtection`. */
export function createPushRoutes(sender?: PushSender): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.use('*', requireSession);

  // The default handler prints the whole error, and a query error carries its
  // parameters: here that is the endpoint, its keys or the VAPID private key.
  routes.onError((err, c) => {
    const response = apiErrorResponse(c, err);
    if (response) return response;
    console.error(`push: request failed: ${safeErrorText(err)}`);
    return error(c, 500, 'Internal server error');
  });

  const service = (db: AuthEnv['Variables']['db']) => createPushService(db, { sender });

  routes.get('/public-key', async (c) =>
    c.json({ publicKey: await service(c.get('db')).getPublicKey() }),
  );

  routes.get('/devices', async (c) => c.json(await service(c.get('db')).listDevices()));

  routes.post('/devices', async (c) => {
    const parsed = createPushSubscriptionRequestSchema.safeParse(await parseJsonBody(c));
    if (!parsed.success) return error(c, 400, firstIssueMessage(parsed.error));
    return c.json(await service(c.get('db')).subscribe(parsed.data), 201);
  });

  routes.delete('/devices/:id', async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0 || id > 2_147_483_647) return error(c, 404, 'Not found');
    await service(c.get('db')).removeDevice(id);
    return c.body(null, 204);
  });

  routes.post('/test', async (c) => c.json(await service(c.get('db')).sendTest()));

  return routes;
}
