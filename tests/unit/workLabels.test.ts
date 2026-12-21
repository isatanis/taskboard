import { describe, expect, it } from 'vitest';
import { workOrderKindSchema, workOrderStateSchema } from '../../src/shared/contracts.js';
import { WORK_KIND_LABELS, WORK_STATE_LABELS } from '../../src/web/lib/workLabels.js';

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

  it('names every work order state in operator wording', () => {
    for (const state of workOrderStateSchema.options) {
      expect(WORK_STATE_LABELS[state]).toMatch(/^[A-Z]/);
    }
  });
});
