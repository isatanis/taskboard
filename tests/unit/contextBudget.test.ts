import { describe, expect, it } from 'vitest';
import {
  assemblePromptSections,
  ContextBudgetExceededError,
  truncateUtf8,
  utf8ByteLength,
  WORK_PROMPT_BUDGET_BYTES,
  type PromptSection,
} from '../../src/server/lib/contextBudget.js';

function encoderByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

describe('utf8ByteLength', () => {
  it('counts UTF-8 bytes, not UTF-16 code units', () => {
    expect(WORK_PROMPT_BUDGET_BYTES).toBe(24 * 1024);
    expect(utf8ByteLength('plain ascii')).toBe(11);
    expect(utf8ByteLength('caf\u00e9')).toBe(5);
    expect(utf8ByteLength('\u4e16\u754c')).toBe(6);
    expect(utf8ByteLength('\u{1f600}')).toBe(4);
    expect(utf8ByteLength('a\u{1f600}\u4e16')).toBe(1 + 4 + 3);
    expect(utf8ByteLength('')).toBe(0);
  });

  it('agrees with TextEncoder on mixed text', () => {
    const text = 'Report \u2014 \u65e5\u672c\u8a9e \u{1f600}\u{1f1fa}\u{1f1f8} e\u0301 \u20ac';
    expect(utf8ByteLength(text)).toBe(encoderByteLength(text));
  });
});

describe('truncateUtf8', () => {
  it('never splits a surrogate pair', () => {
    const text = 'a\u{1f600}b';
    expect(truncateUtf8(text, 5)).toBe('a\u{1f600}');
    expect(truncateUtf8(text, 4)).toBe('a');
    expect(truncateUtf8(text, 1)).toBe('a');
    expect(truncateUtf8(text, 0)).toBe('');
    expect(encoderByteLength(truncateUtf8(text, 4))).toBeLessThanOrEqual(4);
  });

  it('never splits a multi-byte sequence', () => {
    expect(truncateUtf8('\u4e16\u754c\u4e16\u754c', 7)).toBe('\u4e16\u754c');
    expect(truncateUtf8('\u4e16\u754c', 2)).toBe('');
    expect(truncateUtf8('caf\u00e9x', 4)).toBe('caf');
    expect(truncateUtf8('caf\u00e9x', 5)).toBe('caf\u00e9');
  });

  it('never splits a combining sequence away from its base character', () => {
    // e + combining acute is ONE grapheme cluster of 3 UTF-8 bytes: a
    // 2-byte budget cannot keep the bare base — the cluster goes whole
    // or not at all.
    expect(truncateUtf8('e\u0301x', 2)).toBe('');
    expect(truncateUtf8('e\u0301x', 3)).toBe('e\u0301');
    expect(truncateUtf8('e\u0301x', 4)).toBe('e\u0301x');
    expect(truncateUtf8('xe\u0301y', 3)).toBe('x');
    expect(truncateUtf8('xe\u0301y', 4)).toBe('xe\u0301');
  });

  it('never splits ZWJ emoji sequences or regional-indicator pairs', () => {
    const family = '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}';
    expect(utf8ByteLength(family)).toBe(18);
    expect(truncateUtf8(`a${family}b`, 5)).toBe('a');
    expect(truncateUtf8(`a${family}b`, 18)).toBe('a');
    expect(truncateUtf8(`a${family}b`, 19)).toBe(`a${family}`);
    expect(truncateUtf8(`a${family}b`, 20)).toBe(`a${family}b`);

    const flag = '\u{1f1fa}\u{1f1f8}';
    expect(utf8ByteLength(flag)).toBe(8);
    expect(truncateUtf8(`x${flag}y`, 5)).toBe('x');
    expect(truncateUtf8(`x${flag}y`, 8)).toBe('x');
    expect(truncateUtf8(`x${flag}y`, 9)).toBe(`x${flag}`);
  });

  it('returns the input untouched when it fits', () => {
    expect(truncateUtf8('\u{1f600}ok', 100)).toBe('\u{1f600}ok');
    expect(truncateUtf8('abc', -1)).toBe('');
  });

  it('handles a long emoji run at an exact byte boundary', () => {
    const text = '\u{1f600}'.repeat(10);
    const cut = truncateUtf8(text, 21);
    expect(cut).toBe('\u{1f600}'.repeat(5));
    expect(encoderByteLength(cut)).toBe(20);
  });
});

function section(overrides: Partial<PromptSection> & Pick<PromptSection, 'id' | 'order'>): PromptSection {
  return { mandatory: false, priority: overrides.order, items: [], ...overrides };
}

