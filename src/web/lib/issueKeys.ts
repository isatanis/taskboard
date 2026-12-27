export interface MdNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdNode[];
}

const ISSUE_KEY = /(^|[^A-Za-z0-9])([A-Z]{2,5}-[0-9]+(?:-[RQ][0-9]+)?)(?![A-Za-z0-9])/g;

export function issueKeyPrefix(key: string): string {
  const dash = key.indexOf('-');
  return dash === -1 ? key : key.slice(0, dash);
}

export function splitIssueKeyText(
  text: string,
  prefixes: ReadonlySet<string>,
): MdNode[] | null {
  const nodes: MdNode[] = [];
  let last = 0;
  let found = false;
  ISSUE_KEY.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ISSUE_KEY.exec(text)) !== null) {
    const lead = match[1] ?? '';
    const key = match[2] ?? '';
    if (!prefixes.has(issueKeyPrefix(key))) continue;
    found = true;
    const keyStart = match.index + lead.length;
    if (keyStart > last) nodes.push({ type: 'text', value: text.slice(last, keyStart) });
    nodes.push({
      type: 'link',
      url: `/issues/${key}`,
      children: [{ type: 'text', value: key }],
    });
    last = keyStart + key.length;
  }
  if (!found) return null;
  if (last < text.length) nodes.push({ type: 'text', value: text.slice(last) });
  return nodes;
}

function rewriteChildren(
  parent: MdNode,
  prefixes: ReadonlySet<string>,
  insideLink: boolean,
): void {
  if (parent.children === undefined) return;
  const next: MdNode[] = [];
  for (const child of parent.children) {
    if (child.type === 'text' && !insideLink && child.value !== undefined) {
      const split = splitIssueKeyText(child.value, prefixes);
      if (split !== null) {
        next.push(...split);
        continue;
      }
    }
    if (child.type !== 'code' && child.type !== 'inlineCode') {
      rewriteChildren(
        child,
        prefixes,
        insideLink || child.type === 'link' || child.type === 'linkReference',
      );
    }
    next.push(child);
  }
  parent.children = next;
}

export function remarkIssueKeys(prefixes: readonly string[]) {
  const known = new Set(prefixes);
  return function plugin() {
    return (tree: MdNode) => {
      if (known.size === 0) return;
      rewriteChildren(tree, known, false);
    };
  };
}
