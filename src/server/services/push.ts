import { createHash } from 'node:crypto';
import type { Agent } from 'node:https';
import { asc, eq } from 'drizzle-orm';
import webpush from 'web-push';
import {
  PUSH_DEVICE_LIMIT,
  type PushDeviceResponse,
  type PushTestResponse,
} from '../../shared/contracts.js';
import type { Db } from '../db/client.js';
import { pushSubscriptions, pushVapidKeys } from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import { baselinePushEvents, collectPushCandidates, lockPushLedger } from './pushEvents.js';

// Not a mailto: the subject reaches the push services, and the owner's address
// is none of their business.
const VAPID_SUBJECT = 'https://github.com/isatanis/taskboard';
const TTL_SECONDS = 24 * 60 * 60;
const TIMEOUT_MS = 10_000;

export interface PushMessage {
  title: string;
  body: string;
  /** Same-origin path opened on click. */
  path: string;
  /** Notifications with the same tag replace each other. */
  tag: string;
}

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

export interface PushTarget {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface PushSender {
  /** Rejects with a `statusCode` property when the push service refuses. */
  send(target: PushTarget, payload: string, vapid: VapidKeys): Promise<void>;
}

export function createWebPushSender(options: { agent?: Agent } = {}): PushSender {
  return {
    async send(target, payload, vapid) {
      await webpush.sendNotification(target, payload, {
        vapidDetails: { subject: VAPID_SUBJECT, ...vapid },
        TTL: TTL_SECONDS,
        timeout: TIMEOUT_MS,
        urgency: 'high',
        ...(options.agent ? { agent: options.agent } : {}),
      });
    },
  };
}

export interface PushServiceDeps {
  sender?: PushSender;
  now?: () => Date;
}

function hashEndpoint(endpoint: string): string {
  return createHash('sha256').update(endpoint).digest('hex');
}

function toDevice(row: typeof pushSubscriptions.$inferSelect): PushDeviceResponse {
  return {
    id: row.id,
    label: row.label,
    endpointHash: hashEndpoint(row.endpoint),
    createdAt: row.createdAt.toISOString(),
    lastSuccessAt: row.lastSuccessAt?.toISOString() ?? null,
  };
}

export function createPushService(db: Db, deps: PushServiceDeps = {}) {
  const sender = deps.sender ?? createWebPushSender();
  const now = deps.now ?? (() => new Date());

  async function vapidKeys(): Promise<VapidKeys> {
    const read = async () => {
      const [row] = await db
        .select({ publicKey: pushVapidKeys.publicKey, privateKey: pushVapidKeys.privateKey })
        .from(pushVapidKeys);
      return row;
    };
    const existing = await read();
    if (existing) return existing;
    // Two containers may both get here; the first insert wins and both read it.
    await db
      .insert(pushVapidKeys)
      .values({ id: 1, ...webpush.generateVAPIDKeys() })
      .onConflictDoNothing();
    return (await read())!;
  }

  /** Delivers to every device; one failing device never blocks the others. */
  async function deliver(messages: PushMessage[]): Promise<PushTestResponse> {
    const result = { sent: 0, failed: 0 };
    if (messages.length === 0) return result;
    const devices = await db.select().from(pushSubscriptions);
    if (devices.length === 0) return result;
    const vapid = await vapidKeys();
    await Promise.all(
      devices.map(async (device) => {
        for (const message of messages) {
          try {
            await sender.send(
              { endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } },
              JSON.stringify(message),
              vapid,
            );
            result.sent += 1;
            await db
              .update(pushSubscriptions)
              .set({ lastSuccessAt: now() })
              .where(eq(pushSubscriptions.id, device.id));
          } catch (err) {
            result.failed += 1;
            const status = (err as { statusCode?: unknown }).statusCode;
            if (status === 404 || status === 410) {
              await db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, device.id));
              return;
            }
            // Never the error itself: web-push attaches the endpoint to it.
            const reason =
              typeof status === 'number'
                ? `status ${String(status)}`
                : String((err as { code?: unknown }).code ?? (err as Error).name);
            console.warn(`push: send to device ${String(device.id)} failed (${reason})`);
          }
        }
      }),
    );
    return result;
  }

  return {
    deliver,

    async getPublicKey(): Promise<string> {
      return (await vapidKeys()).publicKey;
    },

    async listDevices(): Promise<PushDeviceResponse[]> {
      const rows = await db.select().from(pushSubscriptions).orderBy(asc(pushSubscriptions.id));
      return rows.map(toDevice);
    },

    async subscribe(input: {
      endpoint: string;
      keys: { p256dh: string; auth: string };
      label: string;
    }): Promise<PushDeviceResponse> {
      await vapidKeys();
      // Derived outside the lock so a waiting request never holds a pool
      // connection that the derivation itself needs.
      const [anyDevice] = await db
        .select({ id: pushSubscriptions.id })
        .from(pushSubscriptions)
        .limit(1);
      const at = now();
      const existingProblems = anyDevice ? null : await collectPushCandidates(db, at);

      return db.transaction(async (tx) => {
        await lockPushLedger(tx);
        const rows = await tx.select().from(pushSubscriptions);
        const known = rows.some((row) => row.endpoint === input.endpoint);
        if (!known && rows.length >= PUSH_DEVICE_LIMIT) {
          throw new ApiError(
            409,
            `At most ${String(PUSH_DEVICE_LIMIT)} devices; remove one first`,
          );
        }
        // Turning notifications on must not announce what is already there.
        if (rows.length === 0 && existingProblems !== null) {
          await baselinePushEvents(tx, existingProblems, at);
        }
        const values = {
          endpoint: input.endpoint,
          p256dh: input.keys.p256dh,
          auth: input.keys.auth,
          label: input.label,
        };
        const [row] = await tx
          .insert(pushSubscriptions)
          .values(values)
          .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: values })
          .returning();
        return toDevice(row!);
      });
    },

    async removeDevice(id: number): Promise<void> {
      const removed = await db
        .delete(pushSubscriptions)
        .where(eq(pushSubscriptions.id, id))
        .returning({ id: pushSubscriptions.id });
      if (removed.length === 0) throw new ApiError(404, 'Not found');
    },

    async sendTest(): Promise<PushTestResponse> {
      return deliver([
        {
          title: 'Taskboard',
          body: 'Test notification',
          path: '/settings?subject=notifications',
          tag: 'taskboard-test',
        },
      ]);
    },
  };
}
