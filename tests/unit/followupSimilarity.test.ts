import { describe, expect, it } from 'vitest';
import {
  followupDescriptionSimilarity,
  followupsLikelyDuplicate,
  normalizeFollowupTitle,
} from '../../src/server/lib/followupSimilarity.js';

describe('normalizeFollowupTitle', () => {
  it('lowercases, collapses whitespace, and ignores punctuation', () => {
    expect(normalizeFollowupTitle('  Save Button   does nothing. ')).toBe(
      'save button does nothing',
    );
  });
});

describe('followupsLikelyDuplicate', () => {
  it('matches the same title and a similar description', () => {
    expect(
      followupsLikelyDuplicate(
        {
          title: 'Save button does nothing',
          descriptionMd: 'Steps: click save. Expected: saved. Actual: nothing.',
        },
        {
          title: 'save button does nothing',
          descriptionMd: 'Click save. Expected saved. Actual nothing happens.',
        },
      ),
    ).toBe(true);
  });

  it('does not match the same title with a clearly different description', () => {
    expect(
      followupsLikelyDuplicate(
        {
          title: 'Save button does nothing',
          descriptionMd: 'Click save on the issue page. Expected saved. Actual nothing.',
        },
        {
          title: 'Save button does nothing',
          descriptionMd: 'Open the reports page. Expected a CSV download. Actual an empty file.',
        },
      ),
    ).toBe(false);
  });

  it('matches on equal normalized title when either description is empty', () => {
    expect(
      followupsLikelyDuplicate(
        { title: 'Save button does nothing', descriptionMd: '' },
        { title: 'Save button does nothing.', descriptionMd: 'Click save. Nothing happens.' },
      ),
    ).toBe(true);
    expect(
      followupsLikelyDuplicate(
        { title: 'Save button does nothing', descriptionMd: 'Click save.' },
        { title: 'Login form rejects valid passwords', descriptionMd: '' },
      ),
    ).toBe(false);
  });

  it('does not treat shared repro/expected/actual headings as the same defect', () => {
    const left = [
      '## Repro',
      'Open the reports page and export CSV.',
      '## Expected',
      'A CSV file downloads.',
      '## Actual',
      'The file is empty.',
    ].join('\n');
    const right = [
      '## Repro',
      'Click save on the issue editor.',
      '## Expected',
      'The issue is saved.',
      '## Actual',
      'Nothing happens.',
    ].join('\n');
    expect(followupDescriptionSimilarity(left, right)).toBeLessThan(0.7);
    expect(
      followupsLikelyDuplicate(
        { title: 'Export is broken', descriptionMd: left },
        { title: 'Export is broken', descriptionMd: right },
      ),
    ).toBe(false);
  });
});
