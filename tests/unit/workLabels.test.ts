import { describe, expect, it } from 'vitest';
import { workOrderKindSchema, workOrderStateSchema } from '../../src/shared/contracts.js';
import {
  formatShortDate,
  isEndedOrderState,
  markShippedMessage,
  mergeWaitNote,
  orderToCancelFor,
  submittedChipLabel,
  WORK_KIND_LABELS,
  WORK_STATE_LABELS,
} from '../../src/web/lib/workLabels.js';

describe('work labels', () => {
  it('shortens a date to what is needed to place it', () => {
    const now = new Date(2026, 11, 24, 9, 0);
    const at = (...parts: [number, number, number, number, number]) =>
      formatShortDate(new Date(...parts).toISOString(), now);
    expect(at(2026, 11, 24, 0, 58)).toBe('00:58');
    expect(at(2026, 11, 23, 23, 11)).toBe('23 Dec, 23:11');
    expect(at(2025, 11, 31, 8, 5)).toBe('31 Dec 2025, 08:05');
    expect(formatShortDate('not a date', now)).toBe('not a date');
  });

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
      submittedChipLabel({
        kind: 'implement',
        canAccept,
        acceptBlockedReasons,
        mergeWaitReason: null,
      });

    expect(chip(true)).toBe('Delivery awaiting your review');
    expect(chip(false, 'required_pr_unverified')).toBe('Waiting on verified merge');
    expect(chip(false, 'checks_not_passing', 'required_pr_unverified')).toBeNull();
    expect(
      submittedChipLabel({
        kind: 'review',
        canAccept: false,
        acceptBlockedReasons: [],
        mergeWaitReason: null,
      }),
    ).toBeNull();
  });

  it('does not tell the owner that a merge wait needs nothing from them', () => {
    const note = mergeWaitNote(['required_pr_unverified'], null);
    expect(note).toContain('Merging it is up to you unless Taskboard auto-merges it');
    expect(note).toContain('already merged or closed');
    expect(note).not.toMatch(/nothing is needed/i);
    expect(mergeWaitNote(['checks_not_passing', 'required_pr_unverified'], 'no_checks')).toBeNull();
    expect(mergeWaitNote([], null)).toBeNull();
  });

  it('tells the owner a head without passing checks is theirs to merge', () => {
    const acceptBlockedReasons = ['required_pr_unverified'];
    expect(mergeWaitNote(acceptBlockedReasons, 'no_checks')).toContain('merge it yourself');
    expect(
      submittedChipLabel({
        kind: 'implement',
        canAccept: false,
        acceptBlockedReasons,
        mergeWaitReason: 'no_checks',
      }),
    ).toBe('No passing checks, not auto-merged');
  });

  it('names every work order state in operator wording', () => {
    for (const state of workOrderStateSchema.options) {
      expect(WORK_STATE_LABELS[state]).toMatch(/^[A-Z]/);
    }
  });
});

describe('mark as shipped and status-menu cancel', () => {
  it('says what marking as shipped does and names the pull request', () => {
    const message = markShippedMessage('TB-17', ['repo#3']);
    expect(message).toContain('TB-17');
    expect(message).toContain('repo#3');
    expect(message).toContain('skips the evidence check');
  });

  it('routes Cancelled through the order endpoint only while an order is live', () => {
    const order = { id: 9 } as never;
    const live = { availableActions: ['cancel' as const], currentOrder: order };
    expect(orderToCancelFor('cancelled', live)).toBe(9);
    expect(orderToCancelFor('done', live)).toBeNull();
    expect(orderToCancelFor('cancelled', { availableActions: [], currentOrder: order })).toBeNull();
    expect(orderToCancelFor('cancelled', { availableActions: [], currentOrder: null })).toBeNull();
  });

  it('treats only finished order states as ended', () => {
    expect(workOrderStateSchema.options.filter(isEndedOrderState)).toEqual([
      'accepted',
      'superseded',
      'cancelled',
    ]);
  });
});
