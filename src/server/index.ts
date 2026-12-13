import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { parseEnv } from './env.js';

const env = parseEnv();
const app = createApp({ db: undefined });

serve({ fetch: app.fetch, port: env.PORT }, (info) => {
  console.log(`taskboard listening on http://localhost:${info.port}`);
});
