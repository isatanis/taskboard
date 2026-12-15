// Pure model for the command palette (TB-1): shortcut classification,
// command filtering, issue-result ordering, and the agent handoff prompt.
// Kept free of React and DOM globals so the keyboard guards and search
// ordering can be unit-tested without a browser; the component passes
// plain snapshots of the real event/target in.

/** Window event the shell dispatches to open the palette (topbar button). */
export const COMMAND_PALETTE_EVENT = 'taskboard:command-palette';

/** How many issue results the palette shows at once. */
export const ISSUE_RESULT_LIMIT = 8;

export interface ShortcutEventLike {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
}

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

/**
 * Structural editable check: true for form fields and contentEditable
 * hosts. Accepts plain snapshots (`{ tagName }`, `{ isContentEditable }`)
 * as well as real elements, so tests need no DOM.
 */
export function isEditableTarget(target: unknown): boolean {
  if (target === null || typeof target !== 'object') return false;
  const candidate = target as { tagName?: unknown; isContentEditable?: unknown };
  if (candidate.isContentEditable === true) return true;
  return (
    typeof candidate.tagName === 'string' &&
    EDITABLE_TAGS.has(candidate.tagName.toUpperCase())
  );
}

export type GlobalShortcutAction =
  | 'toggle-palette'
  | 'open-palette-create'
  | 'open-help'
  | 'none';

/**
 * Classify a keydown for the palette's global shortcuts. Rules:
 * - ⌘K/Ctrl+K toggles the palette from anywhere, including form fields
 *   (it is a chord, not a single-key shortcut) — except that it never
 *   stacks the palette over another modal dialog.
 * - Single keys (`C`, `?`) only fire outside form fields, with no
 *   modifiers, never on key-repeat, and never while the palette/help or
 *   another modal is open.
 * - Any other meta/ctrl chord (e.g. Ctrl+C copy) is left alone.
 */
export function classifyGlobalShortcut(input: {
  event: ShortcutEventLike;
  editable: boolean;
  paletteOpen: boolean;
  helpOpen: boolean;
  modalOpen: boolean;
}): GlobalShortcutAction {
  const { event, editable, paletteOpen, helpOpen, modalOpen } = input;
  if (event.repeat === true) return 'none';

  const chord = (event.metaKey === true || event.ctrlKey === true) && event.altKey !== true;
  if (chord) {
    if (event.key.toLowerCase() !== 'k') return 'none';
    if (modalOpen && !paletteOpen && !helpOpen) return 'none';
    return 'toggle-palette';
  }
  if (event.metaKey === true || event.ctrlKey === true || event.altKey === true) {
    return 'none';
  }
  if (paletteOpen || helpOpen || modalOpen || editable) return 'none';

  if (event.key === '?' || (event.key === '/' && event.shiftKey === true)) {
    return 'open-help';
  }
  if (event.key.length === 1 && event.key.toLowerCase() === 'c') {
    return 'open-palette-create';
  }
  return 'none';
}

/** Wrap-around index movement for ↑/↓ navigation in the palette list. */
export function moveActiveIndex(current: number, delta: number, length: number): number {
  if (length <= 0) return 0;
  return (((current + delta) % length) + length) % length;
}

export interface PaletteCommand {
  id: string;
  label: string;
  hint?: string;
  keywords: string;
  path?: string;
}

const NAV_COMMANDS: PaletteCommand[] = [
  { id: 'go-work', label: 'Go to Work', keywords: 'work operator home attention running ready navigate', path: '/work' },
  {
    id: 'go-inbox',
    label: 'Go to Inbox',
    keywords: 'inbox unread actions attention navigate',
    path: '/inbox',
  },
  { id: 'go-board', label: 'Go to Board', keywords: 'board kanban navigate', path: '/board' },
  { id: 'go-issues', label: 'Go to Issues', keywords: 'issues list navigate', path: '/issues' },
  {
    id: 'go-insights',
    label: 'Go to Insights',
    keywords: 'insights stats metrics navigate',
    path: '/insights',
  },
  {
    id: 'go-projects',
    label: 'Go to Projects',
    keywords: 'projects navigate',
    path: '/projects',
  },
  {
    id: 'go-repositories',
    label: 'Go to Repositories',
    keywords: 'repositories repos navigate',
    path: '/repositories',
  },
  {
    id: 'go-settings',
    label: 'Go to Settings',
    keywords: 'settings navigate preferences',
    path: '/settings',
  },
];

const ACTION_COMMANDS: PaletteCommand[] = [
  {
    id: 'create-issue',
    label: 'Create issue',
    hint: 'C',
    keywords: 'create new issue add ticket',
  },
  {
    id: 'create-issue-agent',
    label: 'Create issue assigned to agent',
    keywords: 'create new issue agent assign handoff',
  },
  {
    id: 'shortcuts-help',
    label: 'Keyboard shortcuts',
    hint: '?',
    keywords: 'keyboard shortcuts help hotkeys',
  },
];

/** Every static palette command (navigation + actions), in display order. */
export const PALETTE_COMMANDS: readonly PaletteCommand[] = [...NAV_COMMANDS, ...ACTION_COMMANDS];

