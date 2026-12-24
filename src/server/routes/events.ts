import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { requireSession, type AuthEnv } from '../auth/middleware.js';
import { sessions } from '../db/schema.js';
import type { ChangeHub } from '../services/changeHints.js';

const SESSION_CHECK_MS = 1_000;
const KEEPALIVE_MS = 15_000;

async function sessionIsActive(
  db: AuthEnv['Variables']['db'],
  sessionId: number,
): Promise<boolean> {
  if (!db) return false;
  const [row] = await db
    .select({ expiresAt: sessions.expiresAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  return row !== undefined && row.expiresAt.getTime() > Date.now();
}

/**
 * Session-only change stream. The payload is a hint; pages refetch through
 * their existing endpoints. API tokens are not accepted.
 */
export function createEventsRoutes(hub: ChangeHub): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  routes.get('/', requireSession, async (c) => {
    const db = c.get('db');
    const sessionId = c.get('sessionId');
    c.header('X-Accel-Buffering', 'no');
    return streamSSE(c, async (stream) => {
      let closed = false;
      let hinted = false;
      let wake: (() => void) | undefined;
      const unsubscribe = hub.subscribe(() => {
        hinted = true;
        wake?.();
      });
      await hub.ensureListening();
      const close = () => {
        closed = true;
        wake?.();
      };
      stream.onAbort(close);

      let lastKeepalive = Date.now();
      try {
        await stream.writeSSE({ data: 'ready', retry: 1000 });
        while (!closed && !stream.aborted && !stream.closed) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, SESSION_CHECK_MS);
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          wake = undefined;
          if (closed || stream.aborted || stream.closed) break;
          if (!(await sessionIsActive(db, sessionId))) break;
          if (hinted) {
            hinted = false;
            await stream.writeSSE({ data: 'changed' });
            lastKeepalive = Date.now();
            continue;
          }
          if (Date.now() - lastKeepalive >= KEEPALIVE_MS) {
            await stream.write(': keepalive\n\n');
            lastKeepalive = Date.now();
          }
        }
      } finally {
        unsubscribe();
      }
    });
  });

  return routes;
}
