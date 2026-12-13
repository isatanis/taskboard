import { describe, it, expect } from 'vitest';
import { buildInstructionBlock } from '../../src/server/lib/instructions.js';

describe('buildInstructionBlock', () => {
  it('returns the exact instruction string with the key substituted', () => {
    expect(buildInstructionBlock('IS-15')).toBe(
      'Work only in the repositories listed above. In each repository, create a branch named IS-15-<slug>. Mention the issue key in the PR description. Run the tests. Report progress with add_comment; when finished call complete_issue with the PR links. If folder_hint is missing, find the folder in the workspace with the same name as the repository slug; if you cannot find it, ask the user.',
    );
  });

  it('substitutes whatever key is passed', () => {
    const block = buildInstructionBlock('ABC-3');
    expect(block).toContain('create a branch named ABC-3-<slug>.');
    expect(block).not.toContain('{KEY}');
    expect(block).not.toContain('IS-15');
  });
});