/**
 * Filter commands by an every-token substring match over label+keywords,
 * so "go board" and "board" both find "Go to Board". Empty query returns
 * all commands.
 */
export function filterCommands<T extends { label: string; keywords: string }>(
  commands: readonly T[],
  query: string,
): T[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter((token) => token !== '');
  if (tokens.length === 0) return [...commands];
  return commands.filter((command) => {
    const haystack = `${command.label} ${command.keywords}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

/**
 * Order issue search results for the palette: exact key first, then key
 * prefixes, then other key substrings, then the rest (title/description
 * hits). Stable within each rank, preserving the server's id order.
 */
export function sortIssueResults<T extends { key: string }>(
  issues: readonly T[],
  query: string,
): T[] {
  const needle = query.trim().toUpperCase();
  if (needle === '') return [...issues];
  const rankOf = (issue: T): number => {
    const key = issue.key.toUpperCase();
    if (key === needle) return 0;
    if (key.startsWith(needle)) return 1;
    if (key.includes(needle)) return 2;
    return 3;
  };
  return issues
    .map((issue, index) => ({ issue, index }))
    .sort((a, b) => rankOf(a.issue) - rankOf(b.issue) || a.index - b.index)
    .map((entry) => entry.issue);
}

export type PaletteIssueActionKind = 'copy-key' | 'copy-prompt' | 'preview-approval';

export interface PaletteIssueAction {
  kind: PaletteIssueActionKind;
  label: string;
  keywords: string;
}

/**
 * The distinct per-issue acts the palette offers for the best match
 * (6A): copy the key, copy the agent handoff prompt, or preview the
 * issue for approval. Preview opens the authoritative issue detail
 * (where the inspected scope and approval live) — it never executes
 * an approval or start hidden behind the palette.
 */
export function paletteActionsForIssue(issue: {
  key: string;
  title: string;
}): PaletteIssueAction[] {
  return [
    {
      kind: 'copy-key',
      label: `Copy issue key ${issue.key}`,
      keywords: 'copy key clipboard',
    },
    {
      kind: 'copy-prompt',
      label: `Copy agent prompt for ${issue.key}`,
      keywords: 'copy agent prompt handoff work_on_issue get_issue_context',
    },
    {
      kind: 'preview-approval',
      label: `Preview ${issue.key} for approval`,
      keywords: 'preview approval approve scope inspect detail',
    },
  ];
}

/** Managed-work tool a server must offer before a handoff may start work. */
export const MANAGED_START_TOOL = 'start_work';

/**
 * Capability gate for the managed handoff (3A): a copied prompt may only
 * instruct a named `start_work` when the server actually registered the
 * managed operations. Returns the machine-readable blocker an
 * unsupported server produces (`UNSUPPORTED_PROTOCOL`) instead of
 * letting the agent discover the gap mid-claim.
 */
export function managedStartBlocker(
  toolNames: readonly string[] | null | undefined,
): 'UNSUPPORTED_PROTOCOL' | null {
  if (
    toolNames === null ||
    toolNames === undefined ||
    !toolNames.includes(MANAGED_START_TOOL) ||
    !toolNames.includes('get_work_context')
  ) {
    return 'UNSUPPORTED_PROTOCOL';
  }
  return null;
}

/** True when the discovered tool registry offers the managed start flow. */
export function hasManagedWorkTools(toolNames: readonly string[] | null | undefined): boolean {
  return managedStartBlocker(toolNames) === null;
}

/**
 * Prompt snippet copied for an agent handoff from the palette. The
 * server's prompts stay the one authoritative rendering of issue
 * context, so the palette carries only the acquisition discipline:
 * check capabilities first, start managed work exactly once when the
 * server offers it, and fall back to the read-only `work_on_issue`
 * prompt (never a claim) on servers without it.
 */
export function agentPromptForIssue(issue: { key: string; title: string }): string {
  return `Work on Taskboard issue ${issue.key} ("${issue.title}") using Taskboard MCP. First call tools/list and get_capabilities: if start_work is available, start this issue exactly once with start_work { issue_key: ${issue.key}, agent_id: <your agent id>, request_id: <fresh UUID> } and stop on any conflict; then work from the returned server prompt, refreshing with get_work_context and renewing with heartbeat_run during long work. If start_work is not available, fall back to the read-only work_on_issue prompt with issue_key ${issue.key} and the legacy claim flow.`;
}

/**
 * The exact shortcuts the palette implements, shown by the help overlay.
 * Keep in sync with `classifyGlobalShortcut` and the palette's own key
 * handling — the overlay must never document a dead shortcut.
 */
export const SHORTCUTS: readonly { keys: string; description: string }[] = [
  { keys: '⌘K / Ctrl+K', description: 'Open or close the command palette' },
  { keys: 'C', description: 'Open the palette’s create-issue form' },
  { keys: '?', description: 'Show this shortcuts list' },
  { keys: '↑ / ↓', description: 'Move through palette results' },
  { keys: 'Enter', description: 'Open the selected issue or run the selected command' },
  { keys: 'Esc', description: 'Close the palette or help (clears the search first)' },
];
