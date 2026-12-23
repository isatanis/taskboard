/** Stay under Docker's default 10s stop timeout so the process exits before SIGKILL. */
export const SHUTDOWN_TIMEOUT_MS = 8_000;

export interface ShutdownServer {
  close(callback?: (err?: Error) => void): unknown;
  closeIdleConnections?: () => void;
  closeAllConnections?: () => void;
}

export interface GracefulShutdownOptions {
  server: ShutdownServer;
  timeoutMs?: number;
  /** Wake long-polls and stop background timers before draining requests. */
  onStopAccepting?: () => void | Promise<void>;
  /** Resolves when background work that still needs the pool has finished. */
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
    server.closeIdleConnections?.();
  });
}

export function installGracefulShutdown(options: GracefulShutdownOptions): GracefulShutdownHandle {
  const timeoutMs = options.timeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const listenSignals = options.listenSignals ?? true;

  let draining = false;
  let exited = false;
  let timeout: NodeJS.Timeout | undefined;
  let idleCloser: NodeJS.Timeout | undefined;

  const finish = (code: number) => {
    if (exited) return;
    exited = true;
    if (timeout !== undefined) clearTimeout(timeout);
    if (idleCloser !== undefined) clearInterval(idleCloser);
    exit(code);
  };

  const forceStop = () => {
    options.server.closeAllConnections?.();
    finish(1);
  };

  const drain = async () => {
    timeout = setTimeout(forceStop, timeoutMs);
    idleCloser = setInterval(() => {
      options.server.closeIdleConnections?.();
    }, 50);
    idleCloser.unref();
    try {
      const closed = closeListeningServer(options.server);
      await options.onStopAccepting?.();
      if (exited) return;
      await Promise.all([closed, options.waitForBackground?.() ?? Promise.resolve()]);
      if (exited) return;
      await options.closePool();
      finish(0);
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
      if (timeout !== undefined) clearTimeout(timeout);
      if (idleCloser !== undefined) clearInterval(idleCloser);
    },
  };
}
