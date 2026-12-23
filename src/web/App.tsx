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
import { IssueKeyPrefixProvider } from './components/Markdown.js';
import { COMMAND_PALETTE_EVENT } from './components/commandPaletteModel.js';
import QuickCreate, { QUICK_CREATE_EVENT } from './components/QuickCreate.js';
import BoardPage from './pages/BoardPage.js';
import InsightsPage from './pages/InsightsPage.js';
import InboxPage from './pages/InboxPage.js';
import IssueDetailPage from './pages/IssueDetailPage.js';
import IssuesPage from './pages/IssuesPage.js';
import LoginPage from './pages/LoginPage.js';
import ProjectsPage, { ProjectDetailPage } from './pages/ProjectsPage.js';
import RepositoriesPage, { RepositoryDetailPage } from './pages/RepositoriesPage.js';
import SettingsPage from './pages/SettingsPage.js';
import SetupPage from './pages/SetupPage.js';
import WorkPage from './pages/WorkPage.js';
import { INBOX_CHANGED_EVENT } from './lib/inboxEvents.js';
import { startLiveUpdates, useLiveRefresh } from './lib/liveUpdates.js';
import { disableThisDevice } from './lib/push.js';
import type {
  InboxUnreadCountResponse,
  MeResponse,
  SetupStateResponse,
} from '../shared/contracts.js';

function openQuickCreate(assigneeKind?: 'unassigned' | 'agent'): void {
  window.dispatchEvent(
    new CustomEvent(QUICK_CREATE_EVENT, {
      detail: assigneeKind !== undefined ? { assigneeKind } : undefined,
    }),
  );
}

/**
 * The `+` entry point offers three distinct acts (6A), never a hidden
 * execute: capture an unassigned issue, assign a new issue to an
 * agent, or preview work awaiting approval on the operator home
 * (whose items open the authoritative issue detail — previewing is
 * not approving). A small menu, not a second modal.
 */
