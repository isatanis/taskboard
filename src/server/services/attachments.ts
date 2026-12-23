import { and, asc, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { issueAttachmentBytes, issueAttachments, issues } from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import {
  ATTACHMENT_DRAFT_TTL_MS,
  ATTACHMENT_MAX_FILES_PER_ISSUE,
  ATTACHMENT_TOO_MANY_MESSAGE,
  assertSafeFilename,
  classifyAttachment,
} from '../lib/attachments.js';
import { bumpContext, lockIssueRow, lockProjectRow } from './issueTransitions.js';
import type { IssueAttachmentResponse } from '../../shared/contracts.js';

type Executor = Pick<Db, 'select' | 'insert' | 'update' | 'delete'>;

export interface AttachmentsServiceDeps {
  now?: () => Date;
}

export interface UploadAttachmentInput {
  uploadedBy: number;
  filename: string;
  bytes: Buffer;
  issueId?: number;
}

export interface StoredAttachment {
  meta: IssueAttachmentResponse;
  bytes: Buffer;
}

function toResponse(row: typeof issueAttachments.$inferSelect): IssueAttachmentResponse {
  return {
    id: row.id,
    issueId: row.issueId,
    filename: row.filename,
    contentType: row.contentType,
    byteSize: row.byteSize,
    createdAt: row.createdAt.toISOString(),
  };
}

function draftExpired(createdAt: Date, now: Date): boolean {
  return now.getTime() - createdAt.getTime() >= ATTACHMENT_DRAFT_TTL_MS;
}

async function countIssueAttachments(executor: Executor, issueId: number): Promise<number> {
  const [row] = await executor
    .select({ count: sql<number>`count(*)::int` })
    .from(issueAttachments)
    .where(eq(issueAttachments.issueId, issueId));
  return row?.count ?? 0;
}

async function insertAttachment(
  executor: Executor,
  input: {
    uploadedBy: number;
    filename: string;
    contentType: string;
    bytes: Buffer;
    issueId: number | null;
  },
): Promise<typeof issueAttachments.$inferSelect> {
  const [row] = await executor
    .insert(issueAttachments)
    .values({
      issueId: input.issueId,
      uploadedBy: input.uploadedBy,
      filename: input.filename,
      contentType: input.contentType,
      byteSize: input.bytes.length,
    })
    .returning();
  if (!row) throw new ApiError(500, 'Internal server error');
  await executor.insert(issueAttachmentBytes).values({
    attachmentId: row.id,
    bytes: input.bytes,
  });
  return row;
}

export async function lockDraftAttachmentsTx(
  tx: Executor,
  attachmentIds: number[],
  uploadedBy: number,
  now: Date,
): Promise<void> {
  const ids = [...new Set(attachmentIds)].sort((a, b) => a - b);
  if (ids.length === 0) return;
  if (ids.length > ATTACHMENT_MAX_FILES_PER_ISSUE) {
    throw new ApiError(400, ATTACHMENT_TOO_MANY_MESSAGE);
  }

  const rows = await tx
    .select()
    .from(issueAttachments)
    .where(inArray(issueAttachments.id, ids))
    .orderBy(asc(issueAttachments.id))
    .for('update');

  if (rows.length !== ids.length) {
    throw new ApiError(400, 'One or more draft attachments were not found');
  }
  for (const row of rows) {
    if (row.uploadedBy !== uploadedBy) {
      throw new ApiError(400, 'One or more draft attachments were not found');
    }
    if (row.issueId !== null) {
      throw new ApiError(400, 'Attachment is already on an issue');
    }
    if (draftExpired(row.createdAt, now)) {
      throw new ApiError(400, 'Draft attachment expired');
    }
  }
}

export async function attachDraftsToIssueTx(
  tx: Executor,
  issueId: number,
  attachmentIds: number[],
): Promise<void> {
  const ids = [...new Set(attachmentIds)];
  if (ids.length === 0) return;
  const updated = await tx
    .update(issueAttachments)
    .set({ issueId })
    .where(and(inArray(issueAttachments.id, ids), isNull(issueAttachments.issueId)))
    .returning({ id: issueAttachments.id });
  if (updated.length !== ids.length) {
    throw new ApiError(400, 'One or more draft attachments were not found');
  }
}

export async function deleteExpiredDraftAttachments(
  db: Db,
  now: Date = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - ATTACHMENT_DRAFT_TTL_MS);
  const deleted = await db
    .delete(issueAttachments)
    .where(and(isNull(issueAttachments.issueId), lte(issueAttachments.createdAt, cutoff)))
    .returning({ id: issueAttachments.id });
  return deleted.length;
}

