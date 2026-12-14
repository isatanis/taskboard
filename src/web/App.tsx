import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Navigate,
  NavLink,
  Outlet,
  Route,
  Routes,
  useNavigate,
} from 'react-router-dom';
import { api } from './api/client.js';
import QuickCreate from './components/QuickCreate.js';
import BoardPage from './pages/BoardPage.js';
import InsightsPage from './pages/InsightsPage.js';
import IssueDetailPage from './pages/IssueDetailPage.js';
import IssuesPage from './pages/IssuesPage.js';
import LoginPage from './pages/LoginPage.js';
import ProjectsPage from './pages/ProjectsPage.js';
import RepositoriesPage from './pages/RepositoriesPage.js';
import SettingsPage from './pages/SettingsPage.js';
import SetupPage from './pages/SetupPage.js';
import type { MeResponse, SetupStateResponse } from '../shared/contracts.js';

/**
 * Dispatched on `window` by the shell (Cmd/Ctrl+K and the `+` button).
 * The quick-create dialog (Task 5.5) listens for this event name.
 */
export const QUICK_CREATE_EVENT = 'taskboard:quick-create';

function openQuickCreate(): void {
  window.dispatchEvent(new CustomEvent(QUICK_CREATE_EVENT));
}

const NAV_ITEMS = [
  { to: '/issues', label: 'Issues', icon: 'M3 5h2m4 0h12M3 12h2m4 0h12M3 19h2m4 0h12' },
  { to: '/board', label: 'Board', icon: 'M3 4h6v16H3zM15 4h6v10h-6z' },
  {
    to: '/insights',
    label: 'Insights',
    mobileLabel: 'Stats',
    icon: 'M4 20h16M7 20v-6M12 20V6M17 20v-9',
  },
  { to: '/projects', label: 'Projects', icon: 'M2 5h8l2 3h10v12H2zM2 11h20' },
  {
    to: '/repositories',
    label: 'Repositories',
    mobileLabel: 'Repos',
    icon: 'M5 19V3h15v14H7a2 2 0 0 0 0 4h13M9 7h7m-7 4h4',
  },
  {
    to: '/settings',
    label: 'Settings',
    icon: 'M3 7h4m5 0h9M3 17h9m5 0h4M7 4h5v6H7zM12 14h5v6h-5z',
  },
];

function NavigationLinks({ mobile = false }: { mobile?: boolean }) {
  return NAV_ITEMS.map((item) => (
    <NavLink
      key={item.to}
      to={item.to}
      aria-label={item.label}
      className={({ isActive }) => (isActive ? 'nav-link active' : 'nav-link')}
    >
      <svg
        aria-hidden="true"
        width="20"
        height="20"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
      >
        <path d={item.icon} />
      </svg>
      <span>{mobile ? item.mobileLabel ?? item.label : item.label}</span>
    </NavLink>
  ));
}

/** `/login` probes setup-state once so an unconfigured app lands on `/setup`. */
function LoginRoute() {
  const [needsSetup, setNeedsSetup] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    api<SetupStateResponse>('/api/v1/auth/setup-state')
      .then((state) => {
        if (!cancelled) setNeedsSetup(state.needsSetup);
      })
      .catch(() => {
        if (!cancelled) setNeedsSetup(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (needsSetup === null) return <p className="auth-loading">Loading…</p>;
  if (needsSetup) return <Navigate to="/setup" replace />;
  return <LoginPage />;
}

type GuardState =
  | { kind: 'loading' }
  | { kind: 'setup' }
  | { kind: 'login' }
  | { kind: 'authed'; user: MeResponse };

function AuthGuard() {
  const [state, setState] = useState<GuardState>({ kind: 'loading' });

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const setup = await api<SetupStateResponse>('/api/v1/auth/setup-state');
        if (cancelled) return;
        if (setup.needsSetup) {
          setState({ kind: 'setup' });
          return;
        }
        const user = await api<MeResponse>('/api/v1/auth/me');
        if (!cancelled) setState({ kind: 'authed', user });
      } catch {
        if (cancelled) return;
        // 401 (no session) and any probe failure fail closed to /login;
        // /login itself never loops back here.
        setState({ kind: 'login' });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (state.kind === 'loading') return <p className="auth-loading">Loading…</p>;
  if (state.kind === 'setup') return <Navigate to="/setup" replace />;
  if (state.kind === 'login') return <Navigate to="/login" replace />;
  return (
    <Layout email={state.user.email}>
      <Outlet />
    </Layout>
  );
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT'
  );
}

function Layout({ email, children }: { email: string; children: ReactNode }) {
  const navigate = useNavigate();
  const loggingOut = useRef(false);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return;
      if (isEditableTarget(event.target)) return;
      event.preventDefault();
      openQuickCreate();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  async function logout() {
    if (loggingOut.current) return;
    loggingOut.current = true;
    try {
      await api('/api/v1/auth/logout', { method: 'POST' });
    } catch {
      // Swallow every failure (including network errors): the user still
      // leaves the authenticated shell and lands on /login.
    } finally {
      loggingOut.current = false;
      navigate('/login', { replace: true });
    }
  }

  return (
    <div className="shell">
      <header className="topbar">
        <NavLink className="wordmark" to="/issues">
          Taskboard
        </NavLink>
        <nav className="topnav" aria-label="Primary">
          <NavigationLinks />
        </nav>
        <div className="topbar-actions">
          <button
            type="button"
            className="quick-create"
            aria-label="Quick create (Cmd+K)"
            onClick={openQuickCreate}
          >
            <span aria-hidden="true">+</span>
            <span className="quick-create-label">New issue</span>
            <kbd>⌘ K</kbd>
          </button>
          <span className="user-email">{email}</span>
          <button type="button" className="logout" onClick={logout}>
            Log out
          </button>
        </div>
      </header>

      {children}

      <QuickCreate />

      <nav className="bottombar" aria-label="Quick navigation">
        <NavigationLinks mobile />
        <button
          type="button"
          className="quick-create"
          aria-label="Quick create (Cmd+K)"
          onClick={openQuickCreate}
        >
          <span aria-hidden="true">+</span>
        </button>
      </nav>
    </div>
  );
}

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginRoute />} />
      <Route path="/setup" element={<SetupPage />} />
      <Route element={<AuthGuard />}>
        <Route index element={<Navigate to="/issues" replace />} />
        <Route path="/issues" element={<IssuesPage />} />
        <Route path="/issues/:key" element={<IssueDetailPage />} />
        <Route path="/board" element={<BoardPage />} />
        <Route path="/insights" element={<InsightsPage />} />
        <Route path="/projects" element={<ProjectsPage />} />
        <Route path="/repositories" element={<RepositoriesPage />} />
        <Route path="/settings" element={<SettingsPage />} />
      </Route>
      <Route path="*" element={<Navigate to="/issues" replace />} />
    </Routes>
  );
}
