import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import { api, ApiError } from '../api/client.js';
import type { MeResponse, SetupStateResponse } from '../../shared/contracts.js';

const PASSWORD_TOO_SHORT = 'Password must be at least 12 characters';

export default function SetupPage() {
  const navigate = useNavigate();
  const submitting = useRef(false);
  const [ready, setReady] = useState(false);
  const [alreadyConfigured, setAlreadyConfigured] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api<SetupStateResponse>('/api/v1/auth/setup-state')
      .then((state) => {
        if (cancelled) return;
        if (!state.needsSetup) setAlreadyConfigured(true);
        setReady(true);
      })
      .catch(() => {
        // Fail open to the form: the setup endpoint remains the authority
        // and its errors (including the already-configured 404) surface inline.
        if (!cancelled) setReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    // Mirror the server's password rule locally; the server still validates.
    if (password.length < 12) {
      setError(PASSWORD_TOO_SHORT);
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      await api<MeResponse>('/api/v1/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), password }),
      });
      navigate('/issues', { replace: true });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        // Account already exists (lost a setup race): send the user to login.
        navigate('/login', { replace: true });
        return;
      }
      setError(err instanceof ApiError ? err.message : 'Something went wrong. Please try again.');
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  if (alreadyConfigured) return <Navigate to="/login" replace />;
  if (!ready) return <p className="auth-loading">Loading…</p>;

  return (
    <main className="auth-page">
      <section className="auth-card" aria-labelledby="setup-title">
        <p className="auth-wordmark">Taskboard</p>
        <h1 id="setup-title" className="auth-title">
          Set up your account
        </h1>
        <p className="auth-subtitle">
          Create the first account for this workspace. You will be signed in right away.
        </p>

        {error !== null && (
          <p className="auth-error" role="alert">
            {error}
          </p>
        )}

        <form className="auth-form" onSubmit={onSubmit}>
          <div className="field">
            <label htmlFor="setup-email">Email</label>
            <input
              id="setup-email"
              name="email"
              type="email"
              autoComplete="email"
              inputMode="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              required
            />
          </div>

          <div className="field">
            <label htmlFor="setup-password">Password</label>
            <input
              id="setup-password"
              name="password"
              type="password"
              autoComplete="new-password"
              aria-describedby="setup-password-hint"
              aria-invalid={error === PASSWORD_TOO_SHORT || undefined}
              value={password}
              onChange={(event) => {
                setPassword(event.target.value);
                if (error === PASSWORD_TOO_SHORT && event.target.value.length >= 12) {
                  setError(null);
                }
              }}
              required
            />
            <span id="setup-password-hint" className="field-hint">
              At least 12 characters.
            </span>
          </div>

          <button type="submit" className="auth-submit" disabled={busy}>
            {busy ? 'Creating account…' : 'Create account'}
          </button>
        </form>

        <p className="auth-switch">
          Already have an account?{' '}
          <Link className="auth-switch-link" to="/login">
            Log in
          </Link>
        </p>
      </section>
    </main>
  );
}
