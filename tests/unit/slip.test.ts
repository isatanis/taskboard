import { describe, expect, it } from 'vitest';
import { inertOutside, slipEscapeAction } from '../../src/web/lib/slip.js';

const open = { busy: false, dirty: false, defaultPrevented: false, ownsFocus: true };

describe('slipEscapeAction', () => {
  it('closes an untouched slip and asks before discarding a changed one', () => {
    expect(slipEscapeAction(open)).toBe('close');
    expect(slipEscapeAction({ ...open, dirty: true })).toBe('ask');
  });

  it('ignores Escape while busy, already handled, or aimed at another overlay', () => {
    expect(slipEscapeAction({ ...open, busy: true })).toBe('ignore');
    expect(slipEscapeAction({ ...open, defaultPrevented: true })).toBe('ignore');
    expect(slipEscapeAction({ ...open, ownsFocus: false })).toBe('ignore');
  });
});

interface Node {
  name: string;
  inert: boolean;
  parentElement: Node | null;
  children: Node[];
}

function node(name: string, ...children: Node[]): Node {
  const parent: Node = { name, inert: false, parentElement: null, children };
  for (const child of children) child.parentElement = parent;
  return parent;
}

describe('inertOutside', () => {
  it('inerts only what sits beside the path to the node, then restores it', () => {
    const slip = node('slip');
    const actions = node('actions');
    const main = node('main', actions, slip);
    const topbar = node('topbar');
    const alreadyInert = node('hidden');
    alreadyInert.inert = true;
    node('shell', topbar, main, alreadyInert);

    const restore = inertOutside(slip);
    expect([actions, topbar, main, slip].map((n) => n.inert)).toEqual([true, true, false, false]);

    restore();
    expect([actions, topbar, alreadyInert].map((n) => n.inert)).toEqual([false, false, true]);
  });
});
