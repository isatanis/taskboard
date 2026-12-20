export type MarkdownSelection = { start: number; end: number };

export type MarkdownEdit = { value: string; selection: MarkdownSelection };

export type MarkdownAction =
  | 'bold'
  | 'italic'
  | 'heading'
  | 'link'
  | 'code'
  | 'ul'
  | 'ol'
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
    case 'quote':
      return prefixLines(value, selection, () => '> ');
    case 'codeblock':
      return wrapCodeBlock(value, selection);
  }
}
