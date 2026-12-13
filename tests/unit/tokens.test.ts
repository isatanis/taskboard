import { describe, it, expect } from 'vitest';
import {
  newApiToken,
  newSessionToken,
  hashToken,
  tokenMatches,
} from '../../src/server/auth/tokens.js';

describe('newApiToken', () => {
  it('returns tb_ + base64url of 32 bytes', () => {
    const tok = newApiToken();
    expect(tok).toMatch(/^tb_[A-Za-z0-9_-]+$/);
    // 32 bytes -> 43 base64url chars (no padding) + "tb_" prefix.
    expect(tok).toHaveLength(3 + 43);
    expect(Buffer.from(tok.slice(3), 'base64url')).toHaveLength(32);
  });

  it('returns distinct tokens on successive calls', () => {
    expect(newApiToken()).not.toBe(newApiToken());
  });
});

describe('newSessionToken', () => {
  it('returns base64url of 32 bytes without prefix', () => {
    const tok = newSessionToken();
    expect(tok).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(tok).toHaveLength(43);
    expect(Buffer.from(tok, 'base64url')).toHaveLength(32);
  });

  it('returns distinct tokens on successive calls', () => {
    expect(newSessionToken()).not.toBe(newSessionToken());
  });
});

describe('hashToken', () => {
  it('returns hex SHA-256 (64 lowercase hex chars) and is deterministic', () => {
    const tok = newApiToken();
    const hash = hashToken(tok);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken(tok)).toBe(hash);
  });

  it('returns different hashes for different tokens', () => {
    expect(hashToken(newApiToken())).not.toBe(hashToken(newApiToken()));
  });
});

describe('tokenMatches', () => {
  it('returns true for a token and its hash', () => {
    const tok = newApiToken();
    expect(tokenMatches(tok, hashToken(tok))).toBe(true);
  });

  it('returns false for a tampered token', () => {
    const tok = newApiToken();
    expect(tokenMatches(tok + 'x', hashToken(tok))).toBe(false);
  });

  it('returns false for a different token', () => {
    const tok = newApiToken();
    expect(tokenMatches(newApiToken(), hashToken(tok))).toBe(false);
  });

  it('returns false (does not throw) for hashes of a different length', () => {
    const tok = newApiToken();
    expect(tokenMatches(tok, '')).toBe(false);
    expect(tokenMatches(tok, 'abc')).toBe(false);
    expect(tokenMatches(tok, hashToken(tok) + 'ab')).toBe(false);
    expect(tokenMatches(tok, hashToken(tok).slice(0, 32))).toBe(false);
  });

  it('returns false for a same-length but wrong hash', () => {
    const tok = newApiToken();
    expect(tokenMatches(tok, '0'.repeat(64))).toBe(false);
  });
});
