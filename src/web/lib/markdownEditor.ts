export type MarkdownSelection = { start: number; end: number };

export type MarkdownEdit = { value: string; selection: MarkdownSelection };

export type MarkdownAction =
  | 'bold'
  | 'italic'
  | 'strike'
  | 'heading'
  | 'link'
  | 'code'
  | 'ul'
  | 'ol'
  | 'task'
  | 'quote'
  | 'codeblock';

function clampSelection(value: string, selection: MarkdownSelection): MarkdownSelection {
  const start = Math.max(0, Math.min(selection.start, selection.end, value.length));
  const end = Math.max(0, Math.min(Math.max(selection.start, selection.end), value.length));
  return { start, end };
}

export function wrapSelection(
  value: string,
  selection: MarkdownSelection,
  before: string,
  after: string,
  placeholder: string,
): MarkdownEdit {
  const { start, end } = clampSelection(value, selection);
  const selected = value.slice(start, end);

  const selectedWraps =
    selected.startsWith(before) &&
    selected.endsWith(after) &&
    selected.length >= before.length + after.length &&
    !(before === '*' && selected.startsWith('**') && selected.endsWith('**'));

  if (selectedWraps) {
    const inner = selected.slice(before.length, selected.length - after.length);
    return {
      value: value.slice(0, start) + inner + value.slice(end),
      selection: { start, end: start + inner.length },
    };
  }

  const outerStart = start - before.length;
  const outerEnd = end + after.length;
  const outerWraps =
    outerStart >= 0 &&
    value.slice(outerStart, start) === before &&
    value.slice(end, outerEnd) === after &&
    !(
      before === '*' &&
      ((outerStart > 0 && value[outerStart - 1] === '*') || value[outerEnd] === '*')
    );
  if (outerWraps) {
    return {
      value: value.slice(0, outerStart) + selected + value.slice(outerEnd),
      selection: { start: outerStart, end: outerStart + selected.length },
    };
  }

  const inner = selected === '' ? placeholder : selected;
  const next = value.slice(0, start) + before + inner + after + value.slice(end);
  const innerStart = start + before.length;
  return {
    value: next,
    selection: { start: innerStart, end: innerStart + inner.length },
  };
}

function lineRange(value: string, selection: MarkdownSelection): MarkdownSelection {
  const { start, end } = clampSelection(value, selection);
  // lastIndexOf treats a negative fromIndex as 0, so a caret at 0 on a value
  // that starts with a newline would otherwise skip the first empty line.
  const previousBreak = start === 0 ? -1 : value.lastIndexOf('\n', start - 1);
  const lineStart = previousBreak + 1;
  const newlineAfter = value.indexOf('\n', end);
  const lineEnd = newlineAfter === -1 ? value.length : newlineAfter;
  return { start: lineStart, end: lineEnd };
}

export function prefixLines(
  value: string,
  selection: MarkdownSelection,
  prefixForIndex: (index: number) => string,
): MarkdownEdit {
  const range = lineRange(value, selection);
  const block = value.slice(range.start, range.end);
  const lines = block.split('\n');
  const prefixes = lines.map((_, index) => prefixForIndex(index));
  const alreadyPrefixed = lines.every((line, index) => line.startsWith(prefixes[index] ?? ''));
  const nextLines = alreadyPrefixed
    ? lines.map((line, index) => line.slice((prefixes[index] ?? '').length))
    : lines.map((line, index) => `${prefixes[index] ?? ''}${line}`);
  const nextBlock = nextLines.join('\n');
  return {
    value: value.slice(0, range.start) + nextBlock + value.slice(range.end),
    selection: { start: range.start, end: range.start + nextBlock.length },
  };
}

export function insertLink(value: string, selection: MarkdownSelection): MarkdownEdit {
  const { start, end } = clampSelection(value, selection);
  const selected = value.slice(start, end);
  const label = selected === '' ? 'link text' : selected;
  const url = 'https://';
  const inserted = `[${label}](${url})`;
  const next = value.slice(0, start) + inserted + value.slice(end);
  const urlStart = start + label.length + 3;
  return {
    value: next,
    selection: { start: urlStart, end: urlStart + url.length },
  };
}

