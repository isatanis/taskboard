import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import MarkdownEditor from '../../src/web/components/MarkdownEditor.js';
import {
  applyMarkdownAction,
  insertLink,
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

describe('MarkdownEditor', () => {
  it('renders a labelled write surface with formatting controls', () => {
    const html = renderToStaticMarkup(
      createElement(MarkdownEditor, {
        id: 'issue-form-description',
        value: '**Ship it**',
        onChange: () => undefined,
        rows: 6,
      }),
    );
    expect(html).toContain('id="issue-form-description"');
    expect(html).toContain('Preview');
    expect(html).toContain('aria-label="Bold"');
    expect(html).toContain('**Ship it**');
  });
});
