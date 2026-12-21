import { describe, it, expect } from 'vitest';
import { createApp } from '../../src/server/app.js';

describe('GET /healthz', () => {
  it('returns 200 with a null commit when SOURCE_COMMIT is unset', async () => {
    const res = await createApp({} as never).request('/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', commit: null });
  });

  it('reports the configured source commit', async () => {
    const sha = 'a'.repeat(40);
    const res = await createApp({ sourceCommit: sha } as never).request('/healthz');
    expect(await res.json()).toEqual({ status: 'ok', commit: sha });
  });
});
