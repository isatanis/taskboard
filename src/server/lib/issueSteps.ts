export const ISSUE_STEP_KINDS = ['review_step', 'qa_step'] as const;
export type IssueStepKind = (typeof ISSUE_STEP_KINDS)[number];
export type IssueKind = 'task' | IssueStepKind;

export function isStepKind(kind: string): kind is IssueStepKind {
  return kind === 'review_step' || kind === 'qa_step';
}

export function stepKeyMarker(kind: IssueStepKind): 'R' | 'Q' {
  return kind === 'review_step' ? 'R' : 'Q';
}

/** Next unused `-R{n}` / `-Q{n}` key for this source. Numbers never reuse. */
export function nextStepKey(
  sourceKey: string,
  kind: IssueStepKind,
  existingKeys: readonly string[],
): string {
  const marker = stepKeyMarker(kind);
  const pattern = new RegExp(`^${escapeRegExp(sourceKey)}-${marker}(\\d+)$`);
  let max = existingKeys.length;
  for (const key of existingKeys) {
    const match = key.match(pattern);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `${sourceKey}-${marker}${String(max + 1)}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
