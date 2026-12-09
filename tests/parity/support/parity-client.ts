import { createMitzoStore, EventBus, type MitzoStoreState } from '@mitzo/client';
import { WIRE_CATALOG } from '@mitzo/protocol/wire-catalog';
import type { StoreApi } from 'zustand';
import { PARITY_ACCOUNT_ID, PARITY_PASSPHRASE } from './parity-server.js';

/** A server message exactly as it arrived on the wire, in arrival order. */
export type WireMessage = Record<string, unknown> & { type: string };
/** A named broadcast, as the apps' EventBus hands it to its listeners. */
export interface Broadcast {
  event: string;
  data: unknown;
}

/** Every broadcast in the wire catalog: all the apps can listen for. */
const BROADCAST_NAMES = WIRE_CATALOG.filter((entry) => entry.channel === 'events').map(
  (entry) => entry.type,
);

/**
 * A browser-like EventSource over fetch for Node: named `welcome` events, the
 * default `message` channel, `onerror` and automatic reconnection after a drop.
 * Every frame is also recorded, so scenarios can assert on the wire itself.
 */
class FetchEventSource {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;
  readyState = 0;
  private listeners = new Map<string, Array<(event: MessageEvent) => void>>();
  private abort: AbortController | null = null;
  private closed = false;

  constructor(
    readonly url: string,
    private readonly wire: WireRecorder,
    private readonly retryMs = 200,
  ) {
    wire.sources.add(this);
    void this.open();
  }

  addEventListener(type: string, listener: (event: MessageEvent) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  removeEventListener(type: string, listener: (event: MessageEvent) => void) {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((entry) => entry !== listener),
    );
  }
  close() {
    this.closed = true;
    this.readyState = 2;
    this.abort?.abort();
    this.wire.sources.delete(this);
  }
  /** A lost network: the stream ends without the client asking, for `outageMs`. */
  drop(outageMs = 0) {
    this.outageUntil = Date.now() + outageMs;
    this.abort?.abort();
  }
  private outageUntil = 0;

  private dispatch(type: string, data: string) {
    try {
      const parsed = JSON.parse(data) as Record<string, unknown>;
      this.wire.frames.push({ ...parsed, type: String(parsed.type ?? type) });
    } catch {
      this.wire.frames.push({ type: `unparsed:${type}`, data });
    }
    this.wire.notify();
    const event = { data, type } as MessageEvent;
    if (type === 'message') this.onmessage?.(event);
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  private async open() {
    while (!this.closed) {
      const abort = new AbortController();
      this.abort = abort;
      try {
        const response = await fetch(this.url, {
          headers: this.wire.headers(),
          signal: abort.signal,
        });
        if (!response.ok || !response.body) throw new Error(`SSE ${response.status}`);
        this.readyState = 1;
        this.wire.streams++;
        this.onopen?.();
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          let boundary: number;
          while ((boundary = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            let type = 'message';
            const data: string[] = [];
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) type = line.slice(6).trim();
              else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
            }
            if (data.length) this.dispatch(type, data.join('\n'));
          }
        }
        this.wire.ends.push('server ended the stream');
      } catch (error) {
        this.wire.ends.push(abort.signal.aborted ? 'dropped' : `error: ${String(error)}`);
      }
      if (this.closed) return;
      this.readyState = 0;
      this.onerror?.();
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(this.retryMs, this.outageUntil - Date.now())),
      );
    }
  }
}

interface WireRecorder {
  frames: WireMessage[];
  ends: string[];
  streams: number;
  sources: Set<FetchEventSource>;
  headers: () => Record<string, string>;
  notify: () => void;
}

export async function login(baseUrl: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ passphrase: PARITY_PASSPHRASE }),
  });
  const body = (await response.json()) as { ok?: boolean; token?: string };
  if (!response.ok || !body.token) throw new Error(`Parity login failed: ${response.status}`);
  return body.token;
}

/** In-memory Storage, as a phone browser's localStorage would hold the outbox. */
function memoryStorage(): Pick<Storage, 'getItem' | 'setItem'> {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
  };
}

/**
 * One device: the app's own @mitzo/client store over the SSE transport, as the
 * web and iOS apps use it. Scenarios act through store actions and observe the
 * store's state plus the raw wire frames the device received.
 */
