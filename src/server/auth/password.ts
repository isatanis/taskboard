import * as argon2 from 'argon2';

export function hashPassword(pw: string): Promise<string> {
  return argon2.hash(pw, { type: argon2.argon2id });
}

export async function verifyPassword(pw: string, hash: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, pw);
  } catch {
    // A malformed stored hash is a failed verification, not a server error:
    // callers must be able to answer a generic 401.
    return false;
  }
}
