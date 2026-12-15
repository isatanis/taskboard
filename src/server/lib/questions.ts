import type { Db } from '../db/client.js';
import { issueQuestions } from '../db/schema.js';
import type { AuthorKind } from '../../shared/contracts.js';

export type IssueQuestionRow = typeof issueQuestions.$inferSelect;

/** Minimal executor surface shared by the Db and a transaction handle. */
type Executor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

export interface InsertIssueQuestionValues {
  issueId: number;
  /** Originating managed attempt; null/omitted on the legacy path. */
  runId?: number | null;
  authorKind: AuthorKind;
  questionMd: string;
  options?: string[];
  recommendedDefaultMd?: string | null;
}

/**
 * The one question-insert writer, shared by the legacy ask path
 * (`issues.askQuestion`) and the run-bound ask path (`runs.ask`) so the
 * row shape can never drift between them. Callers own the transaction
 * and the surrounding state changes: the legacy path blocks the issue
 * from the same transaction; the run-bound path additionally ends the
 * attempt and parks the order in `waiting_answer` there.
 */
export async function insertIssueQuestionRow(
  executor: Executor,
  values: InsertIssueQuestionValues,
): Promise<IssueQuestionRow> {
  const [inserted] = await executor
    .insert(issueQuestions)
    .values({
      issueId: values.issueId,
      runId: values.runId ?? null,
      authorKind: values.authorKind,
      questionMd: values.questionMd,
      options: values.options ?? [],
      recommendedDefaultMd: values.recommendedDefaultMd ?? null,
    })
    .returning();
  return inserted;
}
