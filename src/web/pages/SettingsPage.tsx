import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import type {
  ApiTokenMetadata,
  ChangePasswordRequest,
  CreateApiTokenResponse,
  GitHubStatusResponse,
} from '../../shared/contracts.js';
import { api, ApiError } from '../api/client.js';
import { githubInstallationLabel } from '../lib/githubInstallationLabel.js';

function errorMessage(err: unknown): string {
  return err instanceof ApiError ? err.message : 'Something went wrong. Please try again.';
}

function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

type CopyState = 'idle' | 'copied' | 'unavailable';

export default function SettingsPage() {
  const [tokens, setTokens] = useState<ApiTokenMetadata[] | null>(null);
  const [tokensError, setTokensError] = useState<string | null>(null);
  const [tokenName, setTokenName] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const [revealed, setRevealed] = useState<CreateApiTokenResponse | null>(null);
  const [copyState, setCopyState] = useState<CopyState>('idle');
  const tokenFieldRef = useRef<HTMLTextAreaElement | null>(null);
  const [revokeArmedId, setRevokeArmedId] = useState<number | null>(null);
  const [revokingId, setRevokingId] = useState<number | null>(null);
  const revokingRef = useRef<number | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const [githubStatus, setGithubStatus] = useState<GitHubStatusResponse | null>(null);
  const [githubError, setGithubError] = useState<string | null>(null);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordSuccess, setPasswordSuccess] = useState<string | null>(null);
  const [passwordBusy, setPasswordBusy] = useState(false);
  const passwordSubmitting = useRef(false);

  const loadTokens = useCallback(async () => {
    try {
      setTokens(await api<ApiTokenMetadata[]>('/api/v1/settings/api-tokens'));
      setTokensError(null);
    } catch (err) {
      setTokensError(errorMessage(err));
    }
  }, []);

  const loadGithubStatus = useCallback(async () => {
    try {
      setGithubStatus(await api<GitHubStatusResponse>('/api/v1/github/status'));
      setGithubError(null);
    } catch (err) {
      setGithubError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void loadTokens();
    void loadGithubStatus();
  }, [loadTokens, loadGithubStatus]);

  async function onCreateToken(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creatingRef.current) return;
    const name = tokenName.trim();
    if (name === '') {
      setCreateError('Name is required');
      return;
    }
    creatingRef.current = true;
    setCreating(true);
    setCreateError(null);
    try {
      const created = await api<CreateApiTokenResponse>(
        '/api/v1/settings/api-tokens',
        jsonInit('POST', { name }),
      );
      setRevealed(created);
      setCopyState('idle');
      setTokenName('');
      await loadTokens();
    } catch (err) {
      setCreateError(errorMessage(err));
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  }

  function dismissRevealed() {
    setRevealed(null);
    setCopyState('idle');
  }

  async function copyRevealed() {
    if (revealed === null) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(revealed.token);
      setCopyState('copied');
    } catch {
      tokenFieldRef.current?.focus();
      tokenFieldRef.current?.select();
      setCopyState('unavailable');
    }
  }

  async function revokeToken(id: number) {
    if (revokingRef.current !== null) return;
    revokingRef.current = id;
    setRevokingId(id);
    setRevokeError(null);
    try {
      await api(`/api/v1/settings/api-tokens/${String(id)}`, { method: 'DELETE' });
      setRevokeArmedId(null);
      await loadTokens();
    } catch (err) {
      setRevokeError(errorMessage(err));
    } finally {
      revokingRef.current = null;
      setRevokingId(null);
    }
  }

  async function onChangePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (passwordSubmitting.current) return;
    setPasswordSuccess(null);
    if (currentPassword === '') {
      setPasswordError('Current password is required');
      return;
    }
    if (newPassword.length < 12) {
      setPasswordError('Password must be at least 12 characters');
      return;
    }
    passwordSubmitting.current = true;
    setPasswordBusy(true);
    setPasswordError(null);
    try {
      const payload: ChangePasswordRequest = { currentPassword, newPassword };
      await api('/api/v1/auth/change-password', jsonInit('POST', payload));
      setCurrentPassword('');
      setNewPassword('');
      setPasswordSuccess('Password changed successfully.');
    } catch (err) {
      setPasswordError(errorMessage(err));
    } finally {
      passwordSubmitting.current = false;
      setPasswordBusy(false);
    }
  }

  return (
    <main className="page">
      <h1>Settings</h1>

      <p className="state-message">
        Per-project automation when a pull request is merged is set per project —{' '}
        <Link className="settings-link" to="/projects">
          manage it on the Projects page
        </Link>
        .
      </p>

      <section className="detail-section" aria-labelledby="settings-tokens-title">
        <h2 id="settings-tokens-title">MCP tokens</h2>
        <p className="state-message">
          Tokens let MCP clients (Cursor, Claude Code) act on this board. Create a token, paste it
          into your MCP client config, and keep it secret.
        </p>

        <form className="auth-form" onSubmit={onCreateToken} noValidate>
          {createError !== null && (
            <p className="inline-error" role="alert">
              {createError}
            </p>
          )}
          <div className="field">
            <label htmlFor="settings-token-name">Token name</label>
            <input
              id="settings-token-name"
              name="token-name"
              type="text"
              autoComplete="off"
              placeholder="e.g. Cursor on my laptop"
              value={tokenName}
              disabled={creating}
              onChange={(event) => setTokenName(event.target.value)}
              required
            />
          </div>
          <div className="form-actions">
            <button type="submit" className="primary-button" disabled={creating}>
              {creating ? 'Creating…' : 'Create token'}
            </button>
          </div>
        </form>

        {revealed !== null && (
          <div className="token-reveal" role="region" aria-label="New token — copy it now">
            <p className="token-reveal-title">Copy your token now</p>
            <p className="token-warning" id="settings-token-warning">
              This token is shown only once — after you dismiss this panel it cannot be retrieved
              again. Store it in your MCP client config (Cursor <code>mcp.json</code> / Claude
              Code <code>.mcp.json</code>), never commit it to version control, and treat it like a
              password.
            </p>
            <div className="field">
              <label htmlFor="settings-token-value">Token (shown once)</label>
              <textarea
                id="settings-token-value"
                className="token-reveal-value"
                ref={tokenFieldRef}
                rows={2}
                readOnly
                value={revealed.token}
                aria-describedby="settings-token-warning"
              />
            </div>
            <div className="token-reveal-actions">
              <button type="button" className="primary-button" onClick={copyRevealed}>
                {copyState === 'copied' ? 'Copied' : 'Copy token'}
              </button>
              <button type="button" className="secondary-button" onClick={dismissRevealed}>
                Dismiss
              </button>
            </div>
            {copyState === 'copied' && (
              <p className="copy-status" role="status">
                Copied to clipboard.
              </p>
            )}
            {copyState === 'unavailable' && (
              <p className="copy-status copy-status-error" role="status">
                Clipboard unavailable — the token above is selected. Press Ctrl+C (Cmd+C on macOS)
                to copy it manually.
              </p>
            )}
          </div>
        )}

        {revokeError !== null && (
          <p className="inline-error" role="alert">
            {revokeError}
          </p>
        )}

        {tokensError !== null && (
          <div className="inline-error" role="alert">
            <p>{tokensError}</p>
            <button
              type="button"
              className="secondary-button"
              onClick={() => void loadTokens()}
            >
              Retry
            </button>
          </div>
        )}

        {tokens === null && tokensError === null && (
          <p className="state-message" aria-busy="true">
            Loading tokens…
          </p>
        )}

        {tokens !== null && tokens.length === 0 && (
          <p className="state-message">No tokens yet — create your first token above.</p>
        )}

        {tokens !== null && tokens.length > 0 && (
          <div className="token-list">
            {tokens.map((token) => {
              const revoked = token.revokedAt !== null;
              const armed = revokeArmedId === token.id && !revoked;
              const revoking = revokingId === token.id;
              return (
                <div
                  key={token.id}
                  className={revoked ? 'token-row token-row--revoked' : 'token-row'}
                >
                  <div className="token-row-top">
                    <span className="entity-title">{token.name}</span>
                    {revoked && <span className="chip">Revoked</span>}
                  </div>
                  <div className="token-meta">
                    <span>
                      Created <time dateTime={token.createdAt}>{formatDate(token.createdAt)}</time>
                    </span>
                    <span>
                      {token.lastUsedAt !== null ? (
                        <>
                          Last used{' '}
                          <time dateTime={token.lastUsedAt}>{formatDate(token.lastUsedAt)}</time>
                        </>
                      ) : (
                        'Last used: Never'
                      )}
                    </span>
                    {token.revokedAt !== null && (
                      <span>
                        Revoked <time dateTime={token.revokedAt}>{formatDate(token.revokedAt)}</time>
                      </span>
                    )}
                  </div>
                  {!revoked && (
                    <div className="token-actions">
                      {armed ? (
                        <div className="revoke-arm">
                          <p className="revoke-arm-text">
                            Revoke this token? MCP clients using it will stop working.
                          </p>
                          <div className="revoke-arm-actions">
                            <button
                              type="button"
                              className="primary-button"
                              disabled={revoking}
                              onClick={() => void revokeToken(token.id)}
                            >
                              {revoking ? 'Revoking…' : 'Revoke token'}
                            </button>
                            <button
                              type="button"
                              className="secondary-button"
                              disabled={revoking}
                              onClick={() => setRevokeArmedId(null)}
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="secondary-button"
                          disabled={revokingId !== null}
                          onClick={() => {
                            setRevokeError(null);
                            setRevokeArmedId(token.id);
                          }}
                        >
                          Revoke
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="detail-section" aria-labelledby="settings-github-title">
        <h2 id="settings-github-title">GitHub App</h2>

        {githubError !== null && (
          <div className="inline-error" role="alert">
            <p>{githubError}</p>
            <button
              type="button"
              className="secondary-button"
              onClick={() => void loadGithubStatus()}
            >
              Retry
            </button>
          </div>
        )}

        {githubStatus === null && githubError === null && (
          <p className="state-message" aria-busy="true">
            Loading GitHub status…
          </p>
        )}

        {githubStatus !== null &&
          (githubStatus.configured ? (
            <>
              <p className="github-status-line">
                <span className="chip github-connected">Connected</span>
              </p>
              {githubStatus.installations.length === 0 ? (
                <p className="state-message">
                  No GitHub App installations found. Install the GitHub App on an account, then
                  reload this page.
                </p>
              ) : (
                <>
                  <p className="state-message">Installed on:</p>
                  <ul className="chip-row">
                    {githubStatus.installations.map((installation) => (
                      <li key={installation.id} className="chip mono-chip">
                        {githubInstallationLabel(installation)}
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </>
          ) : (
            <div className="hint-card" role="note">
              <p className="hint-card-title">Not configured</p>
              <p>
                Set <code>GITHUB_APP_ID</code>, <code>GITHUB_APP_PRIVATE_KEY</code> and{' '}
                <code>GITHUB_WEBHOOK_SECRET</code> in the server environment, then reload this
                page. You can still add repositories manually on the Repositories page.
              </p>
            </div>
          ))}
      </section>

      <section className="detail-section" aria-labelledby="settings-password-title">
        <h2 id="settings-password-title">Change password</h2>

        <form className="auth-form" onSubmit={onChangePassword} noValidate>
          {passwordError !== null && (
            <p className="inline-error" role="alert">
              {passwordError}
            </p>
          )}
          {passwordSuccess !== null && (
            <p className="success-message" role="status">
              {passwordSuccess}
            </p>
          )}

          <div className="field">
            <label htmlFor="settings-current-password">Current password</label>
            <input
              id="settings-current-password"
              name="current-password"
              type="password"
              autoComplete="current-password"
              value={currentPassword}
              disabled={passwordBusy}
              onChange={(event) => setCurrentPassword(event.target.value)}
              required
            />
          </div>

          <div className="field">
            <label htmlFor="settings-new-password">New password</label>
            <input
              id="settings-new-password"
              name="new-password"
              type="password"
              autoComplete="new-password"
              value={newPassword}
              disabled={passwordBusy}
              onChange={(event) => setNewPassword(event.target.value)}
              aria-describedby="settings-new-password-hint"
              required
            />
            <span className="field-hint" id="settings-new-password-hint">
              At least 12 characters.
            </span>
          </div>

          <div className="form-actions">
            <button type="submit" className="primary-button" disabled={passwordBusy}>
              {passwordBusy ? 'Changing…' : 'Change password'}
            </button>
          </div>
        </form>
      </section>
    </main>
  );
}
