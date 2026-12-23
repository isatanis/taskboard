import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import MarkdownEditor from '../../src/web/components/MarkdownEditor.js';
import {
  applyMarkdownAction,
  continueMarkdownBlock,
  indentMarkdownList,
  insertLink,
  pasteUrlOverSelection,
  prefixLines,
  wrapCodeBlock,
  wrapSelection,
} from '../../src/web/lib/markdownEditor.js';

describe('wrapSelection', () => {
  it('wraps the selected text and keeps the inner selection', () => {
    expect(wrapSelection('say hello', { start: 4, end: 9 }, '**', '**', 'bold text')).toEqual({
      value: 'say **hello**',
      selection: { start: 6, end: 11 },
    });
  });

  it('inserts a placeholder when nothing is selected', () => {
    expect(wrapSelection('', { start: 0, end: 0 }, '*', '*', 'italic text')).toEqual({
      value: '*italic text*',
      selection: { start: 1, end: 12 },
    });
  });

  it('unwraps markers that already surround the selection', () => {
    expect(wrapSelection('say **hello**', { start: 6, end: 11 }, '**', '**', 'bold text')).toEqual({
      value: 'say hello',
      selection: { start: 4, end: 9 },
    });
  });

  it('does not treat bold markers as italic wrappers', () => {
    expect(wrapSelection('say **hello**', { start: 6, end: 11 }, '*', '*', 'italic text')).toEqual({
      value: 'say ***hello***',
      selection: { start: 7, end: 12 },
    });
  });
});

describe('prefixLines', () => {
  it('prefixes every selected line and toggles the prefix off', () => {
    const once = prefixLines('alpha\nbeta', { start: 0, end: 10 }, () => '- ');
    expect(once.value).toBe('- alpha\n- beta');
    expect(prefixLines(once.value, once.selection, () => '- ').value).toBe('alpha\nbeta');
  });

  it('numbers ordered lists from the first selected line', () => {
    expect(applyMarkdownAction('one\ntwo', { start: 0, end: 7 }, 'ol').value).toBe('1. one\n2. two');
  });

  it('prefixes the leading empty line when the caret is at the start', () => {
    expect(applyMarkdownAction('\nhello', { start: 0, end: 0 }, 'heading').value).toBe('## \nhello');
    expect(applyMarkdownAction('\n', { start: 0, end: 0 }, 'ul').value).toBe('- \n');
  });
});

describe('insertLink', () => {
  it('wraps the selection and selects the URL placeholder', () => {
    expect(insertLink('see docs', { start: 4, end: 8 })).toEqual({
      value: 'see [docs](https://)',
      selection: { start: 11, end: 19 },
    });
  });
});

describe('wrapCodeBlock', () => {
  it('fences the selection and keeps the inner text selected', () => {
    expect(wrapCodeBlock('use x', { start: 4, end: 5 })).toEqual({
      value: 'use \n```\nx\n```',
      selection: { start: 9, end: 10 },
    });
  });
});

describe('continueMarkdownBlock', () => {
  it('continues a bulleted, numbered, task or quote line', () => {
    expect(continueMarkdownBlock('- one', { start: 5, end: 5 })).toEqual({
      value: '- one\n- ',
      selection: { start: 8, end: 8 },
    });
    expect(continueMarkdownBlock('1. one', { start: 6, end: 6 })?.value).toBe('1. one\n2. ');
    expect(continueMarkdownBlock('- [ ] one', { start: 9, end: 9 })?.value).toBe('- [ ] one\n- [ ] ');
    expect(continueMarkdownBlock('> quoted', { start: 8, end: 8 })?.value).toBe('> quoted\n> ');
  });

  it('ends an empty list, task or quote item', () => {
    expect(continueMarkdownBlock('- one\n- ', { start: 8, end: 8 })).toEqual({
      value: '- one\n',
      selection: { start: 6, end: 6 },
    });
    expect(continueMarkdownBlock('> ', { start: 2, end: 2 })?.value).toBe('');
    expect(continueMarkdownBlock('- [ ] ', { start: 6, end: 6 })?.value).toBe('');
  });

  it('leaves ordinary lines alone', () => {
    expect(continueMarkdownBlock('plain', { start: 5, end: 5 })).toBeNull();
  });

  it('leaves Enter alone when the caret is still inside the marker', () => {
    expect(continueMarkdownBlock('- one', { start: 0, end: 0 })).toBeNull();
    expect(continueMarkdownBlock('- one', { start: 1, end: 1 })).toBeNull();
    expect(continueMarkdownBlock('- [ ] one', { start: 2, end: 2 })).toBeNull();
    expect(continueMarkdownBlock('1. one', { start: 0, end: 0 })).toBeNull();
    expect(continueMarkdownBlock('> quoted', { start: 1, end: 1 })).toBeNull();
  });

  it('does not continue or indent list-like lines inside a fence', () => {
    const fenced = '```\n- item\n```';
    const caret = fenced.indexOf('- item') + '- item'.length;
    expect(continueMarkdownBlock(fenced, { start: caret, end: caret })).toBeNull();
    expect(indentMarkdownList(fenced, { start: caret, end: caret }, false)).toBeNull();
  });
});

