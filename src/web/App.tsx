import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Navigate,
  NavLink,
  Outlet,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from 'react-router-dom';
import { api } from './api/client.js';
import CommandPalette from './components/CommandPalette.js';
import { COMMAND_PALETTE_EVENT } from './components/commandPaletteModel.js';
import QuickCreate from './components/QuickCreate.js';
import BoardPage from './pages/BoardPage.js';
import InsightsPage from './pages/InsightsPage.js';
import InboxPage from './pages/InboxPage.js';
import IssueDetailPage from './pages/IssueDetailPage.js';
import IssuesPage from './pages/IssuesPage.js';
import LoginPage from './pages/LoginPage.js';
import ProjectsPage from './pages/ProjectsPage.js';
import RepositoriesPage from './pages/RepositoriesPage.js';
import SettingsPage from './pages/SettingsPage.js';
import SetupPage from './pages/SetupPage.js';
import { INBOX_CHANGED_EVENT } from './lib/inboxEvents.js';
import type {
  InboxUnreadCountResponse,
  MeResponse,
  SetupStateResponse,
} from '../shared/contracts.js';

/**
 * Dispatched on `window` by the shell (the `+` buttons). The
 * quick-create dialog (Task 5.5) listens for this event name.
 * ⌘K/Ctrl+K belongs to the command palette instead (see
 * CommandPalette), so the `+` buttons keep opening quick-create
 * directly.
 */
export const QUICK_CREATE_EVENT = 'taskboard:quick-create';

function openQuickCreate(): void {
  window.dispatchEvent(new CustomEvent(QUICK_CREATE_EVENT));
}

function openCommandPalette(): void {
  window.dispatchEvent(new CustomEvent(COMMAND_PALETTE_EVENT));
}

interface NavItem {
  to: string;
  label: string;
  icon: string;
  mobileLabel?: string;
  showBadge?: boolean;
}

const NAV_ITEMS: NavItem[] = [
  {
    to: '/inbox',
    label: 'Inbox',
    icon: 'M22 12h-6l-2 3h-4l-2-3H2M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z',
    showBadge: true,
  },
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

function NavigationLinks({
  mobile = false,
  unreadCount = 0,
}: {
  mobile?: boolean;
  unreadCount?: number;
}) {
  return NAV_ITEMS.map((item) => {
    const badgeCount = item.showBadge ? unreadCount : 0;
    return (
      <NavLink
        key={item.to}
        to={item.to}
        aria-label={
          badgeCount > 0 ? `${item.label} (${badgeCount} unread)` : item.label
        }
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
        <span>
          {mobile ? item.mobileLabel ?? item.label : item.label}
          {badgeCount > 0 && (
            <span className="nav-badge" aria-hidden="true">
              {badgeCount}
            </span>
          )}
        </span>
      </NavLink>
    );
  });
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

function Layout({ email, children }: { email: string; children: ReactNode }) {
  const navigate = useNavigate();
  const location = useLocation();
  const loggingOut = useRef(false);
  const [unreadCount, setUnreadCount] = useState(0);

  const refreshUnreadCount = useCallback(async () => {
    try {
      const result = await api<InboxUnreadCountResponse>('/api/v1/inbox/unread-count');
      setUnreadCount(result.unreadCount);
    } catch {
      // A failed badge probe must never break the shell; the count is
      // refetched on the next navigation/mutation anyway.
      setUnreadCount(0);
    }
  }, []);

  // Refetch on navigation (v1 has no live updates) and whenever a page
  // reports an inbox mutation via INBOX_CHANGED_EVENT.
  useEffect(() => {
    void refreshUnreadCount();
  }, [location.pathname, refreshUnreadCount]);

  useEffect(() => {
    const onInboxChanged = () => {
      void refreshUnreadCount();
    };
    window.addEventListener(INBOX_CHANGED_EVENT, onInboxChanged);
    return () => window.removeEventListener(INBOX_CHANGED_EVENT, onInboxChanged);
  }, [refreshUnreadCount]);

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
          <NavigationLinks unreadCount={unreadCount} />
        </nav>
        <div className="topbar-actions">
          <button
            type="button"
            className="command-palette-trigger"
            aria-label="Open command palette (Cmd+K)"
            onClick={openCommandPalette}
          >
            <svg
              aria-hidden="true"
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
            >
              <circle cx="11" cy="11" r="6" />
              <path d="M20 20l-3.8-3.8" />
            </svg>
            <span className="command-palette-trigger-label">Search</span>
            <kbd>⌘K</kbd>
          </button>
          <button
            type="button"
            className="quick-create"
            aria-label="Quick create issue"
            onClick={openQuickCreate}
          >
            <span aria-hidden="true">+</span>
            <span className="quick-create-label">New issue</span>
          </button>
          <span className="user-email">{email}</span>
          <button type="button" className="logout" onClick={logout}>
            Log out
          </button>
        </div>
      </header>

      {children}

      <CommandPalette />
      <QuickCreate />

      <nav className="bottombar" aria-label="Quick navigation">
        <NavigationLinks mobile unreadCount={unreadCount} />
        <button
          type="button"
          className="quick-create"
          aria-label="Quick create issue"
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
        <Route path="/inbox" element={<InboxPage />} />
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
