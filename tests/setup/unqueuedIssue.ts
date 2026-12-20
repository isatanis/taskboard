import { asc, eq } from 'drizzle-orm';
import type { Db } from '../../src/server/db/client.js';
import {
  issueRepositories,
  issues,
  projectRepositories,
} from '../../src/server/db/schema.js';
import {
  insertIssueTx,
  type InsertIssueTxInput,
} from '../../src/server/services/issues.js';
import { lockProjectRow } from '../../src/server/services/issueTransitions.js';
import type { AssigneeKind, Priority, StartMode } from '../../src/shared/contracts.js';

type IssueRow = typeof issues.$inferSelect;

export interface UnqueuedIssueInput {
  projectId: number;
  title: string;
  descriptionMd?: string;
  acceptanceCriteriaMd?: string | null;
  priority?: Priority;
  labels?: string[];
  assigneeKind?: AssigneeKind;
  startMode?: StartMode;
  repositoryIds?: number[];
  parentId?: number;
}

/**
 * Insert a backlog issue without auto-queueing. Explicit-snapshot
 * approval tests use this so create-time queueing does not 409 approve.
 */
export async function insertUnqueuedIssue(
  db: Db,
  input: UnqueuedIssueInput,
): Promise<IssueRow> {
  return db.transaction(async (tx) => {
    await lockProjectRow(tx, input.projectId);
    let parent: IssueRow | null = null;
    if (input.parentId !== undefined) {
      const [row] = await tx.select().from(issues).where(eq(issues.id, input.parentId)).limit(1);
      parent = row ?? null;
    }
    let repositoryIds = input.repositoryIds;
    if (repositoryIds === undefined) {
      if (parent !== null) {
        const parentRepos = await tx
          .select({ repositoryId: issueRepositories.repositoryId })
          .from(issueRepositories)
          .where(eq(issueRepositories.issueId, parent.id))
          .orderBy(asc(issueRepositories.repositoryId));
        repositoryIds = parentRepos.map((r) => r.repositoryId);
      } else {
        const projectRepos = await tx
          .select({ repositoryId: projectRepositories.repositoryId })
          .from(projectRepositories)
          .where(eq(projectRepositories.projectId, input.projectId))
          .orderBy(asc(projectRepositories.repositoryId));
        repositoryIds = projectRepos.map((r) => r.repositoryId);
      }
    }
    const insertInput: InsertIssueTxInput = {
      projectId: input.projectId,
      title: input.title,
      descriptionMd: input.descriptionMd,
      acceptanceCriteriaMd: input.acceptanceCriteriaMd,
      priority: input.priority,
      labels: input.labels,
      assigneeKind: input.assigneeKind,
      startMode: input.startMode,
      repositoryIds,
      parent,
    };
    return insertIssueTx(tx, insertInput, undefined, 'user');
  });
}
