import { createHash } from 'node:crypto';
import { eq, and } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { workReceipts } from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import { ownerKeySchema } from '../../shared/contracts.js';

/**
 * Replay ledger for managed mutations (2B). One row per
 * `(ownerKey, operation, requestId)`; the row is reserved first inside the
 * mutation transaction, then updated with the bounded result reference
 * before commit, so a concurrent duplicate blocks on the unique index and
 * — after the winner commits — reads the recorded result instead of
 * repeating side effects. A loser whose winner rolled back proceeds as
 * the new reservation holder. Failures roll the reservation back with
 * the rest of the transaction.
 *
 * Bounds (enforced here, on every write and every replay read):
 * - `resultRef`: at most {@link MAX_RESULT_REF_LENGTH} characters and of
 *   the simple form `<kind>:<id>` (e.g. `work_order:42`) — never a prompt,
 *   payload, or credential.
 * - `digest`: a lowercase sha256 hex string (64 chars) over the canonical
 *   input (object keys sorted recursively, array order preserved).
 * - `operation`: at most {@link MAX_OPERATION_LENGTH} characters of
 *   lowercase snake_case.
 */
export const MAX_RESULT_REF_LENGTH = 128;
export const MAX_OPERATION_LENGTH = 64;
export const RESULT_REF_PATTERN = /^[a-z][a-z0-9_]*:[1-9][0-9]*$/;
export const RECEIPT_DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const OPERATION_PATTERN = /^[a-z][a-z0-9_]*$/;
const REQUEST_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Written at reservation time; replaced before commit, never committed. */
const PENDING_RESULT_REF = 'pending:0';

export function assertValidResultRef(resultRef: string): void {
  if (
    resultRef.length === 0 ||
    resultRef.length > MAX_RESULT_REF_LENGTH ||
    !RESULT_REF_PATTERN.test(resultRef)
  ) {
    throw new ApiError(
      400,
      `Invalid result reference "${resultRef.slice(0, 32)}": expected "<kind>:<id>" within ${MAX_RESULT_REF_LENGTH} characters`,
    );
  }
}

export function assertValidDigest(digest: string): void {
  if (!RECEIPT_DIGEST_PATTERN.test(digest)) {
    throw new ApiError(400, 'Invalid receipt digest format');
  }
}

/** Canonical JSON: object keys sorted at every depth, array order kept. */
export function canonicalizeForDigest(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeForDigest);
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) sorted[key] = canonicalizeForDigest(entry);
    }
    return sorted;
  }
  return value;
}

export function digestForInput(input: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalizeForDigest(input))).digest('hex');
}

export interface ReceiptRequest {
  ownerKey: string;
  operation: string;
  requestId: string;
  input: unknown;
}

export interface ReceiptOutcome<T> {
  value: T;
  resultRef: string;
  replayed: boolean;
}

/** Minimal executor surface shared by the Db, a transaction, and reads. */
export type ReceiptExecutor = Pick<Db, 'select' | 'insert' | 'update'>;

type LoadFn<T> = (executor: ReceiptExecutor, resultRef: string) => Promise<T>;

function isUniqueViolation(err: unknown): boolean {
  const carrier = (err as { code?: unknown; cause?: { code?: unknown } }) ?? {};
  return carrier.code === '23505' || carrier.cause?.code === '23505';
}

async function findReceipt(
  executor: ReceiptExecutor,
  request: Pick<ReceiptRequest, 'ownerKey' | 'operation' | 'requestId'>,
) {
  const [row] = await executor
    .select()
    .from(workReceipts)
    .where(
      and(
        eq(workReceipts.ownerKey, request.ownerKey),
        eq(workReceipts.operation, request.operation),
        eq(workReceipts.requestId, request.requestId),
      ),
    )
    .limit(1);
  return row;
}

function assertReplayMatches(
  stored: { digest: string; resultRef: string },
  digest: string,
  request: ReceiptRequest,
): void {
  if (stored.digest !== digest) {
    throw new ApiError(
      409,
      `Request ${request.requestId} for ${request.operation} was already used with a different body by this owner`,
      'REQUEST_MISMATCH',
    );
  }
  assertValidDigest(stored.digest);
  assertValidResultRef(stored.resultRef);
}

