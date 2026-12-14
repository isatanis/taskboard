import { describe, it, expect } from 'vitest';
import { githubInstallationLabel } from '../../src/web/lib/githubInstallationLabel.js';

describe('githubInstallationLabel', () => {
  it('shows the account login and type, not the numeric installation id', () => {
    expect(
      githubInstallationLabel({ id: 192726755, accountLogin: 'acme', accountType: 'Organization' }),
    ).toBe('acme (Organization)');
  });

  it('shows the login alone when the type is unknown', () => {
    expect(githubInstallationLabel({ id: 7, accountLogin: 'isa', accountType: null })).toBe('isa');
  });

  it('falls back to the installation id when GitHub reported no account', () => {
    expect(githubInstallationLabel({ id: 42, accountLogin: null, accountType: null })).toBe(
      'Installation 42',
    );
  });
});
