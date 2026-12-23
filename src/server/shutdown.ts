import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

/** Stay under Docker's default 10s stop timeout so the process exits before SIGKILL. */
export const SHUTDOWN_TIMEOUT_MS = 8_000;

/** How often the drain looks for event streams it has to end. */
const STREAM_SWEEP_MS = 20;

type RequestListener = (req: IncomingMessage, res: ServerResponse) => void;

export interface ShutdownServer {
  close(callback?: (err?: Error) => void): unknown;
  closeAllConnections?: () => void;
  prependListener(event: 'request', listener: RequestListener): unknown;
  off(event: 'request', listener: RequestListener): unknown;
}

export interface GracefulShutdownOptions {
  server: ShutdownServer;
  timeoutMs?: number;
  /** Wake long-polls and stop background timers when the drain starts. */
  onDrainStart?: () => void | Promise<void>;
  /**
   * Resolves when background work that still needs the pool has finished.
   * Asked again before every exit: a late request can start new work.
   */
  waitForBackground?: () => Promise<void>;
  closePool: () => Promise<void>;
  exit?: (code: number) => void;
  listenSignals?: boolean;
}

export interface GracefulShutdownHandle {
  shutdown: () => void;
  dispose: () => void;
}

function closeListeningServer(server: ShutdownServer): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => {
      if (err) reject(err);
      else resolve();
    });
    // `close` still waits for a connection that never sent a request (a proxy's
    // spare dial), so drop whatever is left: no request is in flight here.
    server.closeAllConnections?.();
  });
}

/** A subscription that only the client ends, such as `GET /mcp`. */
function isEventStream(req: IncomingMessage): boolean {
  return req.method === 'GET' && (req.headers.accept?.includes('text/event-stream') ?? false);
}

/**
 * The reverse proxy keeps routing to this container until it dies, so the
 * listener stays open through the drain: it closes only once nothing is in
 * flight, immediately before the process exits.
 */
export function installGracefulShutdown(options: GracefulShutdownOptions): GracefulShutdownHandle {
  const timeoutMs = options.timeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const listenSignals = options.listenSignals ?? true;

  let draining = false;
  let exited = false;
  let drainStarted = false;
  let checking = false;
  let requestCount = 0;
  let closing = false;
  let timeout: NodeJS.Timeout | undefined;
  let streamSweep: NodeJS.Timeout | undefined;
  const inFlight = new Map<ServerResponse, IncomingMessage>();
  const bySocket = new WeakMap<Socket, Set<ServerResponse>>();

  const clearTimers = () => {
    if (timeout !== undefined) clearTimeout(timeout);
    if (streamSweep !== undefined) clearInterval(streamSweep);
  };

  const finish = (code: number) => {
    if (exited) return;
    exited = true;
    clearTimers();
    exit(code);
  };

  const forceStop = () => {
    options.server.closeAllConnections?.();
    finish(1);
  };

  const closeAndExit = async () => {
    closing = true;
    try {
      await closeListeningServer(options.server);
      if (exited) return;
      await options.closePool();
      finish(0);
    } catch {
      forceStop();
    }
  };

  const exitIfIdle = async () => {
    if (exited || closing || checking || !drainStarted || inFlight.size > 0) return;
    checking = true;
    const seen = requestCount;
    try {
      await options.waitForBackground?.();
    } catch {
      forceStop();
      return;
    }
    checking = false;
    if (exited) return;
    // A request that came in while waiting may have started more work.
    if (inFlight.size > 0 || requestCount !== seen) checkIdleSoon();
    else await closeAndExit();
  };

  // Two turns of the event loop, so a request that has already reached the
  // socket is read and counted before the listener closes.
  const checkIdleSoon = () => {
    setImmediate(() => setImmediate(() => void exitIfIdle()));
  };

  const settle = (res: ServerResponse) => {
    if (inFlight.delete(res) && draining) checkIdleSoon();
  };

  // A pipelined response that is still queued never emits `close` when its
  // connection drops, so the socket has to release it.
  const responsesOn = (socket: Socket): Set<ServerResponse> => {
    let responses = bySocket.get(socket);
    if (responses === undefined) {
      const created = new Set<ServerResponse>();
      socket.once('close', () => {
        for (const res of created) settle(res);
        created.clear();
      });
      bySocket.set(socket, created);
      responses = created;
    }
    return responses;
  };

  const track: RequestListener = (req, res) => {
    requestCount += 1;
    inFlight.set(res, req);
    const responses = responsesOn(req.socket);
    responses.add(res);
    // The proxy must not pool a connection to a server that is about to exit.
    if (draining) res.shouldKeepAlive = false;
    res.once('close', () => {
      responses.delete(res);
      settle(res);
    });
  };
  // Prepended: the app's own listener may write the headers synchronously.
  options.server.prependListener('request', track);

  const endEventStreams = () => {
    for (const [res, req] of inFlight) {
      // Only once the headers are out: cutting it earlier reads as a 502.
      if (isEventStream(req) && res.headersSent && !res.writableEnded) res.end();
    }
  };

  const drain = async () => {
    timeout = setTimeout(forceStop, timeoutMs);
    streamSweep = setInterval(endEventStreams, STREAM_SWEEP_MS);
    for (const res of inFlight.keys()) {
      if (!res.headersSent) res.shouldKeepAlive = false;
    }
    try {
      await options.onDrainStart?.();
      drainStarted = true;
      endEventStreams();
      checkIdleSoon();
    } catch {
      forceStop();
    }
  };

  const shutdown = () => {
    if (exited) return;
    if (draining) {
      forceStop();
      return;
    }
    draining = true;
    void drain();
  };

  const onSignal = () => {
    shutdown();
  };

  if (listenSignals) {
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
  }

  return {
    shutdown,
    dispose: () => {
      if (listenSignals) {
        process.off('SIGTERM', onSignal);
        process.off('SIGINT', onSignal);
      }
      clearTimers();
      options.server.off('request', track);
    },
  };
}
