import { describe, expect, it } from 'vitest';
import { plainSnippet } from '../../src/web/lib/inboxSnippet.js';

describe('inbox snippet', () => {
  it('leaves marks that are part of the text', () => {
    for (const text of [
      '2**8',
      '2**8 and 3**2',
      'issue # 5',
      'C# and F# builds',
      'run `2**8` or **kwargs',
      'a - b',
    ]) {
      expect(plainSnippet(text)).toBe(text.replace(/`/g, ''));
    }
  });

  it('drops headings, list markers, paired emphasis and code marks', () => {
    expect(plainSnippet('## Findings\n\n- the **slow** path\n2. use `work_events`')).toBe(
      'Findings\n\nthe slow path\nuse work_events',
    );
    expect(plainSnippet('```ts\nawait run();\n```')).toBe('await run();\n');
  });
});
