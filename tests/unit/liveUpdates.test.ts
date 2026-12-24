import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startLiveUpdates } from '../../src/web/lib/liveUpdates.js';

type Handler = ((event: Event) => void) | null;
type MessageHandler = ((event: MessageEvent) => void) | null;

class FakeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static instances: FakeEventSource[] = [];

  readonly url: string;
  readyState = FakeEventSource.CONNECTING;
  onopen: Handler = null;
  onmessage: MessageHandler = null;
  onerror: Handler = null;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  close(): void {
    this.readyState = FakeEventSource.CLOSED;
  }

  open(): void {
    this.readyState = FakeEventSource.OPEN;
    this.onopen?.(new Event('open'));
  }

  fail(readyState: number): void {
    this.readyState = readyState;
    this.onerror?.(new Event('error'));
  }
}

type Listener = (event: Event) => void;

function listenerMap() {
  const listeners = new Map<string, Set<Listener>>();
  return {
    add(type: string, listener: Listener) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    remove(type: string, listener: Listener) {
      listeners.get(type)?.delete(listener);
    },
    emit(type: string) {
      for (const listener of listeners.get(type) ?? []) listener(new Event(type));
    },
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

let stop: (() => void) | undefined;
let documentHidden = false;
let documentListeners: ReturnType<typeof listenerMap>;
let assignLogin: ReturnType<typeof vi.fn>;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  FakeEventSource.instances = [];
  documentHidden = false;
  documentListeners = listenerMap();
  assignLogin = vi.fn();
  fetchMock = vi.fn(async () => jsonResponse(200, { email: 'owner@example.com' }));

  const windowListeners = listenerMap();
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('document', {
    get hidden() {
      return documentHidden;
    },
    cookie: '',
    addEventListener: (type: string, listener: Listener) => documentListeners.add(type, listener),
    removeEventListener: (type: string, listener: Listener) =>
      documentListeners.remove(type, listener),
  });
  vi.stubGlobal('window', {
    setTimeout: (handler: TimerHandler, timeout?: number) => setTimeout(handler, timeout),
    clearTimeout: (id: number) => clearTimeout(id),
    addEventListener: (type: string, listener: Listener) => windowListeners.add(type, listener),
    removeEventListener: (type: string, listener: Listener) => windowListeners.remove(type, listener),
    dispatchEvent: (event: Event) => {
      windowListeners.emit(event.type);
      return true;
    },
    location: { assign: assignLogin },
  });
});

afterEach(() => {
  stop?.();
  stop = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function waitForSessionCheck(): Promise<void> {
  await vi.waitFor(() => {
    expect(fetchMock).toHaveBeenCalled();
  });
  await Promise.resolve();
  await Promise.resolve();
}

describe('startLiveUpdates reconnect', () => {
  it('reopens the stream after an HTTP error leaves EventSource CLOSED', async () => {
    stop = startLiveUpdates();
    expect(FakeEventSource.instances).toHaveLength(1);
    FakeEventSource.instances[0]!.open();

    FakeEventSource.instances[0]!.fail(FakeEventSource.CLOSED);
    await waitForSessionCheck();
    expect(FakeEventSource.instances).toHaveLength(1);

    await vi.waitFor(() => {
      expect(FakeEventSource.instances).toHaveLength(2);
    });
    expect(FakeEventSource.instances[1]!.url).toBe('/api/v1/events');
    expect(assignLogin).not.toHaveBeenCalled();
  });

  it('leaves a CONNECTING stream alone so the browser can retry', async () => {
    stop = startLiveUpdates();
    FakeEventSource.instances[0]!.open();

    FakeEventSource.instances[0]!.fail(FakeEventSource.CONNECTING);
    await waitForSessionCheck();
    await new Promise((resolve) => setTimeout(resolve, 700));

    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.instances[0]!.readyState).toBe(FakeEventSource.CONNECTING);
  });

  it('does not reopen after the session is gone', async () => {
    fetchMock.mockResolvedValue(jsonResponse(401, { error: 'Unauthorized' }));
    stop = startLiveUpdates();
    FakeEventSource.instances[0]!.open();

    FakeEventSource.instances[0]!.fail(FakeEventSource.CLOSED);
    await vi.waitFor(() => {
      expect(assignLogin).toHaveBeenCalledWith('/login');
    });
    await new Promise((resolve) => setTimeout(resolve, 700));

    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('cancels a pending reopen when the tab is hidden', async () => {
    stop = startLiveUpdates();
    FakeEventSource.instances[0]!.open();

    FakeEventSource.instances[0]!.fail(FakeEventSource.CLOSED);
    await waitForSessionCheck();

    documentHidden = true;
    documentListeners.emit('visibilitychange');
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(FakeEventSource.instances).toHaveLength(1);

    documentHidden = false;
    documentListeners.emit('visibilitychange');
    expect(FakeEventSource.instances).toHaveLength(2);
  });
});
