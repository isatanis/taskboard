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

  const prefixLength = line.length - block.content.length;
  if (start - bounds.start < prefixLength) return null;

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

function previousListParent(
  value: string,
  lineStart: number,
  currentIndent: number,
  outdent: boolean,
): BlockLine | null {
  let pos = lineStart;
  while (pos > 0) {
    const previous = lineBounds(value, pos - 1);
    const parsed = parseBlockLine(value.slice(previous.start, previous.end));
    if (parsed === null || parsed.kind === 'quote') return null;
    if (outdent ? parsed.indent.length < currentIndent : parsed.indent.length <= currentIndent) {
      return parsed;
    }
    pos = previous.start;
  }
  return null;
}

function listIndentWidth(
  value: string,
  lineStart: number,
  block: BlockLine,
  outdent: boolean,
): number | null {
  const parent = previousListParent(value, lineStart, block.indent.length, outdent);
  if (outdent) {
    if (parent !== null) return parent.marker.length;
    // A top-level item has no parent marker. Four or more leading spaces would
    // turn `10. item` into an indented code block, so keep the indent at most 3.
    return Math.min(block.marker.length, 3);
  }
  if (parent !== null) {
    const nestedIndent = parent.indent.length + parent.marker.length;
    if (block.indent.length >= nestedIndent) return null;
    return nestedIndent - block.indent.length;
  }
  // With no parent, a second indent would pass 3 spaces and become a code block.
  if (block.indent.length > 0) return null;
  return Math.min(block.marker.length, 3);
}

function removeIndent(line: string, amount: number): string {
  if (line.startsWith('\t')) return line.slice(1);
  let removed = 0;
  while (removed < amount && line[removed] === ' ') removed += 1;
  return line.slice(removed);
}

function replaceOrderedNumber(line: string, number: number): string {
  return line.replace(/^(\s*)\d+/, `$1${String(number)}`);
}

function previousOrderedSiblingNumber(prefix: string, indent: number): number | null {
  const lines = prefix.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? '';
    if (line === '' && index === lines.length - 1) continue;
    const parsed = parseBlockLine(line);
    if (parsed === null || parsed.kind === 'quote') return null;
    if (parsed.indent.length > indent) continue;
    if (parsed.indent.length < indent || parsed.kind !== 'ol') return null;
    return parsed.number;
  }
  return null;
}

function mapIndentedOffset(
  offset: number,
  range: MarkdownSelection,
  lines: readonly string[],
  deltas: readonly number[],
  outdent: boolean,
): number {
  if (offset <= range.start) return offset;
  let original = range.start;
  let mapped = range.start;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const delta = deltas[index] ?? 0;
    const lineEnd = original + line.length;
    if (offset <= lineEnd) {
      const inLine = offset - original;
      if (outdent) return mapped + Math.max(0, inLine + delta);
      return mapped + inLine + delta;
    }
    original = lineEnd + 1;
    mapped += line.length + delta + 1;
  }
  return mapped;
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
  const parsedLines = lines.map((line) => parseBlockLine(line));
  if (!parsedLines.every((parsed) => parsed !== null && parsed.kind !== 'quote')) {
    return null;
  }
  if (outdent && lines.every((line) => !/^[ \t]/.test(line))) {
    return null;
  }

  const deltas: number[] = [];
  let lineStart = range.start;
  const nextLines: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const parsed = parsedLines[index];
    if (parsed === null || parsed === undefined) {
      nextLines.push(line);
      deltas.push(0);
      lineStart += line.length + 1;
      continue;
    }
    const amount = listIndentWidth(value, lineStart, parsed, outdent);
    if (amount === null) {
      nextLines.push(line);
      deltas.push(0);
      lineStart += line.length + 1;
      continue;
    }
    let next = outdent ? removeIndent(line, amount) : `${' '.repeat(amount)}${line}`;
    const rewritten = parseBlockLine(next);
    // CommonMark will not nest `   2. item` under `1. parent`; the nested
    // marker has to start at 1 or the line is read as paragraph text.
    if (rewritten !== null && rewritten.kind === 'ol') {
      const parent = previousListParent(value, lineStart, parsed.indent.length, false);
      if (!outdent && parent !== null && rewritten.number !== 1) {
        next = replaceOrderedNumber(next, 1);
      } else if (outdent) {
        const prefix = value.slice(0, range.start) + nextLines.join('\n') + (nextLines.length > 0 ? '\n' : '');
        const previous = previousOrderedSiblingNumber(prefix, rewritten.indent.length);
        if (previous !== null) next = replaceOrderedNumber(next, previous + 1);
      }
    }
    nextLines.push(next);
    deltas.push(next.length - line.length);
    lineStart += line.length + 1;
  }
  const nextBlock = nextLines.join('\n');
  if (nextBlock === block) return null;
  const { start, end } = clampSelection(value, selection);
  return {
    value: value.slice(0, range.start) + nextBlock + value.slice(range.end),
    selection: {
      start: mapIndentedOffset(start, range, lines, deltas, outdent),
      end: mapIndentedOffset(end, range, lines, deltas, outdent),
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
