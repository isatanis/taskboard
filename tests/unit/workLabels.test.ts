import { describe, expect, it } from 'vitest';
import { workOrderKindSchema, workOrderStateSchema } from '../../src/shared/contracts.js';
import {
  mergeWaitNote,
  submittedChipLabel,
  WORK_KIND_LABELS,
  WORK_STATE_LABELS,
} from '../../src/web/lib/workLabels.js';

describe('work labels', () => {
  it('names every work order kind in operator wording', () => {
    for (const kind of workOrderKindSchema.options) {
      expect(WORK_KIND_LABELS[kind]).toMatch(/^[A-Z]/);
    }
  });

  it('does not promise an owner action or a project pause from the order state alone', () => {
    expect(WORK_STATE_LABELS.submitted).toBe('Submitted');
    expect(WORK_STATE_LABELS.held).toBe('On hold');
  });

  it('asks for the owner on a submitted order only when there is something to decide', () => {
    const chip = (canAccept: boolean, ...acceptBlockedReasons: string[]) =>
      submittedChipLabel({ kind: 'implement', canAccept, acceptBlockedReasons });

    expect(chip(true)).toBe('Delivery awaiting your review');
    expect(chip(false, 'required_pr_unverified')).toBe('Waiting on verified merge');
    expect(chip(false, 'checks_not_passing', 'required_pr_unverified')).toBeNull();
    expect(
      submittedChipLabel({ kind: 'review', canAccept: false, acceptBlockedReasons: [] }),
    ).toBeNull();
  });

  it('does not tell the owner that a merge wait needs nothing from them', () => {
    const note = mergeWaitNote(['required_pr_unverified']);
    expect(note).toContain('Merging it is up to you unless Taskboard auto-merges it');
    expect(note).toContain('already merged or closed');
    expect(note).not.toMatch(/nothing is needed/i);
    expect(mergeWaitNote(['checks_not_passing', 'required_pr_unverified'])).toBeNull();
    expect(mergeWaitNote([])).toBeNull();
  });

  it('names every work order state in operator wording', () => {
    for (const state of workOrderStateSchema.options) {
      expect(WORK_STATE_LABELS[state]).toMatch(/^[A-Z]/);
    }
  });
});