export function wrapCodeBlock(value: string, selection: MarkdownSelection): MarkdownEdit {
  const { start, end } = clampSelection(value, selection);
  const selected = value.slice(start, end);
  const inner = selected === '' ? 'code' : selected;
  const needsLead = start > 0 && value[start - 1] !== '\n';
  const needsTrail = end < value.length && value[end] !== '\n';
  const block = `${needsLead ? '\n' : ''}\`\`\`\n${inner}\n\`\`\`${needsTrail ? '\n' : ''}`;
  const next = value.slice(0, start) + block + value.slice(end);
  const innerStart = start + (needsLead ? 1 : 0) + 4;
  return {
    value: next,
    selection: { start: innerStart, end: innerStart + inner.length },
  };
}

export function applyMarkdownAction(
  value: string,
  selection: MarkdownSelection,
  action: MarkdownAction,
): MarkdownEdit {
  switch (action) {
    case 'bold':
      return wrapSelection(value, selection, '**', '**', 'bold text');
    case 'italic':
      return wrapSelection(value, selection, '*', '*', 'italic text');
    case 'strike':
      return wrapSelection(value, selection, '~~', '~~', 'strikethrough');
    case 'heading':
      return prefixLines(value, selection, () => '## ');
    case 'link':
      return insertLink(value, selection);
    case 'code':
      return wrapSelection(value, selection, '`', '`', 'code');
    case 'ul':
      return prefixLines(value, selection, () => '- ');
    case 'ol':
      return prefixLines(value, selection, (index) => `${String(index + 1)}. `);
    case 'task':
      return prefixLines(value, selection, () => '- [ ] ');
    case 'quote':
      return prefixLines(value, selection, () => '> ');
    case 'codeblock':
      return wrapCodeBlock(value, selection);
  }
}

const PLAIN_URL = /^(?:https?:\/\/|mailto:)[^\s]+$/i;

export function isPasteableUrl(text: string): boolean {
  return PLAIN_URL.test(text.trim());
}

export function pasteUrlOverSelection(
  value: string,
  selection: MarkdownSelection,
  pasted: string,
): MarkdownEdit | null {
  const { start, end } = clampSelection(value, selection);
  if (start === end) return null;
  const url = pasted.trim();
  if (!isPasteableUrl(url)) return null;
  const label = value.slice(start, end);
  const inserted = `[${label}](${url})`;
  return {
    value: value.slice(0, start) + inserted + value.slice(end),
    selection: { start: start + inserted.length, end: start + inserted.length },
  };
}

type BlockLine =
  | { kind: 'quote'; indent: string; marker: string; content: string }
  | { kind: 'ul'; indent: string; marker: string; content: string }
  | { kind: 'ol'; indent: string; marker: string; number: number; delimiter: string; content: string }
  | {
      kind: 'task';
      indent: string;
      marker: string;
      checked: boolean;
      content: string;
    };

function parseBlockLine(line: string): BlockLine | null {
  const quote = /^(\s*)(>\s?)(.*)$/.exec(line);
  if (quote !== null) {
    return {
      kind: 'quote',
      indent: quote[1] ?? '',
      marker: quote[2] ?? '> ',
      content: quote[3] ?? '',
    };
  }
  const task = /^(\s*)([-*+])(\s+)\[([ xX])\](\s+)(.*)$/.exec(line);
  if (task !== null) {
    return {
      kind: 'task',
      indent: task[1] ?? '',
      marker: `${task[2] ?? '-'} `,
      checked: (task[4] ?? ' ') !== ' ',
      content: task[6] ?? '',
    };
  }
  const unordered = /^(\s*)([-*+])(\s+)(.*)$/.exec(line);
  if (unordered !== null) {
    return {
      kind: 'ul',
      indent: unordered[1] ?? '',
      marker: `${unordered[2] ?? '-'} `,
      content: unordered[4] ?? '',
    };
  }
  const ordered = /^(\s*)(\d+)([.)])(\s+)(.*)$/.exec(line);
  if (ordered !== null) {
    return {
      kind: 'ol',
      indent: ordered[1] ?? '',
      marker: `${ordered[2] ?? '1'}${ordered[3] ?? '.'} `,
      number: Number(ordered[2] ?? '1'),
      delimiter: ordered[3] ?? '.',
      content: ordered[5] ?? '',
    };
  }
  return null;
}

