import type { WorkProposalContent } from '../../shared/contracts.js';

const AGENT_PREFIX = '(agent) ';
const REFINE_BLOCK_PATTERN = /<!-- refine -->[\s\S]*?<!-- \/refine -->/;

/** Comparison form of one criterion line: no bullet, checkbox or `(agent)` marker, case folded. */
function criterionKey(line: string): string {
  return line
    .trim()
    .replace(/^(?:[-*+]|\d+[.)])\s+/, '')
    .replace(/^\[[ xX]\]\s*/, '')
    .replace(/^\(agent\)\s*/i, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/**
 * Owner-written criteria stay byte-for-byte; each proposed criterion that is
 * not already present (case-insensitive, ignoring bullet and `(agent)`
 * markers) is appended as a bullet prefixed `(agent) `.
 */
export function mergeAcceptanceCriteria(
  existing: string | null,
  proposed: readonly string[],
): string | null {
  const seen = new Set(
    (existing ?? '')
      .split('\n')
      .map(criterionKey)
      .filter((key) => key !== ''),
  );
  const additions: string[] = [];
  for (const criterion of proposed) {
    const key = criterionKey(criterion);
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    additions.push(`- ${AGENT_PREFIX}${criterion.trim().replace(/^\(agent\)\s*/i, '')}`);
  }
  if (additions.length === 0) return existing;
  const base = existing === null ? '' : existing.replace(/\s+$/, '');
  return base === '' ? additions.join('\n') : `${base}\n${additions.join('\n')}`;
}

function refineBlock(content: WorkProposalContent): string {
  const lines = ['<!-- refine -->', `**Scope:** ${content.objective.trim()}`];
  if (content.nonGoals.length > 0) {
    lines.push('', '**Out of scope:**', ...content.nonGoals.map((line) => `- ${line}`));
  }
  if (content.testPlan.trim() !== '') {
    lines.push('', `**Test plan:** ${content.testPlan.trim()}`);
  }
  lines.push('<!-- /refine -->');
  return lines.join('\n');
}

/**
 * Appends the agent's scope block to the owner's description, replacing a
 * previous block (fenced by HTML comments) instead of stacking another one.
 */
export function applyRefineBlock(description: string, content: WorkProposalContent): string {
  const block = refineBlock(content);
  if (REFINE_BLOCK_PATTERN.test(description)) {
    return description.replace(REFINE_BLOCK_PATTERN, () => block);
  }
  const base = description.replace(/\s+$/, '');
  return base === '' ? block : `${base}\n\n${block}`;
}
