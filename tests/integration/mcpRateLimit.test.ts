import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { setupTestDb, truncateAll, testDb, closeTestDb } from '../setup/testDb.js';
import { createApp } from '../../src/server/app.js';
import { apiTokens } from '../../src/server/db/schema.js';
import { hashToken } from '../../src/server/auth/tokens.js';
import { createAgentsService } from '../../src/server/services/agents.js';
import { MCP_RATE_LIMIT, MCP_RATE_WINDOW_MS } from '../../src/server/auth/middleware.js';

const url = process.env.TEST_DATABASE_URL;

type App = ReturnType<typeof createApp>;
let app: App;
let now = 1_000_000;

async function seedToken(name: string, raw: string): Promise<number> {
  const [row] = await testDb
    .insert(apiTokens)
    .values({ name, tokenHash: hashToken(raw) })
    .returning({ id: apiTokens.id });
  return row.id;
}

async function probeMcp(token?: string): Promise<Response> {
  const headers: Record<string, string> = {
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
  };
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  return app.request('/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
}

async function exhaust(token: string): Promise<void> {
  for (let i = 0; i < MCP_RATE_LIMIT; i++) {
    const res = await probeMcp(token);
    expect(res.status).toBe(200);
  }
}

describe.skipIf(!url)('/mcp per-token rate limit', () => {
  beforeAll(setupTestDb);
  afterAll(closeTestDb);
  beforeEach(async () => {
    await truncateAll(testDb);
    now = 1_000_000;
    app = createApp({ db: testDb, now: () => now });
  });

  it('returns 429 with a JSON error and Retry-After after 120 requests, without reaching MCP', async () => {
    const token = 'tb_rate-limit-token';
    await seedToken('rate-limit', token);

    await exhaust(token);

    const blocked = await probeMcp(token);
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual({
      error: 'Too many MCP requests. Try again later.',
    });
    expect(blocked.headers.get('retry-after')).toBe(String(MCP_RATE_WINDOW_MS / 1000));
    expect(blocked.headers.get('content-type') ?? '').toMatch(/application\/json/);
  });

  it('applies the same limit to a token that belongs to a registered agent', async () => {
    const token = 'tb_rate-limit-agent-token';
    const tokenId = await seedToken('agent-token', token);
    await createAgentsService(testDb).registerAgent({
      tokenId,
      displayName: 'Rate limited agent',
      kind: 'runner',
    });

    await exhaust(token);

    const blocked = await probeMcp(token);
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual({
      error: 'Too many MCP requests. Try again later.',
    });
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('counts tokens separately', async () => {
    const a = 'tb_rate-limit-token-a';
    const b = 'tb_rate-limit-token-b';
    await seedToken('token-a', a);
    await seedToken('token-b', b);

    await exhaust(a);
    expect((await probeMcp(a)).status).toBe(429);

    const other = await probeMcp(b);
    expect(other.status).toBe(200);
  });

  it('accepts the client again after the window while it keeps retrying', async () => {
    const token = 'tb_rate-limit-retry-token';
    await seedToken('retry-token', token);

    await exhaust(token);
    expect((await probeMcp(token)).status).toBe(429);

    now += 30_000;
    for (let i = 0; i < 50; i++) {
      const stillBlocked = await probeMcp(token);
      expect(stillBlocked.status).toBe(429);
      expect(stillBlocked.headers.get('retry-after')).toBe('30');
    }

    now += 30_000;
    const recovered = await probeMcp(token);
    expect(recovered.status).toBe(200);
  });

  it('does not rate-limit a missing, unknown, or revoked token', async () => {
    const token = 'tb_rate-limit-revoked';
    const tokenId = await seedToken('revoked-token', token);
    await testDb.update(apiTokens).set({ revokedAt: new Date() }).where(eq(apiTokens.id, tokenId));

    for (let i = 0; i < MCP_RATE_LIMIT + 1; i++) {
      expect((await probeMcp()).status).toBe(401);
      expect((await probeMcp('tb_unknown-rate-limit')).status).toBe(401);
      expect((await probeMcp(token)).status).toBe(401);
    }

    const live = 'tb_rate-limit-after-401';
    await seedToken('after-401', live);
    expect((await probeMcp(live)).status).toBe(200);
  });

  it('counts GET /mcp/attachments/:id against the same per-token limit', async () => {
    const token = 'tb_rate-limit-download-token';
    await seedToken('download-token', token);

    await exhaust(token);

    const blocked = await app.request('/mcp/attachments/1', {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual({
      error: 'Too many MCP requests. Try again later.',
    });
  });
});
