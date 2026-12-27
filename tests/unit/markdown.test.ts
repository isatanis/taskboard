import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect } from 'vitest';
import Markdown, {
  AttachmentIndexProvider,
  IssueKeyPrefixContext,
} from '../../src/web/components/Markdown.js';
import { remarkIssueKeys, splitIssueKeyText } from '../../src/web/lib/issueKeys.js';
import { highlightCode, resolveHighlightLanguage } from '../../src/web/lib/highlightCode.js';

function render(md: string, prefixes: readonly string[] = []): string {
  return renderToStaticMarkup(
    createElement(
      IssueKeyPrefixContext.Provider,
      { value: prefixes },
      createElement(Markdown, null, md),
    ),
  );
}

describe('Markdown attachments', () => {
  it('renders an issue image as a full-size control that fits the column', () => {
    const html = render('![shot](/api/v1/attachments/4)');
    expect(html).toContain('src="/api/v1/attachments/4"');
    expect(html).toContain('markdown-image-link');
    expect(html).toContain('alt="shot"');
  });

  it('does not call a file gone from the issue list alone', () => {
    const html = renderToStaticMarkup(
      createElement(
        IssueKeyPrefixContext.Provider,
        { value: [] },
        createElement(AttachmentIndexProvider, {
          ids: [1],
          children: createElement(
            Markdown,
            null,
            '![shot](/api/v1/attachments/4)\n\n[notes.txt (2 KB)](/api/v1/attachments/4)',
          ),
        }),
      ),
    );
    expect(html).toContain('src="/api/v1/attachments/4"');
    expect(html).toContain('href="/api/v1/attachments/4"');
    expect(html).not.toContain('shot is gone');
    expect(html).not.toContain('notes.txt (2 KB) is gone');
  });
});

describe('Markdown links', () => {
  it('external http(s) links get target=_blank + rel and keep title', () => {
    const html = render('[ext](https://example.com "Example title")');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('title="Example title"');
  });

  it('internal, anchor and mailto links are plain (no target/rel) and keep title', () => {
    for (const md of [
      '[int](/issues "Internal title")',
      '[anchor](#section)',
      '[mail](mailto:a@b.co)',
    ]) {
      const html = render(md);
      expect(html).not.toContain('target=');
      expect(html).not.toContain('rel=');
    }
    expect(render('[int](/issues "Internal title")')).toContain('title="Internal title"');
  });

  it('does not render unsafe link targets', () => {
    const html = render('[xss](javascript:alert(1)) [data](data:text/html,hi)');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('data:text/html');
    expect(html).toContain('xss');
    expect(html).toContain('data');
  });

  it('turns bare URLs into links', () => {
    const html = render('See https://example.com/docs for more.');
    expect(html).toContain('href="https://example.com/docs"');
  });
});

