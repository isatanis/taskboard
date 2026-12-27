import { describe, expect, it } from 'vitest';
import {
  followupDescriptionSimilarity,
  followupsLikelyDuplicate,
  normalizeFollowupTitle,
  sameRunFollowupAlreadyCaptured,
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

  it('matches identical descriptions that contain only a fenced block', () => {
    const fence = ['```', 'TypeError: rows undefined', '    at exportCsv (export.ts:12)', '```'].join(
      '\n',
    );
    expect(followupDescriptionSimilarity(fence, fence)).toBe(1);
    expect(
      followupsLikelyDuplicate(
        { title: 'Export crashes', descriptionMd: fence },
        { title: 'Export crashes', descriptionMd: fence },
      ),
    ).toBe(true);
    expect(
      followupsLikelyDuplicate(
        { title: 'Export crashes', descriptionMd: `  ${fence}  ` },
        { title: 'Export crashes', descriptionMd: fence },
      ),
    ).toBe(true);
  });

  it('matches identical descriptions that tokenize to nothing', () => {
    expect(followupDescriptionSimilarity('!!!', '!!!')).toBe(1);
    expect(
      followupsLikelyDuplicate(
        { title: 'Export crashes', descriptionMd: '!!!' },
        { title: 'Export crashes', descriptionMd: '!!!' },
      ),
    ).toBe(true);
  });

  it('does not match the same title when only a one-character token differs', () => {
    expect(
      followupsLikelyDuplicate(
        { title: 'Export crashes', descriptionMd: '```\nexit 1\n```' },
        { title: 'Export crashes', descriptionMd: '```\nexit 2\n```' },
      ),
    ).toBe(false);
  });

  it('does not match the same title when only the fenced error differs', () => {
    const left = [
      'Run the command and read the error:',
      '```',
      'export --csv',
      'TypeError: rows undefined',
      '```',
    ].join('\n');
    const right = [
      'Run the command and read the error:',
      '```',
      'export --pdf',
      'ECONNREFUSED renderer 9000',
      '```',
    ].join('\n');
    expect(followupDescriptionSimilarity(left, right)).toBeLessThan(0.7);
    expect(
      followupsLikelyDuplicate(
        { title: 'Export crashes', descriptionMd: left },
        { title: 'Export crashes', descriptionMd: right },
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

describe('sameRunFollowupAlreadyCaptured', () => {
  it('treats an identical later report as already captured', () => {
    expect(
      sameRunFollowupAlreadyCaptured(
        {
          title: 'Export fails',
          descriptionMd: 'CSV download from reports page is an empty file.',
        },
        {
          title: 'Export fails',
          descriptionMd: 'CSV download from reports page is an empty file.',
        },
      ),
    ).toBe(true);
  });

  it('does not treat a different same-title report as already captured', () => {
    expect(
      sameRunFollowupAlreadyCaptured(
        {
          title: 'Export fails',
          descriptionMd: 'PDF invoice button throws 500 for archived customers.',
        },
        {
          title: 'Export fails',
          descriptionMd: 'CSV download from reports page is an empty file.',
        },
      ),
    ).toBe(false);
  });

  it('does not treat a later report that differs only inside a fence as already captured', () => {
    expect(
      sameRunFollowupAlreadyCaptured(
        {
          title: 'Export crashes',
          descriptionMd: [
            'Run the command and read the error:',
            '```',
            'export --pdf',
            'ECONNREFUSED renderer 9000',
            '```',
          ].join('\n'),
        },
        {
          title: 'Export crashes',
          descriptionMd: [
            'Run the command and read the error:',
            '```',
            'export --csv',
            'TypeError: rows undefined',
            '```',
          ].join('\n'),
        },
      ),
    ).toBe(false);
  });

  it('does not treat a later report with a different ending as already captured', () => {
    const shared =
      'Open the reports page, choose the current filter, click export, wait for the download, then inspect the response.';
    expect(
      sameRunFollowupAlreadyCaptured(
        {
          title: 'Export crashes',
          descriptionMd: `${shared} HTTP 404 for PDF.`,
        },
        {
          title: 'Export crashes',
          descriptionMd: `${shared} HTTP 500 for CSV.`,
        },
      ),
    ).toBe(false);
  });

  it('does not treat a later report that differs only by an exit code as already captured', () => {
    expect(
      sameRunFollowupAlreadyCaptured(
        { title: 'Export crashes', descriptionMd: '```\nexit 2\n```' },
        { title: 'Export crashes', descriptionMd: '```\nexit 1\n```' },
      ),
    ).toBe(false);
  });

  it('treats identical fence-only descriptions as already captured', () => {
    const fence = ['```', 'TypeError: rows undefined', '```'].join('\n');
    expect(
      sameRunFollowupAlreadyCaptured(
        { title: 'Export crashes', descriptionMd: fence },
        { title: 'Export crashes', descriptionMd: fence },
      ),
    ).toBe(true);
  });

  it('keeps a detailed later report when the captured description was empty', () => {
    expect(
      sameRunFollowupAlreadyCaptured(
        {
          title: 'Export fails',
          descriptionMd: 'PDF invoice button throws 500 for archived customers.',
        },
        { title: 'Export fails', descriptionMd: '' },
      ),
    ).toBe(false);
  });
});
