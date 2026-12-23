import { describe, it, expect } from 'vitest';
import {
  COMMAND_PALETTE_EVENT,
  MANAGED_START_TOOL,
  PALETTE_COMMANDS,
  SHORTCUTS,
  agentPromptForIssue,
  classifyGlobalShortcut,
  filterCommands,
  isEditableTarget,
  managedStartBlocker,
  moveActiveIndex,
  paletteActionsForIssue,
  sortIssueResults,
  type ShortcutEventLike,
} from '../../src/web/components/commandPaletteModel.js';

function classify(
  event: ShortcutEventLike,
  state: {
    editable?: boolean;
    paletteOpen?: boolean;
    helpOpen?: boolean;
    modalOpen?: boolean;
    markdownEditor?: boolean;
  } = {},
) {
  return classifyGlobalShortcut({
    event,
    editable: state.editable ?? false,
    paletteOpen: state.paletteOpen ?? false,
    helpOpen: state.helpOpen ?? false,
    modalOpen: state.modalOpen ?? false,
    markdownEditor: state.markdownEditor ?? false,
  });
}

describe('isEditableTarget', () => {
  it('flags form fields and contentEditable hosts, nothing else', () => {
    expect(isEditableTarget({ tagName: 'INPUT' })).toBe(true);
    expect(isEditableTarget({ tagName: 'input' })).toBe(true);
    expect(isEditableTarget({ tagName: 'TEXTAREA' })).toBe(true);
    expect(isEditableTarget({ tagName: 'SELECT' })).toBe(true);
    expect(isEditableTarget({ isContentEditable: true })).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: false })).toBe(false);
    expect(isEditableTarget({ tagName: 'BUTTON' })).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget('INPUT')).toBe(false);
    expect(isEditableTarget({})).toBe(false);
  });
});

describe('classifyGlobalShortcut', () => {
  it('⌘K/Ctrl+K toggles the palette, including while typing in a field', () => {
    expect(classify({ key: 'k', metaKey: true })).toBe('toggle-palette');
    expect(classify({ key: 'K', ctrlKey: true })).toBe('toggle-palette');
    expect(classify({ key: 'k', metaKey: true }, { editable: true })).toBe('toggle-palette');
    expect(classify({ key: 'k', ctrlKey: true }, { paletteOpen: true })).toBe('toggle-palette');
    expect(classify({ key: 'k', metaKey: true }, { helpOpen: true })).toBe('toggle-palette');
  });

  it('leaves ⌘K/Ctrl+K to the Markdown editor while its text box has focus', () => {
    expect(classify({ key: 'k', metaKey: true }, { editable: true, markdownEditor: true })).toBe(
      'none',
    );
    expect(classify({ key: 'K', ctrlKey: true }, { editable: true, markdownEditor: true })).toBe(
      'none',
    );
    expect(classify({ key: 'k', metaKey: true }, { editable: true })).toBe('toggle-palette');
  });

  it('never stacks the palette over another modal, but still closes its own', () => {
    expect(classify({ key: 'k', metaKey: true }, { modalOpen: true })).toBe('none');
    expect(
      classify({ key: 'k', metaKey: true }, { modalOpen: true, paletteOpen: true }),
    ).toBe('toggle-palette');
  });

  it('leaves other chords and modified keys alone (copy, alt combos, repeat)', () => {
    expect(classify({ key: 'c', ctrlKey: true })).toBe('none');
    expect(classify({ key: 'k', metaKey: true, altKey: true })).toBe('none');
    expect(classify({ key: 'c', altKey: true })).toBe('none');
    expect(classify({ key: 'c', repeat: true })).toBe('none');
    expect(classify({ key: 'k', metaKey: true, repeat: true })).toBe('none');
    expect(classify({ key: 'Escape' })).toBe('none');
    expect(classify({ key: 'x' })).toBe('none');
    expect(classify({ key: 'k' })).toBe('none');
  });

  it('C creates only outside form fields and closed dialogs', () => {
    expect(classify({ key: 'c' })).toBe('open-palette-create');
    expect(classify({ key: 'C', shiftKey: true })).toBe('open-palette-create');
    expect(classify({ key: 'c' }, { editable: true })).toBe('none');
    expect(classify({ key: 'c' }, { paletteOpen: true })).toBe('none');
    expect(classify({ key: 'c' }, { helpOpen: true })).toBe('none');
    expect(classify({ key: 'c' }, { modalOpen: true })).toBe('none');
  });

  it('? opens help only outside form fields and closed dialogs', () => {
    expect(classify({ key: '?' })).toBe('open-help');
    expect(classify({ key: '/', shiftKey: true })).toBe('open-help');
    expect(classify({ key: '/' })).toBe('none');
    expect(classify({ key: '?' }, { editable: true })).toBe('none');
    expect(classify({ key: '?' }, { paletteOpen: true })).toBe('none');
    expect(classify({ key: '?' }, { modalOpen: true })).toBe('none');
  });
});

describe('moveActiveIndex', () => {
  it('moves and wraps in both directions', () => {
    expect(moveActiveIndex(0, 1, 3)).toBe(1);
    expect(moveActiveIndex(2, 1, 3)).toBe(0);
    expect(moveActiveIndex(0, -1, 3)).toBe(2);
    expect(moveActiveIndex(1, -1, 3)).toBe(0);
    expect(moveActiveIndex(0, 1, 0)).toBe(0);
  });
});

