import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { installGracefulShutdown, SHUTDOWN_TIMEOUT_MS } from '../../src/server/shutdown.js';

const port = Number(process.env.PORT ?? '0');
const timeoutMs = process.env.SHUTDOWN_HARNESS_TIMEOUT_MS
  ? Number(process.env.SHUTDOWN_HARNESS_TIMEOUT_MS)
  : SHUTDOWN_TIMEOUT_MS;

const app = new Hono();
app.get('/healthz', (c) => c.text('ok'));
app.get('/hang', () => {
  console.log('harness hang entered');
  return new Promise(() => undefined);
});

const server = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }, (info) => {
  console.log(`harness listening on ${info.port}`);
});

installGracefulShutdown({
  server,
  timeoutMs,
  onDrainStart: () => console.log('harness draining'),
  closePool: async () => undefined,
});