describe('issue key links', () => {
  it('links keys whose prefix belongs to a project', () => {
    const html = render('See TB-20 and TB-26.', ['TB']);
    expect(html).toContain('href="/issues/TB-20"');
    expect(html).toContain('href="/issues/TB-26"');
  });

  it('leaves unknown prefixes and lookalikes as plain text', () => {
    const html = render('UTF-8 SHA-256 and ZZ-9 stay plain. TB-20 links.', ['TB']);
    expect(html).toContain('UTF-8');
    expect(html).toContain('SHA-256');
    expect(html).toContain('ZZ-9');
    expect(html).not.toContain('href="/issues/UTF-8"');
    expect(html).not.toContain('href="/issues/SHA-256"');
    expect(html).not.toContain('href="/issues/ZZ-9"');
    expect(html).toContain('href="/issues/TB-20"');
  });

  it('does not link keys inside code or existing links', () => {
    const html = render(
      'Use `TB-20` and ``TB-26``.\n\n```\nTB-39\n```\n\n[TB-20](https://example.com) and [see TB-26](/issues).',
      ['TB'],
    );
    expect(html).toContain('<code>TB-20</code>');
    expect(html).toContain('TB-39');
    expect(html).not.toContain('href="/issues/TB-39"');
    expect(html).toContain('href="https://example.com"');
    expect(html).not.toMatch(/href="\/issues\/TB-20"/);
    expect(html).toContain('href="/issues"');
  });

  it('links a review or QA step key as one key', () => {
    expect(splitIssueKeyText('See TB-55-R1 and TB-55-Q1.', new Set(['TB']))).toEqual([
      { type: 'text', value: 'See ' },
      { type: 'link', url: '/issues/TB-55-R1', children: [{ type: 'text', value: 'TB-55-R1' }] },
      { type: 'text', value: ' and ' },
      { type: 'link', url: '/issues/TB-55-Q1', children: [{ type: 'text', value: 'TB-55-Q1' }] },
      { type: 'text', value: '.' },
    ]);
    const html = render('Review TB-55-R1 finished.', ['TB']);
    expect(html).toContain('href="/issues/TB-55-R1"');
    expect(html).not.toContain('href="/issues/TB-55"');
  });

  it('splitIssueKeyText only rewrites known prefixes', () => {
    expect(splitIssueKeyText('See TB-20.', new Set(['TB']))).toEqual([
      { type: 'text', value: 'See ' },
      { type: 'link', url: '/issues/TB-20', children: [{ type: 'text', value: 'TB-20' }] },
      { type: 'text', value: '.' },
    ]);
    expect(splitIssueKeyText('UTF-8', new Set(['TB']))).toBeNull();
  });

  it('remark plugin skips code and links', () => {
    const tree = {
      type: 'root',
      children: [
        { type: 'paragraph', children: [{ type: 'text', value: 'TB-20' }] },
        { type: 'inlineCode', value: 'TB-20' },
        {
          type: 'paragraph',
          children: [
            {
              type: 'link',
              url: 'https://example.com',
              children: [{ type: 'text', value: 'TB-20' }],
            },
          ],
        },
      ],
    };
    remarkIssueKeys(['TB'])()(tree);
    const paragraph = tree.children?.[0];
    const linked = paragraph && 'children' in paragraph ? paragraph.children?.[0] : undefined;
    expect(linked).toMatchObject({
      type: 'link',
      url: '/issues/TB-20',
    });
    expect(tree.children?.[1]).toEqual({ type: 'inlineCode', value: 'TB-20' });
    const existing = tree.children?.[2];
    const link = existing && 'children' in existing ? existing.children?.[0] : undefined;
    const linkText = link && 'children' in link ? link.children?.[0] : undefined;
    expect(linkText).toEqual({
      type: 'text',
      value: 'TB-20',
    });
  });
});

describe('Markdown nested numbered lists', () => {
  it('nests an ordered sub-item only when it is indented and starts at 1', () => {
    expect(render('1. a\n  2. b')).toContain('<li>a</li>');
    expect(render('1. a\n   2. b')).toContain('2. b');
    expect(render('1. a\n   2. b')).not.toMatch(/<ol>[\s\S]*<ol>/);
    const nested = render('1. a\n   1. b');
    expect(nested).toMatch(/<li>a\s*<ol>/);
    expect(nested).toContain('<li>b</li>');
    expect(render('10. a\n    1. b')).toMatch(/<ol start="10">[\s\S]*<ol>/);
    expect(render('   10. only')).toContain('<ol start="10">');
    expect(render('    10. only')).toContain('markdown-code');
  });
});

describe('Markdown task lists', () => {
  it('keeps inline markup and nested lists inside the item', () => {
    const html = render('- [ ] Update **bold words** in the `config` file\n  - nested');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('<strong>bold words</strong>');
    expect(html).toContain('<code>config</code>');
    expect(html).toContain('nested');
    expect(html).toMatch(/<li class="task-list-item">[\s\S]*<ul>[\s\S]*nested/);
  });

  it('marks numbered task lists so the item marker can be hidden', () => {
    const html = render('1. [ ] first\n2. [x] second');
    expect(html).toContain('<ol class="contains-task-list">');
    expect(html).toContain('<li class="task-list-item">');
  });
});

describe('Markdown code highlighting', () => {
  it('highlights a known language and leaves unknown or missing languages plain', () => {
    expect(resolveHighlightLanguage('ts')).toBe('typescript');
    expect(resolveHighlightLanguage('not-a-lang')).toBeNull();
    expect(resolveHighlightLanguage(undefined)).toBeNull();

    const highlighted = render('```ts\nconst n: number = 1;\n```');
    expect(highlighted).toContain('hljs-');
    expect(highlighted).toContain('Copy');

    const unknown = render('```not-a-lang\nplain text\n```');
    expect(unknown).not.toContain('hljs-');
    expect(unknown).toContain('plain text');

    const missing = render('```\nplain text\n```');
    expect(missing).not.toContain('hljs-');
    expect(missing).toContain('plain text');
  });

  it('returns the original code when highlighting is not applied', () => {
    expect(highlightCode('abc', undefined)).toBe('abc');
    expect(highlightCode('abc', 'not-a-lang')).toBe('abc');
  });
});
