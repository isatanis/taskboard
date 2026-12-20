import {
  MAX_WORK_ORDER_ARTIFACT_ROLES,
  MAX_WORK_ORDER_CRITERIA,
  type WorkOrderSnapshot,
} from '../../shared/contracts.js';

export interface DefaultWorkSnapshotInput {
  title: string;
  descriptionMd: string;
  acceptanceCriteriaMd: string | null;
  repositoryIds: number[];
}

function uniqueIds(ids: number[]): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const id of ids) {
    if (!Number.isInteger(id) || id < 1 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function criteriaFromIssue(title: string, acceptanceCriteriaMd: string | null) {
  const lines = (acceptanceCriteriaMd ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  if (lines.length === 0) {
    return [{ id: 'c1', text: `${title} is complete` }];
  }
  const used = new Set<string>();
  return lines.slice(0, MAX_WORK_ORDER_CRITERIA).map((line, index) => {
    const match = /^([A-Za-z0-9_-]+):\s*(.+)$/.exec(line);
    const preferred = match?.[1] ?? `c${index + 1}`;
    const text = match?.[2] ?? line;
    let id = preferred;
    if (used.has(id)) {
      let n = 1;
      while (used.has(`c${n}`)) n += 1;
      id = `c${n}`;
    }
    used.add(id);
    return { id, text };
  });
}

export function buildDefaultWorkSnapshot(input: DefaultWorkSnapshotInput): {
  kind: 'implement' | 'research';
  snapshot: WorkOrderSnapshot;
} {
  const repositoryIds = uniqueIds(input.repositoryIds).slice(0, MAX_WORK_ORDER_ARTIFACT_ROLES);
  const kind = repositoryIds.length > 0 ? 'implement' : 'research';
  const requiredArtifactRoles =
    kind === 'implement'
      ? repositoryIds.map((repositoryId) => ({
          role: repositoryIds.length === 1 ? 'pr' : `pr-${repositoryId}`,
          kind: 'pr' as const,
          repositoryId,
        }))
      : [{ role: 'report', kind: 'report' as const }];
  return {
    kind,
    snapshot: {
      objective: input.title.trim(),
      description: input.descriptionMd,
      criteria: criteriaFromIssue(input.title.trim(), input.acceptanceCriteriaMd),
      allowedRepositoryIds: repositoryIds,
      requiredCapabilities: [],
      requiredArtifactRoles,
      requiresHumanReview: false,
      requiresIndependentReview: false,
      maxAttempts: 3,
      initialBaseCommits: [],
    },
  };
}
