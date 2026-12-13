import { describe, it, expect } from 'vitest';
import { hashPassword, verifyPassword } from '../../src/server/auth/password.js';

describe('hashPassword / verifyPassword', () => {
  it('hashes to an Argon2id PHC string that is not the plaintext', async () => {
    const pw = 'correct horse battery staple';
    const hash = await hashPassword(pw);
    expect(hash).not.toBe(pw);
    expect(hash).not.toContain(pw);
    expect(hash.startsWith('$argon2id$')).toBe(true);
  });

  it('verifies the correct password', async () => {
    const pw = 'correct horse battery staple';
    const hash = await hashPassword(pw);
    expect(await verifyPassword(pw, hash)).toBe(true);
  });

  it('rejects a wrong password', async () => {
    const pw = 'correct horse battery staple';
    const hash = await hashPassword(pw);
    expect(await verifyPassword('wrong', hash)).toBe(false);
  });

  it('returns false (does not throw) for a malformed stored hash', async () => {
    await expect(verifyPassword('whatever', 'not-a-hash')).resolves.toBe(false);
    await expect(verifyPassword('whatever', '')).resolves.toBe(false);
    await expect(
      verifyPassword('whatever', '$argon2id$v=19$m=65536,t=3,p=4$garbage'),
    ).resolves.toBe(false);
  });

  it('uses a fresh salt per hash (same password, different hashes, both verify)', async () => {
    const pw = 's3cret!';
    const h1 = await hashPassword(pw);
    const h2 = await hashPassword(pw);
    expect(h1).not.toBe(h2);
    expect(await verifyPassword(pw, h1)).toBe(true);
    expect(await verifyPassword(pw, h2)).toBe(true);
  });
});
