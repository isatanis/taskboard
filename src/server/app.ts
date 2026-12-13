import { Hono } from 'hono';

export interface AppDeps {
  db: unknown;
}

export function createApp(deps: AppDeps): Hono {
  void deps;
  const app = new Hono();
  app.get('/healthz', (c) => c.json({ status: 'ok' }));
  return app;
}
