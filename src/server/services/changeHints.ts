import { Client, type Pool } from 'pg';
import type { Db } from '../db/client.js';

/** Postgres NOTIFY channel. Payload is empty: listeners only learn that something committed. */
export const CHANGE_CHANNEL = 'taskboard_changes';

const hubs = new Set<ChangeHub>();

export interface ChangeHub {
  subscribe(listener: () => void): () => void;
  ensureListening(): Promise<void>;
  stop(): Promise<void>;
}

export function connectionStringFromDb(db: Db): string | null {
  const pool = (db as Db & { $client?: Pool }).$client;
  const value = pool?.options?.connectionString;
  return typeof value === 'string' && value !== '' ? value : null;
}

export function createChangeHub(connectionString: string | null): ChangeHub {
  const listeners = new Set<() => void>();
  let client: Client | null = null;
  let starting: Promise<void> | null = null;
  let stopped = false;
  let reconnectTimer: NodeJS.Timeout | undefined;

  const fanout = () => {
    for (const listener of listeners) listener();
  };

  const detach = (current: Client) => {
    current.removeAllListeners('notification');
    current.removeAllListeners('error');
    current.removeAllListeners('end');
  };

  const disconnect = async () => {
    const current = client;
    client = null;
    if (!current) return;
    detach(current);
    await current.end().catch(() => undefined);
  };

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer !== undefined || listeners.size === 0) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void ensureListening().then(() => {
        // Hints during the gap are gone; one catch-up is enough.
        if (!stopped && listeners.size > 0) fanout();
      });
    }, 250);
  };

  const ensureListening = async (): Promise<void> => {
    if (stopped || connectionString === null || client !== null) return;
    if (starting !== null) {
      await starting;
      return;
    }
    starting = (async () => {
      const next = new Client({ connectionString });
      next.on('notification', (message) => {
        if (message.channel === CHANGE_CHANNEL) fanout();
      });
      next.on('error', () => {
        if (client === next) {
          client = null;
          detach(next);
          void next.end().catch(() => undefined);
          scheduleReconnect();
        }
      });
      next.on('end', () => {
        if (client === next) {
          client = null;
          detach(next);
          scheduleReconnect();
        }
      });
      try {
        await next.connect();
        await next.query(`LISTEN ${CHANGE_CHANNEL}`);
        if (stopped || listeners.size === 0) {
          detach(next);
          await next.end().catch(() => undefined);
          return;
        }
        client = next;
      } catch {
        detach(next);
        await next.end().catch(() => undefined);
        scheduleReconnect();
      }
    })();
    try {
      await starting;
    } finally {
      starting = null;
    }
  };

  const stop = async (): Promise<void> => {
    stopped = true;
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    listeners.clear();
    await disconnect();
    hubs.delete(hub);
  };

  const hub: ChangeHub = {
    subscribe(listener) {
      listeners.add(listener);
      void ensureListening();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && !stopped) {
          if (reconnectTimer !== undefined) {
            clearTimeout(reconnectTimer);
            reconnectTimer = undefined;
          }
          void disconnect();
        }
      };
    },
    ensureListening,
    stop,
  };
  hubs.add(hub);
  return hub;
}

export async function stopAllChangeHubs(): Promise<void> {
  await Promise.all([...hubs].map((hub) => hub.stop()));
}