export function createAttachmentsService(db: Db, deps: AttachmentsServiceDeps = {}) {
  const now = deps.now ?? (() => new Date());

  async function upload(input: UploadAttachmentInput): Promise<IssueAttachmentResponse> {
    const filename = assertSafeFilename(input.filename);
    const classified = classifyAttachment(filename, input.bytes);

    if (input.issueId === undefined) {
      const row = await db.transaction(async (tx) =>
        insertAttachment(tx, {
          uploadedBy: input.uploadedBy,
          filename,
          contentType: classified.contentType,
          bytes: input.bytes,
          issueId: null,
        }),
      );
      return toResponse(row);
    }

    const issueId = input.issueId;
    return db.transaction(async (tx) => {
      const [peek] = await tx
        .select({ projectId: issues.projectId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .limit(1);
      if (!peek) throw new ApiError(404, `Issue ${issueId} not found`);

      await lockProjectRow(tx, peek.projectId);
      await lockIssueRow(tx, issueId);

      const count = await countIssueAttachments(tx, issueId);
      if (count >= ATTACHMENT_MAX_FILES_PER_ISSUE) {
        throw new ApiError(400, ATTACHMENT_TOO_MANY_MESSAGE);
      }

      const row = await insertAttachment(tx, {
        uploadedBy: input.uploadedBy,
        filename,
        contentType: classified.contentType,
        bytes: input.bytes,
        issueId,
      });
      await bumpContext(tx, issueId);
      return toResponse(row);
    });
  }

  async function listForIssue(issueId: number): Promise<IssueAttachmentResponse[]> {
    const [issue] = await db
      .select({ id: issues.id })
      .from(issues)
      .where(eq(issues.id, issueId))
      .limit(1);
    if (!issue) throw new ApiError(404, `Issue ${issueId} not found`);

    const rows = await db
      .select({
        id: issueAttachments.id,
        issueId: issueAttachments.issueId,
        filename: issueAttachments.filename,
        contentType: issueAttachments.contentType,
        byteSize: issueAttachments.byteSize,
        createdAt: issueAttachments.createdAt,
        uploadedBy: issueAttachments.uploadedBy,
      })
      .from(issueAttachments)
      .where(eq(issueAttachments.issueId, issueId))
      .orderBy(asc(issueAttachments.id));
    return rows.map((row) => ({
      id: row.id,
      issueId: row.issueId,
      filename: row.filename,
      contentType: row.contentType,
      byteSize: row.byteSize,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  async function getForDownload(
    attachmentId: number,
    userId: number,
  ): Promise<StoredAttachment> {
    const [meta] = await db
      .select()
      .from(issueAttachments)
      .where(eq(issueAttachments.id, attachmentId))
      .limit(1);
    if (!meta) throw new ApiError(404, 'Attachment not found');
    if (meta.issueId === null && meta.uploadedBy !== userId) {
      throw new ApiError(404, 'Attachment not found');
    }
    if (meta.issueId === null && draftExpired(meta.createdAt, now())) {
      throw new ApiError(404, 'Attachment not found');
    }

    const [payload] = await db
      .select({ bytes: issueAttachmentBytes.bytes })
      .from(issueAttachmentBytes)
      .where(eq(issueAttachmentBytes.attachmentId, attachmentId))
      .limit(1);
    if (!payload) throw new ApiError(404, 'Attachment not found');
    return { meta: toResponse(meta), bytes: payload.bytes };
  }

  async function remove(attachmentId: number, userId: number): Promise<void> {
    // Lock the attachment first only while it is still a draft. Create locks
    // the project, then the draft rows, so taking the project lock while
    // holding a draft row would deadlock. If create attached the file while
    // this waited, drop the draft lock and delete through the issue path.
    const deletedDraft = await db.transaction(async (tx) => {
      const [locked] = await tx
        .select()
        .from(issueAttachments)
        .where(eq(issueAttachments.id, attachmentId))
        .for('update')
        .limit(1);
      if (!locked) throw new ApiError(404, 'Attachment not found');
      if (locked.issueId !== null) return false;
      if (locked.uploadedBy !== userId) throw new ApiError(404, 'Attachment not found');
      await tx
        .delete(issueAttachments)
        .where(and(eq(issueAttachments.id, attachmentId), isNull(issueAttachments.issueId)));
      return true;
    });
    if (deletedDraft) return;

    await db.transaction(async (tx) => {
      const [peek] = await tx
        .select()
        .from(issueAttachments)
        .where(eq(issueAttachments.id, attachmentId))
        .limit(1);
      if (!peek || peek.issueId === null) throw new ApiError(404, 'Attachment not found');

      const [issue] = await tx
        .select({ projectId: issues.projectId })
        .from(issues)
        .where(eq(issues.id, peek.issueId))
        .limit(1);
      if (!issue) throw new ApiError(404, 'Attachment not found');

      await lockProjectRow(tx, issue.projectId);
      await lockIssueRow(tx, peek.issueId);

      const [locked] = await tx
        .select()
        .from(issueAttachments)
        .where(eq(issueAttachments.id, attachmentId))
        .for('update')
        .limit(1);
      if (!locked || locked.issueId !== peek.issueId) {
        throw new ApiError(404, 'Attachment not found');
      }

      await tx.delete(issueAttachments).where(eq(issueAttachments.id, attachmentId));
      await bumpContext(tx, peek.issueId);
    });
  }

  return { upload, listForIssue, getForDownload, remove };
}