describe('indentMarkdownList', () => {
  it('indents and outdents a list item', () => {
    expect(indentMarkdownList('- one', { start: 5, end: 5 }, false)).toEqual({
      value: '  - one',
      selection: { start: 7, end: 7 },
    });
    expect(indentMarkdownList('  - one', { start: 7, end: 7 }, true)?.value).toBe('- one');
  });

  it('does not trap Tab when the line is not a list item, or Shift+Tab at the margin', () => {
    expect(indentMarkdownList('plain', { start: 5, end: 5 }, false)).toBeNull();
    expect(indentMarkdownList('- one', { start: 5, end: 5 }, true)).toBeNull();
  });

  it('indents a numbered item by the parent marker width', () => {
    const indented = indentMarkdownList('1. a\n2. b', { start: 8, end: 8 }, false);
    expect(indented).toEqual({
      value: '1. a\n   1. b',
      selection: { start: 11, end: 11 },
    });
    expect(indentMarkdownList(indented!.value, indented!.selection, true)).toEqual({
      value: '1. a\n2. b',
      selection: { start: 8, end: 8 },
    });
    expect(indentMarkdownList('10. a\n11. b', { start: 11, end: 11 }, false)?.value).toBe(
      '10. a\n    1. b',
    );
    expect(indentMarkdownList('10. a\n    1. b', { start: 14, end: 14 }, true)?.value).toBe(
      '10. a\n11. b',
    );
  });

  it('does not turn a top-level 10. item into an indented code block', () => {
    const indented = indentMarkdownList('10. only', { start: 8, end: 8 }, false);
    expect(indented?.value).toBe('   10. only');
    expect(indentMarkdownList(indented!.value, indented!.selection, true)?.value).toBe('10. only');
  });

  it('returns null when a second Tab cannot nest the item any deeper', () => {
    const bullet = indentMarkdownList('- only', { start: 6, end: 6 }, false);
    expect(bullet?.value).toBe('  - only');
    expect(indentMarkdownList(bullet!.value, bullet!.selection, false)).toBeNull();

    const ordered = indentMarkdownList('10. only', { start: 8, end: 8 }, false);
    expect(ordered?.value).toBe('   10. only');
    expect(indentMarkdownList(ordered!.value, ordered!.selection, false)).toBeNull();

    const nested = indentMarkdownList('- parent\n- child', { start: 16, end: 16 }, false);
    expect(nested?.value).toBe('- parent\n  - child');
    expect(indentMarkdownList(nested!.value, nested!.selection, false)).toBeNull();

    const numbered = indentMarkdownList('1. a\n2. b', { start: 8, end: 8 }, false);
    expect(numbered?.value).toBe('1. a\n   1. b');
    expect(indentMarkdownList(numbered!.value, numbered!.selection, false)).toBeNull();
  });
});

describe('pasteUrlOverSelection', () => {
  it('turns a pasted URL over selected text into a link', () => {
    expect(pasteUrlOverSelection('see docs', { start: 4, end: 8 }, 'https://example.com')).toEqual({
      value: 'see [docs](https://example.com)',
      selection: { start: 31, end: 31 },
    });
  });

  it('ignores a paste when nothing is selected or the text is not a URL', () => {
    expect(pasteUrlOverSelection('see docs', { start: 8, end: 8 }, 'https://example.com')).toBeNull();
    expect(pasteUrlOverSelection('see docs', { start: 4, end: 8 }, 'not a url')).toBeNull();
  });
});

describe('MarkdownEditor', () => {
  it('renders Write and Preview tabs with icon formatting controls', () => {
    const html = renderToStaticMarkup(
      createElement(MarkdownEditor, {
        id: 'issue-form-description',
        value: '**Ship it**',
        onChange: () => undefined,
        rows: 6,
      }),
    );
    expect(html).toContain('id="issue-form-description"');
    expect(html).toContain('Write');
    expect(html).toContain('Preview');
    expect(html).toContain('aria-label="Bold"');
    expect(html).toContain('aria-label="Strikethrough"');
    expect(html).toContain('aria-label="Task list"');
    expect(html).toContain('data-markdown-editor');
    expect(html).toContain('**Ship it**');
    expect(html).not.toContain('aria-label="Attach files"');
  });

  it('shows the attach button only when upload is opted in', () => {
    const html = renderToStaticMarkup(
      createElement(MarkdownEditor, {
        id: 'issue-comment-body',
        value: '',
        onChange: () => undefined,
        upload: { kind: 'issue', issueId: 3 },
      }),
    );
    expect(html).toContain('aria-label="Attach files"');
    expect(html).toContain('accept="image/png,image/jpeg,image/gif,image/webp');
    expect(html).not.toContain('image/*');
  });
});