/**
 * Run `execute` exactly once per (owner, operation, requestId) and record
 * a bounded result reference in the same transaction. A replay (same
 * owner + operation + UUID + digest) returns the recorded result via
 * `loadReplay` without repeating side effects — including after the
 * underlying entity reached a terminal state. A digest mismatch, or a
 * different owner presenting this owner's UUID, never returns this
 * owner's result. `loadReplay` is required whenever a replay value is
 * not the result reference itself; without it the value is the ref.
 */
export async function withReceipt<T>(
  db: Db,
  request: ReceiptRequest,
  execute: (tx: Parameters<Parameters<Db['transaction']>[0]>[0]) => Promise<{ resultRef: string; value: T }>,
  loadReplay?: LoadFn<T>,
): Promise<ReceiptOutcome<T>> {
  const parsedOwner = ownerKeySchema.safeParse(request.ownerKey);
  if (!parsedOwner.success) {
    throw new ApiError(400, 'Owner key must be user:<id> or token:<id>');
  }
  if (request.operation.length > MAX_OPERATION_LENGTH || !OPERATION_PATTERN.test(request.operation)) {
    throw new ApiError(400, `Invalid receipt operation "${request.operation}"`);
  }
  if (!REQUEST_ID_PATTERN.test(request.requestId)) {
    throw new ApiError(400, 'requestId must be a UUID');
  }
  const digest = digestForInput(request.input);
  assertValidDigest(digest);

  // Only a unique violation on the reservation insert itself means
  // "lost the race for this receipt". A 23505 raised later by `execute`
  // (e.g. the one-live-order index during approval) is a domain
  // conflict belonging to the caller: it must propagate untouched and
  // never be misread as a receipt replay (which would loop the whole
  // execution and mask the real error behind a generic 409).
  class ReservationConflict extends Error {}

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await db.transaction(async (tx) => {
        const existing = await findReceipt(tx, request);
        if (existing) {
          assertReplayMatches(existing, digest, request);
          const value = loadReplay
            ? await loadReplay(tx, existing.resultRef)
            : (existing.resultRef as unknown as T);
          return { value, resultRef: existing.resultRef, replayed: true };
        }

        // Reserve first: a concurrent identical request blocks on the
        // unique index here (holding no other locks) until this
        // transaction commits or rolls back, then either replays the
        // committed result or becomes the reservation holder itself.
        let reserved: { id: number };
        try {
          const [row] = await tx
            .insert(workReceipts)
            .values({
              ownerKey: request.ownerKey,
              operation: request.operation,
              requestId: request.requestId,
              digest,
              resultRef: PENDING_RESULT_REF,
            })
            .returning();
          reserved = row;
        } catch (err) {
          if (isUniqueViolation(err)) throw new ReservationConflict();
          throw err;
        }
        const { resultRef, value } = await execute(tx);
        assertValidResultRef(resultRef);
        await tx
          .update(workReceipts)
          .set({ resultRef })
          .where(eq(workReceipts.id, reserved.id));
        return { value, resultRef, replayed: false };
      });
    } catch (err) {
      if (!(err instanceof ReservationConflict)) throw err;
      // Lost the reservation race: read the winner's committed receipt
      // and replay it (digest-checked) instead of repeating effects.
      const committed = await findReceipt(db, request);
      if (!committed) continue; // winner rolled back; retry as holder
      assertReplayMatches(committed, digest, request);
      const locked = loadReplay
        ? await loadReplay(db, committed.resultRef)
        : (committed.resultRef as unknown as T);
      return { value: locked, resultRef: committed.resultRef, replayed: true };
    }
  }
  throw new ApiError(409, `Request ${request.requestId} for ${request.operation} could not be recorded`);
}

export interface WorkReceiptsService {
  withReceipt<T>(
    request: ReceiptRequest,
    execute: (tx: Parameters<Parameters<Db['transaction']>[0]>[0]) => Promise<{ resultRef: string; value: T }>,
    loadReplay?: LoadFn<T>,
  ): Promise<ReceiptOutcome<T>>;
}

export function createWorkReceiptsService(db: Db): WorkReceiptsService {
  return {
    withReceipt: <T,>(
      request: ReceiptRequest,
      execute: (tx: Parameters<Parameters<Db['transaction']>[0]>[0]) => Promise<{ resultRef: string; value: T }>,
      loadReplay?: LoadFn<T>,
    ) => withReceipt<T>(db, request, execute, loadReplay),
  };
}