function QuickCreateMenu({
  onPreviewWork,
  placement,
}: {
  onPreviewWork: () => void;
  placement: 'below' | 'above';
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  function choose(action: () => void): void {
    setOpen(false);
    action();
  }

  return (
    <div className="quick-create-wrap" ref={wrapRef}>
      <button
        ref={buttonRef}
        type="button"
        className="quick-create"
        aria-label="New issue options"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span aria-hidden="true">+</span>
        <span className="quick-create-label">New issue</span>
      </button>
      {open && (
        <div
          className={`quick-create-menu quick-create-menu--${placement}`}
          role="menu"
          aria-label="New issue options"
        >
          <button
            type="button"
            role="menuitem"
            className="quick-create-menu-item"
            onClick={() => choose(() => openQuickCreate('unassigned'))}
          >
            Capture new issue
          </button>
          <button
            type="button"
            role="menuitem"
            className="quick-create-menu-item"
            onClick={() => choose(() => openQuickCreate('agent'))}
          >
            Assign new issue to agent
          </button>
          <button
            type="button"
            role="menuitem"
            className="quick-create-menu-item"
            onClick={() => choose(onPreviewWork)}
          >
            See work that needs you
          </button>
        </div>
      )}
    </div>
  );
}

function openCommandPalette(): void {
  window.dispatchEvent(new CustomEvent(COMMAND_PALETTE_EVENT));
}

interface NavItem {
  to: string;
  label: string;
  icon: string;
  mobileLabel?: string;
  /** Which separate count the badge shows: unread history vs unresolved actions. */
  badge?: 'unread' | 'attention';
}

const PRIMARY_NAV_ITEMS: NavItem[] = [
  {
    to: '/work',
    label: 'Work',
    icon: 'M3 6.5 4.8 8.3 7.5 5M11 6.5h10M3 12.5l1.8 1.8L7.5 11M11 12.5h10M3 18.5l1.8 1.8L7.5 17M11 18.5h10',
    badge: 'attention',
  },
  {
    to: '/inbox',
    label: 'Inbox',
    icon: 'M22 12h-6l-2 3h-4l-2-3H2M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z',
    badge: 'unread',
  },
  { to: '/issues', label: 'Issues', icon: 'M3 5h2m4 0h12M3 12h2m4 0h12M3 19h2m4 0h12' },
  { to: '/board', label: 'Board', icon: 'M3 4h6v16H3zM15 4h6v10h-6z' },
];

const MORE_NAV_ITEMS: NavItem[] = [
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

function NavIcon({ path }: { path: string }) {
  return (
    <svg
      aria-hidden="true"
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
    >
      <path d={path} />
    </svg>
  );
}

function MoreNav({ mobile }: { mobile: boolean }) {
  const location = useLocation();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const active = MORE_NAV_ITEMS.some(
    (item) => location.pathname === item.to || location.pathname.startsWith(`${item.to}/`),
  );

  useEffect(() => {
    setOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div
      className={`nav-more${mobile ? ' nav-more--mobile' : ''}`}
      ref={wrapRef}
      onBlur={(event) => {
        // A null target is a pointer press (Safari does not focus links);
        // closing then would swallow the click.
        const next = event.relatedTarget;
        if (next !== null && !event.currentTarget.contains(next)) setOpen(false);
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        className={active ? 'nav-link active' : 'nav-link'}
        aria-label="More pages"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <NavIcon path="M4 12h2M11 12h2M18 12h2" />
        <span>More</span>
      </button>
      {open && (
        <div
          className={`nav-more-menu nav-more-menu--${mobile ? 'above' : 'below'}`}
        >
          {MORE_NAV_ITEMS.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              className={({ isActive }) =>
                isActive ? 'nav-more-item active' : 'nav-more-item'
              }
              onClick={() => setOpen(false)}
            >
              <NavIcon path={item.icon} />
              <span>{item.label}</span>
            </NavLink>
          ))}
        </div>
      )}
    </div>
  );
}

function NavigationLinks({
  mobile = false,
  unreadCount = 0,
  attentionCount = 0,
}: {
  mobile?: boolean;
  unreadCount?: number;
  attentionCount?: number;
}) {
  return (
    <>
      {PRIMARY_NAV_ITEMS.map((item) => {
        const badgeCount =
          item.badge === 'unread'
            ? unreadCount
            : item.badge === 'attention'
              ? attentionCount
              : 0;
        const badgeSuffix =
          item.badge === 'attention' ? 'need attention' : 'unread';
        return (
          <NavLink
            key={item.to}
            to={item.to}
            aria-label={
              badgeCount > 0 ? `${item.label} (${badgeCount} ${badgeSuffix})` : item.label
            }
            className={({ isActive }) => (isActive ? 'nav-link active' : 'nav-link')}
          >
            <NavIcon path={item.icon} />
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
      })}
      <MoreNav mobile={mobile} />
    </>
  );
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
    <IssueKeyPrefixProvider>
      <Layout email={state.user.email}>
        <Outlet />
      </Layout>
    </IssueKeyPrefixProvider>
  );
}

function Layout({ email, children }: { email: string; children: ReactNode }) {
  const navigate = useNavigate();
  const location = useLocation();
  const loggingOut = useRef(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [attentionCount, setAttentionCount] = useState(0);

  const refreshUnreadCount = useCallback(async () => {
    try {
      const result = await api<InboxUnreadCountResponse>('/api/v1/inbox/unread-count');
      setUnreadCount(result.unreadCount);
      setAttentionCount(result.attentionCount ?? 0);
    } catch {
      // A failed badge probe must never break the shell or blank the
      // last counts; the next successful refresh replaces them.
    }
  }, []);

  useEffect(() => startLiveUpdates(), []);

  // Refetch on navigation and whenever a page reports an inbox mutation
  // via INBOX_CHANGED_EVENT. Live hints refresh the badges in place.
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

  useLiveRefresh(() => refreshUnreadCount());

  async function logout() {
    if (loggingOut.current) return;
    loggingOut.current = true;
    // A signed-out browser should stop receiving issue titles. Needs the
    // session, so it runs first; it must never keep the owner signed in.
    await Promise.race([
      disableThisDevice().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 3_000)),
    ]);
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
          <NavigationLinks unreadCount={unreadCount} attentionCount={attentionCount} />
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
          <QuickCreateMenu placement="below" onPreviewWork={() => navigate('/work')} />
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
        <NavigationLinks mobile unreadCount={unreadCount} attentionCount={attentionCount} />
        <QuickCreateMenu placement="above" onPreviewWork={() => navigate('/work')} />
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
        <Route path="/work" element={<WorkPage />} />
        <Route path="/inbox" element={<InboxPage />} />
        <Route path="/issues" element={<IssuesPage />} />
        <Route path="/issues/:key" element={<IssueDetailPage />} />
        <Route path="/board" element={<BoardPage />} />
        <Route path="/insights" element={<InsightsPage />} />
        <Route path="/projects" element={<ProjectsPage />} />
        <Route path="/projects/:slug" element={<ProjectDetailPage />} />
        <Route path="/repositories" element={<RepositoriesPage />} />
        <Route path="/repositories/:slug" element={<RepositoryDetailPage />} />
        <Route path="/settings" element={<SettingsPage />} />
      </Route>
      <Route path="*" element={<Navigate to="/issues" replace />} />
    </Routes>
  );
}
