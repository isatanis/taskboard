import { describe, it, expect } from 'vitest';
import {
  createLoginRateLimiter,
  loginRateLimitKey,
} from '../../src/server/auth/middleware.js';

const MINUTE = 60 * 1000;

describe('createLoginRateLimiter (sliding window)', () => {
  it('blocks at 5 failures within the window and decays sub-threshold failures after 15 minutes', () => {
    let now = 1_000_000;
    const limiter = createLoginRateLimiter({ now: () => now });
    const key = '1.2.3.4:user@example.com';

    for (let i = 0; i < 4; i++) limiter.recordFailure(key);
    expect(limiter.isBlocked(key)).toBe(false);

    // The 4 failures age out of the sliding window.
    now += 15 * MINUTE + 1;
    expect(limiter.isBlocked(key)).toBe(false);

    limiter.recordFailure(key);
    expect(limiter.isBlocked(key)).toBe(false);

    for (let i = 0; i < 4; i++) limiter.recordFailure(key);
    expect(limiter.isBlocked(key)).toBe(true);

    // Success clears the key entirely.
    limiter.recordSuccess(key);
    expect(limiter.isBlocked(key)).toBe(false);
  });

  it('accepts a bare now() function (factory form)', () => {
    let now = 0;
    const limiter = createLoginRateLimiter(() => now);
    for (let i = 0; i < 5; i++) limiter.recordFailure('k');
    expect(limiter.isBlocked('k')).toBe(true);
    now += 15 * MINUTE + 1;
    expect(limiter.isBlocked('k')).toBe(false);
  });
});

describe('loginRateLimitKey', () => {
  function ctxWith(headers: Record<string, string>) {
    return {
      req: {
        header: (name: string) => headers[name.toLowerCase()],
      },
    } as never;
  }

  it('prefers x-real-ip, else the last x-forwarded-for hop, else unknown', () => {
    expect(
      loginRateLimitKey(
        ctxWith({ 'x-real-ip': '9.9.9.9', 'x-forwarded-for': '1.1.1.1, 2.2.2.2' }),
        'User@Example.com',
      ),
    ).toBe('9.9.9.9:user@example.com');
    expect(
      loginRateLimitKey(ctxWith({ 'x-forwarded-for': '1.1.1.1, 2.2.2.2' }), 'User@Example.com'),
    ).toBe('2.2.2.2:user@example.com');
    expect(loginRateLimitKey(ctxWith({}), 'User@Example.com')).toBe('unknown:user@example.com');
  });
});
