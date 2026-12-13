import { describe, it, expect } from 'vitest';
import { createApp } from '../../src/server/app.js';

describe('GET /healthz', () => {
  it('returns 200 {status:"ok"}', async () => {
    const res = await createApp({} as never).request('/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });
});
