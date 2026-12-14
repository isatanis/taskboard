import type { GitHubInstallationResponse } from '../../shared/contracts.js';

/**
 * Human-readable label for a GitHub App installation: the account it is
 * installed on (e.g. `acme (Organization)`) rather than the numeric
 * installation id, which means nothing to the person picking an account.
 * Falls back to `Installation <id>` when GitHub reported no account.
 */
export function githubInstallationLabel(installation: GitHubInstallationResponse): string {
  if (installation.accountLogin !== null) {
    return installation.accountType !== null
      ? `${installation.accountLogin} (${installation.accountType})`
      : installation.accountLogin;
  }
  return `Installation ${String(installation.id)}`;
}