describe('filterCommands', () => {
  it('returns everything for an empty query and matches every token otherwise', () => {
    expect(filterCommands(PALETTE_COMMANDS, '').map((c) => c.id)).toEqual([
      'go-work',
      'go-inbox',
      'go-board',
      'go-issues',
      'go-insights',
      'go-projects',
      'go-repositories',
      'go-settings',
      'create-issue',
      'create-issue-agent',
      'shortcuts-help',
    ]);
    expect(filterCommands(PALETTE_COMMANDS, 'go board').map((c) => c.id)).toEqual(['go-board']);
    // Case-insensitive substring: "board" also matches "Keyboard".
    expect(filterCommands(PALETTE_COMMANDS, 'BOARD').map((c) => c.id)).toEqual([
      'go-board',
      'shortcuts-help',
    ]);
    expect(filterCommands(PALETTE_COMMANDS, 'agent assign').map((c) => c.id)).toEqual([
      'create-issue-agent',
    ]);
    expect(filterCommands(PALETTE_COMMANDS, 'zzz-no-match')).toEqual([]);
  });

  it('only links navigation to routes that exist (no dead destinations)', () => {
    const paths = PALETTE_COMMANDS.filter((c) => c.path).map((c) => c.path);
    expect(paths).toEqual([
      '/work',
      '/inbox',
      '/board',
      '/issues',
      '/insights',
      '/projects',
      '/repositories',
      '/settings',
    ]);
  });

  it('offers capture, assign and preview-for-approval as distinct per-issue actions', () => {
    const actions = paletteActionsForIssue({ key: 'IS-7', title: 'Ship it' });
    expect(actions.map((a) => a.kind)).toEqual(['copy-key', 'copy-prompt', 'preview-approval']);
    expect(actions[2].label).toBe('Open IS-7');
    // Capture and assign stay distinct static create commands.
    const ids = PALETTE_COMMANDS.map((c) => c.id);
    expect(ids).toContain('create-issue');
    expect(ids).toContain('create-issue-agent');
  });
});

describe('sortIssueResults', () => {
  const issues = [
    { key: 'TB-12', title: 'Twelve' },
    { key: 'TB-1', title: 'One' },
    { key: 'IS-1', title: 'Other project' },
    { key: 'TB-21', title: 'Twenty-one' },
  ];

  it('ranks exact key, then prefix, then substring, then the rest', () => {
    expect(sortIssueResults(issues, 'TB-1').map((i) => i.key)).toEqual([
      'TB-1',
      'TB-12',
      'IS-1',
      'TB-21',
    ]);
    // IS-1 and TB-21 fall through to the last rank, keeping server order.
    expect(sortIssueResults(issues, 'tb-1').map((i) => i.key)).toEqual([
      'TB-1',
      'TB-12',
      'IS-1',
      'TB-21',
    ]);
  });

  it('is stable within a rank and passes order through for an empty query', () => {
    expect(sortIssueResults(issues, '').map((i) => i.key)).toEqual([
      'TB-12',
      'TB-1',
      'IS-1',
      'TB-21',
    ]);
    const prefixed = [
      { key: 'TB-10', title: 'Ten' },
      { key: 'TB-11', title: 'Eleven' },
    ];
    expect(sortIssueResults(prefixed, 'TB-1').map((i) => i.key)).toEqual(['TB-10', 'TB-11']);
  });
});

describe('agentPromptForIssue', () => {
  it('checks capabilities and starts managed work exactly once', () => {
    expect(agentPromptForIssue({ key: 'TB-12', title: 'Fix login' })).toBe(
      'Work on Taskboard issue TB-12 ("Fix login") using Taskboard MCP. First call tools/list and get_capabilities, then start this issue exactly once with start_work { issue_key: TB-12, agent_id: <your agent id>, request_id: <fresh UUID> } and stop on any conflict; then work from the returned server prompt, refreshing with get_work_context and renewing with heartbeat_run during long work.',
    );
  });
});

describe('managed capability gate', () => {
  it('allows the managed start only when the registry offers it', () => {
    expect(MANAGED_START_TOOL).toBe('start_work');
    expect(managedStartBlocker(['start_work', 'get_work_context'])).toBeNull();
  });

  it('blocks with UNSUPPORTED_PROTOCOL when the managed tools are missing', () => {
    expect(managedStartBlocker(['get_capabilities', 'claim_issue'])).toBe('UNSUPPORTED_PROTOCOL');
    expect(managedStartBlocker(['start_work'])).toBe('UNSUPPORTED_PROTOCOL');
    expect(managedStartBlocker([])).toBe('UNSUPPORTED_PROTOCOL');
    expect(managedStartBlocker(null)).toBe('UNSUPPORTED_PROTOCOL');
    expect(managedStartBlocker(undefined)).toBe('UNSUPPORTED_PROTOCOL');
  });
});

describe('documented shortcuts', () => {
  it('lists exactly the implemented shortcut set (no dead shortcuts)', () => {
    expect(SHORTCUTS.map((s) => s.keys)).toEqual([
      '⌘K / Ctrl+K',
      'C',
      '?',
      '↑ / ↓',
      'Enter',
      'Esc',
    ]);
    for (const shortcut of SHORTCUTS) {
      expect(shortcut.description.trim()).not.toBe('');
    }
  });

  it('pins the palette open-event name shared with the shell', () => {
    expect(COMMAND_PALETTE_EVENT).toBe('taskboard:command-palette');
  });
});
