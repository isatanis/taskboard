import { describe, expect, it } from 'vitest';
import { localDatabaseUrl, QaRefusal } from '../../scripts/qa/guard.js';

describe('qa:local database URL guard', () => {
  it('accepts a local database and connects to the address it checked', () => {
    expect(localDatabaseUrl('postgres://u:p@localhost:5433/qa')).toBe(
      'postgres://u:p@127.0.0.1:5433/qa',
    );
    expect(localDatabaseUrl('postgresql://u:p@127.0.0.1/qa')).toBe(
      'postgresql://u:p@127.0.0.1/qa',
    );
    expect(localDatabaseUrl('postgres://u@[::1]:5432/qa')).toBe('postgres://u@[::1]:5432/qa');
  });

  it.each([
    undefined,
    '',
    'not a url',
    'mysql://u@localhost/qa',
    'postgres://u:p@db.example.com:5432/qa',
    'postgres://u:p@10.0.0.5/qa',
    'postgres://u:p@db:5432/qa',
    'postgres://localhost@db.example.com/qa',
    'postgres://u:p@localhost.example.com/qa',
    'postgres://u:p@localhost/qa?host=db.example.com',
    'postgres://u:p@localhost',
    'postgres:///qa',
    'socket:/var/run/postgresql?db=qa',
  ])('refuses %s', (url) => {
    expect(() => localDatabaseUrl(url)).toThrow(QaRefusal);
  });
});