function lineBounds(value: string, index: number): { start: number; end: number } {
  const previousBreak = index === 0 ? -1 : value.lastIndexOf('\n', index - 1);
  const start = previousBreak + 1;
  const newlineAfter = value.indexOf('\n', index);
  const end = newlineAfter === -1 ? value.length : newlineAfter;
  return { start, end };
}

function caretInsideFence(value: string, index: number): boolean {
  const before = value.slice(0, index);
  let inFence = false;
  for (const line of before.split('\n')) {
    if (/^ {0,3}(```|~~~)/.test(line)) inFence = !inFence;
  }
  return inFence;
}

function nextMarker(block: BlockLine): string {
  if (block.kind === 'quote') return `${block.indent}${block.marker.startsWith('>') ? '> ' : block.marker}`;
  if (block.kind === 'task') return `${block.indent}${block.marker}[ ] `;
  if (block.kind === 'ol') return `${block.indent}${String(block.number + 1)}${block.delimiter} `;
  return `${block.indent}${block.marker}`;
}

export function continueMarkdownBlock(
  value: string,
  selection: MarkdownSelection,
): MarkdownEdit | null {
  const { start, end } = clampSelection(value, selection);
  if (start !== end) return null;
  if (caretInsideFence(value, start)) return null;
  const bounds = lineBounds(value, start);
  const line = value.slice(bounds.start, bounds.end);
  const block = parseBlockLine(line);
  if (block === null) return null;

  if (block.content.trim() === '') {
    return {
      value: value.slice(0, bounds.start) + value.slice(bounds.end),
      selection: { start: bounds.start, end: bounds.start },
    };
  }

  const before = value.slice(bounds.start, start);
  const after = value.slice(start, bounds.end);
  const continued = `${before}\n${nextMarker(block)}${after}`;
  const caret = bounds.start + before.length + 1 + nextMarker(block).length;
  return {
    value: value.slice(0, bounds.start) + continued + value.slice(bounds.end),
    selection: { start: caret, end: caret },
  };
}

function selectedLineRange(value: string, selection: MarkdownSelection): MarkdownSelection {
  const { start, end } = clampSelection(value, selection);
  const first = lineBounds(value, start);
  const last = lineBounds(value, end === start ? end : Math.max(start, end - (value[end - 1] === '\n' ? 1 : 0)));
  return { start: first.start, end: last.end };
}

export function indentMarkdownList(
  value: string,
  selection: MarkdownSelection,
  outdent: boolean,
): MarkdownEdit | null {
  const caret = clampSelection(value, selection).start;
  if (caretInsideFence(value, caret)) return null;
  const range = selectedLineRange(value, selection);
  const block = value.slice(range.start, range.end);
  const lines = block.split('\n');
  if (!lines.every((line) => {
    const parsed = parseBlockLine(line);
    return parsed !== null && parsed.kind !== 'quote';
  })) {
    return null;
  }
  if (outdent && lines.every((line) => !/^(?: {1,2}|\t)/.test(line))) {
    return null;
  }

  const nextLines = lines.map((line) => {
    if (outdent) {
      if (line.startsWith('\t')) return line.slice(1);
      if (line.startsWith('  ')) return line.slice(2);
      if (line.startsWith(' ')) return line.slice(1);
      return line;
    }
    return `  ${line}`;
  });
  const nextBlock = nextLines.join('\n');
  const delta = nextBlock.length - block.length;
  const { start, end } = clampSelection(value, selection);
  const shift = outdent ? -Math.min(2, start - range.start) : 2;
  return {
    value: value.slice(0, range.start) + nextBlock + value.slice(range.end),
    selection: {
      start: Math.max(range.start, start + (start === range.start && outdent ? 0 : shift)),
      end: Math.max(range.start, end + delta),
    },
  };
}

export function diffReplacement(
  before: string,
  after: string,
): { start: number; end: number; replacement: string } {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) {
    start += 1;
  }
  let endBefore = before.length;
  let endAfter = after.length;
  while (
    endBefore > start &&
    endAfter > start &&
    before[endBefore - 1] === after[endAfter - 1]
  ) {
    endBefore -= 1;
    endAfter -= 1;
  }
  return { start, end: endBefore, replacement: after.slice(start, endAfter) };
}
