/** What an Escape press does to an open entry slip. */
export function slipEscapeAction(state: {
  busy: boolean;
  dirty: boolean;
  defaultPrevented: boolean;
  /** False when another overlay above the slip holds focus. */
  ownsFocus: boolean;
}): 'ignore' | 'ask' | 'close' {
  if (state.busy || state.defaultPrevented || !state.ownsFocus) return 'ignore';
  return state.dirty ? 'ask' : 'close';
}

interface InertNode {
  inert: boolean;
  parentElement: InertNode | null;
  children: ArrayLike<unknown>;
}

/**
 * Makes everything beside `node` and its ancestors inert, and returns the
 * undo. Overlays mounted afterwards (the command palette) stay usable.
 */
export function inertOutside(node: InertNode): () => void {
  const changed: InertNode[] = [];
  for (let current = node; current.parentElement !== null; current = current.parentElement) {
    for (const sibling of Array.from(current.parentElement.children) as InertNode[]) {
      if (sibling !== current && !sibling.inert) {
        sibling.inert = true;
        changed.push(sibling);
      }
    }
  }
  return () => {
    for (const element of changed) element.inert = false;
  };
}
