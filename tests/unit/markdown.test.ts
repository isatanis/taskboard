import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect } from 'vitest';
import Markdown from '../../src/web/components/Markdown.js';

function render(md: string): string {
  return renderToStaticMarkup(createElement(Markdown, null, md));
}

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
});