export async function connectDevice(baseUrl: string, token?: string) {
  token ??= await login(baseUrl);
  const waiters = new Set<() => void>();
  const wire: WireRecorder = {
    frames: [],
    ends: [],
    streams: 0,
    sources: new Set(),
    headers: () => ({ Authorization: `Bearer ${token}` }),
    notify: () => {
      for (const wake of waiters) wake();
    },
  };
  // A slow phone: applied-event acknowledgements can be held back, so the
  // server's periodic delivery retry re-sends events the client already has.
  let ackHeldUntil = 0;
  const authorizedFetch = async (url: string, init?: RequestInit) => {
    const wait = ackHeldUntil - Date.now();
    if (wait > 0 && url.includes('/api/chat/session-event-applied'))
      await new Promise((resolve) => setTimeout(resolve, wait));
    return fetch(url.startsWith('/') ? `${baseUrl}${url}` : url, {
      ...init,
      headers: { ...(init?.headers as Record<string, string>), ...wire.headers() },
    });
  };
  const store: StoreApi<MitzoStoreState> = createMitzoStore({
    transport: { fetch: authorizedFetch },
    wsConfig: {
      buildUrl: () => {
        throw new Error('Parity devices use the SSE transport');
      },
      createWebSocket: () => {
        throw new Error('Parity devices use the SSE transport');
      },
    },
    sseConfig: {
      baseUrl,
      fetch: authorizedFetch,
      createEventSource: (url) => new FetchEventSource(url, wire) as unknown as EventSource,
      reconnectDelayMs: 100,
      outboxStorage: memoryStorage(),
    },
  });
  const unsubscribe = store.subscribe(() => wire.notify());
  const broadcasts: Broadcast[] = [];
  // Its own recorder: chat scenarios assert on `wire`, which stays chat-only.
  const broadcastStream: WireRecorder = { ...wire, frames: [], ends: [], sources: new Set() };
  let bus: EventBus | undefined;

  async function until<T>(
    find: () => T | undefined | false | null,
    what: string,
    timeoutMs = 30_000,
  ): Promise<T> {
    const found = find();
    if (found) return found;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(check);
        reject(
          new Error(
            `Timed out after ${timeoutMs} ms waiting for ${what}. Wire: ${wire.frames
              .map((m) => m.type)
              .join(', ')}. Broadcasts: ${broadcasts.map((b) => b.event).join(', ')}`,
          ),
        );
      }, timeoutMs);
      const check = () => {
        const value = find();
        if (!value) return;
        clearTimeout(timer);
        waiters.delete(check);
        resolve(value);
      };
      waiters.add(check);
    });
  }

  await until(() => store.getState().connection.status === 'connected', 'connection');

  const device = {
    store,
    wire: wire.frames,
    streamEnds: wire.ends,
    get streamCount() {
      return wire.streams;
    },
    token,
    until,
    state: () => store.getState(),
    /** Wire frames for one session, in arrival order. */
    frames: (sessionId: string) => wire.frames.filter((m) => m.sessionId === sessionId),
    wireFrame: (
      type: string,
      match: (m: WireMessage) => boolean = () => true,
      timeoutMs?: number,
    ) =>
      until(() => wire.frames.find((m) => m.type === type && match(m)), `wire ${type}`, timeoutMs),
    /** Catalogued broadcasts received since `listen()`, in arrival order. */
    broadcasts,
    /**
     * Open the broadcast stream the apps keep beside the chat stream: their
     * own EventBus over /api/events, listening for every catalogued broadcast.
     */
    async listen() {
      if (bus) return;
      bus = new EventBus(
        (url) => new FetchEventSource(url, broadcastStream) as unknown as EventSource,
      );
      for (const event of BROADCAST_NAMES)
        bus.on(event, (data) => {
          broadcasts.push({ event, data });
          wire.notify();
        });
      bus.connect(`${baseUrl}/api/events`);
      await until(() => bus?.connected, 'broadcast stream');
    },
    /** An authenticated REST call to a `@mitzo/client` route, as the apps make it. */
    fetch: authorizedFetch,
    /** Start a new chat, as the composer does. Resolves with its session id. */
    async open(prompt: string, mode: 'ask' | 'agent' | 'auto' = 'agent') {
      store.getState().newSession();
      let assigned: string | undefined;
      store.getState().sendMessage(prompt, {
        mode,
        accountId: PARITY_ACCOUNT_ID,
        model: 'claude-parity-offline',
        onSessionAssigned: (id) => (assigned = id),
      });
      return until(() => assigned, 'session assignment');
    },
    /** A follow-up message in the active chat. */
    send(prompt: string) {
      store.getState().sendMessage(prompt, {
        accountId: PARITY_ACCOUNT_ID,
        model: 'claude-parity-offline',
      });
    },
    /** The active chat's turn has ended and the store shows it idle. */
    idle: (timeoutMs?: number) =>
      until(
        () => !store.getState().messages.running && store.getState().messages.current === null,
        'idle chat',
        timeoutMs,
      ),
    pendingPermission: (timeoutMs?: number) =>
      until(() => store.getState().messages.permission, 'permission request', timeoutMs),
    /**
     * Delay this device's applied-event acknowledgements for `ms`. Keep it
     * under the client's 10 s acknowledgement timeout: past it, the client
     * treats the acknowledgement as failed and reconnects.
     */
    holdAcks: (ms: number) => {
      ackHeldUntil = Date.now() + ms;
    },
    /**
     * Cut the event stream as a lost network would, for `outageMs`; the client
     * notices and reconnects by itself, as a phone's EventSource does.
     */
    dropStream: (outageMs = 0) => {
      for (const source of wire.sources) source.drop(outageMs);
    },
    /** Show a chat on this device, as tapping it in the chat list does. */
    async select(sessionId: string) {
      await store.getState().switchSession(sessionId);
    },
    /** The rendered transcript: role and text of each message, in order. */
    transcript: () =>
      store.getState().messages.messages.map((message) => ({
        role: message.role,
        text: message.blocks.map((block) => block.content).join('\n'),
        tools: message.blocks
          .filter((block) => block.blockType === 'tool_use')
          .map((block) => ({
            toolId: (block as { toolId?: string }).toolId,
            result: (block as { toolResult?: string }).toolResult ?? null,
          })),
      })),
    close() {
      unsubscribe();
      store.getState().invalidateAuthentication();
      for (const source of wire.sources) source.close();
      bus?.disconnect();
    },
  };
  return device;
}
export type ParityDevice = Awaited<ReturnType<typeof connectDevice>>;