describe('assemblePromptSections', () => {
  it('always preserves mandatory sections and evicts optional history oldest-first', () => {
    const sections: PromptSection[] = [
      section({
        id: 'scope',
        order: 10,
        mandatory: true,
        title: 'Approved scope',
        items: [{ text: 'Objective: ship it', mandatory: true }],
      }),
      section({
        id: 'comments',
        order: 80,
        priority: 90,
        title: 'Recent comments:',
        // Array order is render (chronological) order; priority allocates
        // newest first, so the oldest comment is the eviction victim.
        items: [
          { text: '- [user] oldest', priority: 30 },
          { text: '- [user] middle', priority: 20 },
          { text: '- [user] newest', priority: 10 },
        ],
      }),
    ];
    const scopeBytes = utf8ByteLength('Approved scope\nObjective: ship it');
    const result = assemblePromptSections(sections, scopeBytes + 90, {
      omittedNote: (omitted) => `[omitted ${omitted.comments ?? 0} comment(s)]`,
    });
    expect(result.prompt).toContain('Objective: ship it');
    expect(Buffer.byteLength(result.prompt, 'utf8')).toBeLessThanOrEqual(scopeBytes + 90);
    expect(result.totalBytes).toBe(Buffer.byteLength(result.prompt, 'utf8'));
    expect(result.omitted.comments).toBeGreaterThanOrEqual(1);
    expect(result.prompt).toContain('newest');
    expect(result.prompt).not.toContain('oldest');
  });

  it('renders kept comments chronologically even though allocation is newest-first', () => {
    const sections: PromptSection[] = [
      section({
        id: 'scope',
        order: 10,
        mandatory: true,
        title: 'Scope',
        items: [{ text: 'Objective: x', mandatory: true }],
      }),
      section({
        id: 'comments',
        order: 20,
        title: 'Recent comments:',
        items: [
          { text: '- oldest', priority: 30 },
          { text: '- middle', priority: 20 },
          { text: '- newest', priority: 10 },
        ],
      }),
    ];
    const result = assemblePromptSections(sections, 10_000);
    const prompt = result.prompt;
    expect(prompt.indexOf('- oldest')).toBeLessThan(prompt.indexOf('- middle'));
    expect(prompt.indexOf('- middle')).toBeLessThan(prompt.indexOf('- newest'));
    expect(result.omitted).toEqual({});
  });

  it('throws a typed budget error instead of truncating mandatory content', () => {
    const sections: PromptSection[] = [
      section({
        id: 'decisions',
        order: 10,
        mandatory: true,
        title: 'Decisions:',
        items: [{ text: `- ${'d'.repeat(500)}`, mandatory: true }],
      }),
    ];
    let caught: unknown;
    try {
      assemblePromptSections(sections, 100);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ContextBudgetExceededError);
    const budgetError = caught as ContextBudgetExceededError;
    expect(budgetError.budgetBytes).toBe(100);
    expect(budgetError.mandatoryBytes).toBeGreaterThan(100);
  });

  it('truncates a designated truncatable item at a code-point boundary instead of dropping it', () => {
    const huge = `\u65e5\u672c\u8a9e${'\u{1f600}'.repeat(200)}`;
    const sections: PromptSection[] = [
      section({
        id: 'scope',
        order: 10,
        mandatory: true,
        title: 'Scope',
        items: [{ text: 'Objective: x', mandatory: true }],
      }),
      section({
        id: 'description',
        order: 20,
        priority: 20,
        title: 'Issue description:',
        items: [{ text: huge, truncatable: true }],
      }),
    ];
    const result = assemblePromptSections(sections, 300);
    expect(Buffer.byteLength(result.prompt, 'utf8')).toBeLessThanOrEqual(300);
    expect(result.prompt).toContain('\u65e5\u672c\u8a9e');
    expect(result.prompt).not.toContain('\ufffd');
    expect(result.omitted.description ?? 0).toBe(0);
  });

  it('is deterministic for identical inputs', () => {
    const build = (): PromptSection[] => [
      section({
        id: 'scope',
        order: 10,
        mandatory: true,
        title: 'Scope',
        items: [{ text: 'Objective: deterministic', mandatory: true }],
      }),
      section({
        id: 'comments',
        order: 20,
        title: 'Recent comments:',
        items: [
          { text: '- one', priority: 20 },
          { text: '- two', priority: 10 },
        ],
      }),
    ];
    const first = assemblePromptSections(build(), 220, {
      omittedNote: (omitted) => `[omitted ${omitted.comments ?? 0}]`,
    });
    const second = assemblePromptSections(build(), 220, {
      omittedNote: (omitted) => `[omitted ${omitted.comments ?? 0}]`,
    });
    expect(first.prompt).toBe(second.prompt);
    expect(first.omitted).toEqual(second.omitted);
  });

  it('keeps the total within the default 24 KiB budget under adversarial optional load', () => {
    const sections: PromptSection[] = [
      section({
        id: 'scope',
        order: 10,
        mandatory: true,
        title: 'Approved scope',
        items: [{ text: 'Objective: bounded', mandatory: true }],
      }),
      section({
        id: 'comments',
        order: 20,
        priority: 90,
        title: 'Recent comments:',
        items: Array.from({ length: 100 }, (_, i) => ({
          text: `- comment-${i} ${'\u{1f600}'.repeat(120)}`,
          priority: 100 - i,
        })),
      }),
    ];
    const result = assemblePromptSections(sections);
    expect(Buffer.byteLength(result.prompt, 'utf8')).toBeLessThanOrEqual(WORK_PROMPT_BUDGET_BYTES);
    expect(result.omitted.comments).toBeGreaterThan(0);
    expect(result.included.comments).toBeGreaterThan(0);
  });
});
