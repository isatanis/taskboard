import { describe, it, expect } from 'vitest';
import {
  createMcpRateLimiter,
  MCP_RATE_LIMIT,
  MCP_RATE_WINDOW_MS,
} from '../../src/server/auth/middleware.js';

describe('createMcpRateLimiter (sliding window)', () => {
  it('allows 120 requests in the window and rejects the 121st', () => {
    let now = 1_000_000;
    const limiter = createMcpRateLimiter({ now: () => now });

    for (let i = 0; i < MCP_RATE_LIMIT; i++) {
      expect(limiter.take(1)).toBeNull();
    }
    const retryAfter = limiter.take(1);
    expect(retryAfter).toBe(Math.ceil(MCP_RATE_WINDOW_MS / 1000));
  });

  it('does not extend the block when the client keeps retrying', () => {
    let now = 1_000_000;
    const limiter = createMcpRateLimiter({ now: () => now });

    for (let i = 0; i < MCP_RATE_LIMIT; i++) limiter.take(1);
    expect(limiter.take(1)).toBeGreaterThan(0);

    now += 30_000;
    for (let i = 0; i < 50; i++) expect(limiter.take(1)).toBe(30);

    now += 30_000;
    expect(limiter.take(1)).toBeNull();
  });

  it('counts tokens separately', () => {
    let now = 1_000_000;
    const limiter = createMcpRateLimiter({ now: () => now });

    for (let i = 0; i < MCP_RATE_LIMIT; i++) {
      expect(limiter.take(1)).toBeNull();
    }
    expect(limiter.take(1)).toBeGreaterThan(0);
    expect(limiter.take(2)).toBeNull();
  });

  it('accepts a request once its timestamp leaves the 60-second window', () => {
    let now = 0;
    const limiter = createMcpRateLimiter({ now: () => now });

    expect(limiter.take(7)).toBeNull();
    for (let i = 1; i < MCP_RATE_LIMIT; i++) limiter.take(7);
    expect(limiter.take(7)).toBeGreaterThan(0);

    now = MCP_RATE_WINDOW_MS;
    expect(limiter.take(7)).toBeNull();
  });
});
