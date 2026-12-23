import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SseConnection } from '../sse-connection.js';
import type { SseConnectionConfig } from '../sse-connection.js';

// ─── Mock EventSource ──────────────────────────────────────────────────────

type ESListener = (e: MessageEvent) => void;

class MockEventSource {
  static instances: MockEventSource[] = [];

  url: string;
  readyState = 0; // CONNECTING
  private listeners = new Map<string, ESListener[]>();
  onerror: (() => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: ESListener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: ESListener): void {
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(
      type,
      list.filter((l) => l !== listener),
    );
  }

  close(): void {
    this.readyState = 2; // CLOSED
  }

  // ─── Test helpers ────────────────────────────────────────────────────────

  /** Simulate the server sending an SSE event.
   *  Named events (welcome) go to addEventListener listeners.
   *  All others go to onmessage (matching server behavior). */
  _emit(type: string, data: Record<string, unknown>): void {
    const event = new MessageEvent(type, { data: JSON.stringify(data) });
    if (type === 'welcome') {
      for (const listener of this.listeners.get(type) ?? []) {
        listener(event);
      }
    } else {
      this.onmessage?.(event);
    }
  }

  _triggerError(): void {
    this.onerror?.();
  }
}

// ─── Helpers ───────────────────────────────────────────────────────────────

function createConfig(overrides?: Partial<SseConnectionConfig>): SseConnectionConfig {
  return {
    baseUrl: 'https://localhost:3100',
    fetch: vi.fn().mockResolvedValue({ ok: true }),
    createEventSource: (url: string) => new MockEventSource(url) as unknown as EventSource,
    ...overrides,
  };
}

function lastES(): MockEventSource {
  return MockEventSource.instances[MockEventSource.instances.length - 1];
}

// ─── Tests ─────────────────────────────────────────────────────────────────

describe('SseConnection', () => {
  beforeEach(() => {
    MockEventSource.instances = [];
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('orders suspend and foreground replay revisions across overlapping HTTP requests', async () => {
    const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    vi.stubGlobal('document', doc);
    vi.stubGlobal('addEventListener', vi.fn());
    vi.stubGlobal('removeEventListener', vi.fn());
    let finishSuspend!: (response: Response) => void;
    const fetch = vi.fn((url: string, _init?: RequestInit) =>
      url.endsWith('/suspend')
        ? new Promise<Response>((resolve) => {
            finishSuspend = resolve;
          })
        : Promise.resolve({ ok: true } as Response),
    );
    const conn = new SseConnection(createConfig({ fetch }));
    try {
      conn.trackSeq('ordered-session', 12);
      conn.connect();
      const es = lastES();
      es._emit('welcome', { connectionId: 'ordered-conn' });
      await vi.advanceTimersByTimeAsync(0);
      Object.assign(doc, { visibilityState: 'hidden' });
      doc.dispatchEvent(new Event('visibilitychange'));
      const suspension = JSON.parse(
        String(fetch.mock.calls.find(([url]) => url.endsWith('/suspend'))![1]!.body),
      );
      Object.assign(doc, { visibilityState: 'visible' });
      doc.dispatchEvent(new Event('visibilitychange'));
      const probe = fetch.mock.calls.find(([url]) => url.endsWith('/probe'))!;
      es._emit('message', { type: '_probe', nonce: JSON.parse(String(probe[1]!.body)).nonce });
      await vi.advanceTimersByTimeAsync(0);
      const replay = JSON.parse(
        String(fetch.mock.calls.filter(([url]) => url.endsWith('/reconnect')).at(-1)![1]!.body),
      );
      expect(suspension.lifecycleRevision).toBeGreaterThan(0);
      expect(replay.lifecycleRevision).toBeGreaterThan(suspension.lifecycleRevision);
      finishSuspend({ ok: true } as Response);
      await vi.advanceTimersByTimeAsync(0);
      expect(conn.isConnected()).toBe(true);
      expect(MockEventSource.instances).toHaveLength(1);
    } finally {
      conn.disconnect();
      vi.unstubAllGlobals();
    }
  });
  it('carries its original connection across forced replacements, including an unacknowledged replay', async () => {
    const fetch = vi.fn((url: string, _init?: RequestInit) =>
      url.endsWith('/reconnect')
        ? new Promise<Response>(() => {})
        : Promise.resolve({ ok: true } as Response),
    );
    const beacon = vi.fn();
    vi.stubGlobal('navigator', { sendBeacon: beacon });
    const conn = new SseConnection(createConfig({ fetch, suspendUrl: '/suspend' }));
    try {
      conn.connect();
      lastES()._emit('welcome', { connectionId: 'origin-stream' });
      conn.trackSeq('session', 12);
      conn.checkAndReconnect(true);
      lastES()._emit('welcome', { connectionId: 'unacknowledged-stream' });
      conn.sendSuspend();
      expect(beacon).toHaveBeenCalledOnce();
      const hint = JSON.parse(await (beacon.mock.calls[0][1] as Blob).text());
      expect(hint.replacesConnectionId).toBe('origin-stream');
      conn.checkAndReconnect(true);
      lastES()._emit('welcome', { connectionId: 'successor-stream' });
      const replays = fetch.mock.calls.filter(([url]) => url.endsWith('/reconnect'));
      expect(replays).toHaveLength(2);
      for (const replay of replays)
        expect(JSON.parse(String(replay[1]!.body)).replacesConnectionId).toBe('origin-stream');
    } finally {
      conn.disconnect();
      vi.unstubAllGlobals();
    }
  });
  it.each(['welcome', 'probe'] as const)(
    'wakes an exact saved send on verified %s before replay is ready',
    async (source) => {
      const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
      vi.stubGlobal('document', doc);
      vi.stubGlobal('addEventListener', vi.fn());
      vi.stubGlobal('removeEventListener', vi.fn());
      let recovered = false;
      const fetch = vi.fn(async (url: string, _init?: RequestInit) => {
        if (url.endsWith('/send')) {
          if (!recovered) throw new Error('offline');
          return {
            ok: true,
            status: 202,
            json: async () => ({ accepted: true, clientMsgId: 'wake-one', sessionId: 's1' }),
          } as Response;
        }
        if (url.endsWith('/reconnect')) return new Promise<Response>(() => {});
        return { ok: true } as Response;
      });
      const conn = new SseConnection(createConfig({ fetch }));
      try {
        conn.onMessage(vi.fn());
        conn.connect();
        const es = lastES();
        if (source === 'probe') es._emit('welcome', { connectionId: 'conn-1' });
        conn.trackSeq('s1', 5);
        conn.send({
          type: 'send',
          sessionId: 's1',
          clientMsgId: 'wake-one',
          prompt: 'keep working',
        });
        await vi.advanceTimersByTimeAsync(source === 'probe' ? 10_000 : 0);
        const before = fetch.mock.calls.filter(([url]) => url.endsWith('/send'));
        recovered = true;
        if (source === 'welcome') es._emit('welcome', { connectionId: 'conn-1' });
        else {
          const probeCall = fetch.mock.calls.find(([url]) => url.endsWith('/probe'))!;
          es._emit('message', { type: '_probe', nonce: 'not-current' });
          await vi.advanceTimersByTimeAsync(0);
          expect(fetch.mock.calls.filter(([url]) => url.endsWith('/send'))).toHaveLength(
            before.length,
          );
          es._emit('message', {
            type: '_probe',
            nonce: JSON.parse(probeCall[1]!.body as string).nonce,
          });
        }
        await vi.advanceTimersByTimeAsync(0);
        const sends = fetch.mock.calls.filter(([url]) => url.endsWith('/send'));
        expect(sends).toHaveLength(before.length + 1);
        expect(sends.at(-1)![1]!.body).toBe(sends[0][1]!.body);
        if (source === 'welcome') expect(conn.isConnected()).toBe(false);
      } finally {
        conn.disconnect();
        vi.unstubAllGlobals();
      }
    },
  );

  it.each(['reconnected', 'session_resumed'])(
    'distinguishes sequenced live takeovers from replay ending with %s',
    async (completion) => {
      const fetch = vi.fn().mockResolvedValue({ ok: true } as Response);
      const conn = new SseConnection(createConfig({ fetch }));
      const received: Record<string, unknown>[] = [];
      conn.onMessage((message) => {
        received.push(message);
        return true;
      });
      try {
        conn.connect();
        const first = lastES();
        first._emit('welcome', { connectionId: 'conn-1' });
        first._emit('message', {
          type: 'session_takeover',
          sessionId: 's1',
          seq: 5,
          replayed: true,
        });
        expect(received.at(-1)).toMatchObject({ type: 'session_takeover', replayed: false });
        conn.checkAndReconnect(true);
        const second = lastES();
        second._emit('welcome', { connectionId: 'conn-2' });
        await Promise.resolve();
        await Promise.resolve();
        second._emit('message', {
          type: 'session_takeover',
          sessionId: 's1',
          seq: 6,
          replayed: false,
        });
        expect(received.at(-1)).toMatchObject({ type: 'session_takeover', replayed: true });
        second._emit('message', { type: 'session_takeover', sessionId: 's1' });
        expect(received.at(-1)).toMatchObject({ type: 'session_takeover', replayed: false });
        second._emit('message', {
          type: completion,
          sessionId: 's1',
          sessions: [{ sessionId: 's1' }],
        });
        second._emit('message', { type: 'session_takeover', sessionId: 's1', seq: 7 });
        expect(received.at(-1)).toMatchObject({ type: 'session_takeover', replayed: false });
        expect(conn.getLastSeq('s1')).toBe(7);
      } finally {
        conn.disconnect();
      }
    },
  );

  it('retains replay classification through chained buffering and acknowledges the applied cursor', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ applied: true }));
    const conn = new SseConnection(createConfig({ fetch }));
    const received: Record<string, unknown>[] = [];
    conn.onMessage((message) => {
      received.push(message);
      return true;
    });
    try {
      conn.connect();
      const first = lastES();
      first._emit('welcome', { connectionId: 'conn-1' });
      conn.trackSeq('s1', 5);
      conn.checkAndReconnect(true);
      const second = lastES();
      second._emit('welcome', { connectionId: 'conn-2' });
      await Promise.resolve();
      await Promise.resolve();
      second._emit('message', {
        type: 'session_takeover',
        sessionId: 's1',
        seq: 6,
        prevSessionSeq: 5,
      });
      expect(received.filter((message) => message.type === 'session_takeover')).toHaveLength(0);
      second._emit('message', { type: 'session_switched', sessionId: 's1' });
      expect(received.filter((message) => message.type === 'session_takeover')).toHaveLength(0);
      expect(conn.getLastSeq('s1')).toBe(5);
      second._emit('message', {
        type: 'session_takeover',
        sessionId: 's1',
        seq: 7,
        prevSessionSeq: 6,
      });
      expect(received.filter((message) => message.type === 'session_takeover')).toHaveLength(0);

      second._emit('message', {
        type: 'session_reconnect_snapshot',
        sessionId: 's1',
        cursor: 5,
        offerId: 'snapshot',
      });
      conn.acknowledgeReconnectSnapshot('s1', 5, 'snapshot');
      await vi.waitFor(() => expect(conn.getLastSeq('s1')).toBe(7));
      expect(received.at(-1)).toMatchObject({ type: 'session_takeover', replayed: true });
      await vi.waitFor(() =>
        expect(
          fetch.mock.calls.some(
            ([, init]) =>
              JSON.parse(String(init?.body)).type === 'session_event_applied' &&
              JSON.parse(String(init?.body)).seq === 7,
          ),
        ).toBe(true),
      );
      second._emit('message', {
        type: 'session_takeover',
        sessionId: 's1',
        seq: 8,
        prevSessionSeq: 7,
      });
      expect(received.at(-1)).toMatchObject({ type: 'session_takeover', replayed: false });
      expect(conn.getLastSeq('s1')).toBe(8);
    } finally {
      conn.disconnect();
    }
  });

  it('keeps an unacknowledged snapshot timeout after session resumed', () => {
    const conn = new SseConnection(createConfig());
    conn.onMessage(() => true);
    conn.connect();
    const es = lastES();
    es._emit('welcome', { connectionId: 'conn-1' });
    const resync = vi.spyOn(conn, 'checkAndReconnect').mockImplementation(() => {});
    try {
      es._emit('message', {
        type: 'session_reconnect_snapshot',
        sessionId: 's1',
        cursor: 5,
        offerId: 'snapshot',
      });
      es._emit('message', { type: 'session_resumed', sessionId: 's1' });
      expect(resync).not.toHaveBeenCalled();
      vi.advanceTimersByTime(30_001);
      expect(resync).toHaveBeenCalledWith(true, 'delivery_resync');
      expect(conn.getLastSeq('s1')).toBe(0);
    } finally {
      conn.disconnect();
    }
  });

  it('reconnects when the applied snapshot POST loses its response after server acceptance', async () => {
    const fetch = vi.fn().mockRejectedValue(new Error('response lost'));
    const conn = new SseConnection(createConfig({ fetch }));
    conn.onMessage((message) => {
      if (message.type === 'session_reconnect_snapshot')
        conn.acknowledgeReconnectSnapshot('sess-1', 5, 'offer-1');
      return true;
    });
    conn.connect();
    const first = lastES();
    first._emit('welcome', { type: 'welcome', connectionId: 'conn-1' });
    first._emit('message', {
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 5,
      offerId: 'offer-1',
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    await vi.waitFor(() => expect(lastES()).not.toBe(first));
    expect(conn.getLastSeq('sess-1')).toBe(0);
  });

  it.each(['snapshot', 'event'])(
    'recovers a new connection while an old %s ACK never settles',
    async (kind) => {
      let resolveOld!: (value: Response) => void;
      const fetch = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.headers as Record<string, string>)?.['X-Connection-ID'] === 'conn-1')
          return new Promise<Response>((resolve) => {
            resolveOld = resolve;
          });
        return Promise.resolve(Response.json({ applied: true }));
      });
      const conn = new SseConnection(createConfig({ fetch }));
      conn.onMessage((message) => {
        if (message.type === 'session_reconnect_snapshot')
          conn.acknowledgeReconnectSnapshot(
            'sess-1',
            message.cursor as number,
            message.offerId as string,
          );
        return true;
      });
      conn.connect();
      lastES()._emit('welcome', { type: 'welcome', connectionId: 'conn-1' });
      if (kind === 'snapshot')
        lastES()._emit('message', {
          type: 'session_reconnect_snapshot',
          sessionId: 'sess-1',
          cursor: 5,
          offerId: 'old',
        });
      else conn.commitTranscriptCursor('sess-1', 5);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
      // Queue a second ACK behind the stuck request; it must not run after transport replacement.
      conn.commitTranscriptCursor('other-session', 3);
      conn.checkAndReconnect(true);
      lastES()._emit('welcome', { type: 'welcome', connectionId: 'conn-2' });
      await Promise.resolve();
      await Promise.resolve();
      lastES()._emit('message', {
        type: 'session_reconnect_snapshot',
        sessionId: 'sess-1',
        cursor: 7,
        offerId: 'new',
      });
      lastES()._emit('message', {
        type: 'block_delta',
        sessionId: 'sess-1',
        seq: 8,
        prevSessionSeq: 7,
        delta: 'new',
      });
      await vi.waitFor(() => expect(conn.getLastSeq('sess-1')).toBe(8));
      resolveOld(Response.json({ applied: true }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(
        fetch.mock.calls.filter(
          ([, init]) => (init?.headers as Record<string, string>)?.['X-Connection-ID'] === 'conn-1',
        ),
      ).toHaveLength(1);
      expect(conn.getLastSeq('sess-1')).toBe(8);
      conn.disconnect();
    },
  );

  it('reconnects after an applied event ACK stalls and releases the next connection', async () => {
    let stalledSignal: AbortSignal | undefined;
    const fetch = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
      if (
        String(url).endsWith('/session-event-applied') &&
        (init?.headers as Record<string, string>)?.['X-Connection-ID'] === 'conn-1'
      ) {
        stalledSignal = init?.signal ?? undefined;
        return new Promise<Response>(() => {});
      }
      return Promise.resolve(Response.json({ applied: true }));
    });
    const conn = new SseConnection(createConfig({ fetch }));
    conn.connect();
    const first = lastES();
    first._emit('welcome', { type: 'welcome', connectionId: 'conn-1' });
    conn.commitTranscriptCursor('sess-1', 5);
    await vi.waitFor(() => expect(stalledSignal).toBeDefined());

    await vi.advanceTimersByTimeAsync(10_000);
    expect(stalledSignal?.aborted).toBe(true);
    expect(lastES()).not.toBe(first);
    lastES()._emit('welcome', { type: 'welcome', connectionId: 'conn-2' });
    await vi.waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/chat/reconnect'),
        expect.objectContaining({
          headers: expect.objectContaining({ 'X-Connection-ID': 'conn-2' }),
        }),
      ),
    );
    conn.commitTranscriptCursor('sess-1', 6);
    await vi.waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        expect.stringContaining('/session-event-applied'),
        expect.objectContaining({
          headers: expect.objectContaining({ 'X-Connection-ID': 'conn-2' }),
        }),
      ),
    );
    conn.disconnect();
  });

  it.each(['request', 'response body'] as const)(
    'recovers a negotiated batch with a stalled %s',
    async (stall) => {
      let signal: AbortSignal | undefined;
      const fetch = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
        signal = init?.signal ?? undefined;
        return stall === 'request'
          ? new Promise<Response>(() => {})
          : Promise.resolve({ ok: true, json: () => new Promise(() => {}) } as unknown as Response);
      });
      const conn = new SseConnection(createConfig({ fetch }));
      conn.onMessage(() => true);
      try {
        conn.connect();
        const es = lastES();
        es._emit('welcome', { connectionId: 'conn-1', eventAckBatchSize: 50 });
        es._emit('message', {
          type: 'block_delta',
          sessionId: 's',
          seq: 1,
          prevSessionSeq: 0,
          delta: 'text',
        });
        await vi.waitFor(() => expect(signal).toBeDefined());
        await vi.advanceTimersByTimeAsync(10_000);
        expect(signal?.aborted).toBe(true);
        expect(lastES()).not.toBe(es);
        expect(conn.getLastSeq('s')).toBe(1);
      } finally {
        conn.disconnect();
      }
    },
  );

  it('negotiates bounded event ACK batches and reconnects after a rejected prefix', async () => {
    const fetch = vi.fn().mockImplementation(async () => Response.json({ applied: true }));
    const conn = new SseConnection(createConfig({ fetch }));
    conn.onMessage(() => true);
    try {
      conn.connect();
      const es = lastES();
      es._emit('welcome', { connectionId: 'conn-1', eventAckBatchSize: 50 });
      conn.trackSeq('sess-1', 0);
      for (let seq = 1; seq <= 100; seq++)
        es._emit('message', {
          type: 'block_delta',
          sessionId: 'sess-1',
          seq,
          prevSessionSeq: seq - 1,
          delta: 'text',
        });
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
      expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).seqs)).toEqual([
        Array.from({ length: 50 }, (_, i) => i + 1),
        Array.from({ length: 50 }, (_, i) => i + 51),
      ]);
      fetch.mockResolvedValueOnce(Response.json({ applied: false }));
      es._emit('message', {
        type: 'block_delta',
        sessionId: 'sess-1',
        seq: 101,
        prevSessionSeq: 100,
        delta: 'more',
      });
      await vi.waitFor(() => expect(lastES()).not.toBe(es));
      expect(conn.getLastSeq('sess-1')).toBe(101);
    } finally {
      conn.disconnect();
    }
  });

  it('confirms reconnect snapshots without waiting for a stalled event ACK', async () => {
    let resolveEventAck!: (response: Response) => void;
    const fetch = vi.fn((url: RequestInfo | URL) => {
      if (String(url).endsWith('/session-event-applied'))
        return new Promise<Response>((resolve) => {
          resolveEventAck = resolve;
        });
      return Promise.resolve(Response.json({ applied: true }));
    });
    const conn = new SseConnection(createConfig({ fetch }));
    const listener = vi.fn(() => true);
    conn.onMessage(listener);
    try {
      conn.connect();
      const es = lastES();
      es._emit('welcome', { connectionId: 'conn-1' });
      conn.commitTranscriptCursor('other-session', 3);
      await vi.waitFor(() => expect(resolveEventAck).toBeDefined());
      es._emit('message', {
        type: 'session_reconnect_snapshot',
        sessionId: 'sess-1',
        cursor: 5,
        offerId: 'offer-1',
      });
      es._emit('message', {
        type: 'block_delta',
        sessionId: 'sess-1',
        seq: 6,
        prevSessionSeq: 5,
        delta: 'live',
      });
      expect(listener).not.toHaveBeenCalledWith(expect.objectContaining({ seq: 6 }));
      conn.acknowledgeReconnectSnapshot('sess-1', 5, 'offer-1');
      await vi.waitFor(() =>
        expect(fetch).toHaveBeenCalledWith(
          expect.stringContaining('/reconnect-snapshot-applied'),
          expect.anything(),
        ),
      );
      await vi.waitFor(() => expect(conn.getLastSeq('sess-1')).toBe(6));
      expect(listener).toHaveBeenCalledWith(expect.objectContaining({ seq: 6, delta: 'live' }));
      resolveEventAck(Response.json({ applied: true }));
    } finally {
      conn.disconnect();
    }
  });

  it('drains buffered events only after the applied snapshot POST confirms the offer', async () => {
    let resolveAck!: (value: Response) => void;
    const fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveAck = resolve;
        }),
    );
    const conn = new SseConnection(createConfig({ fetch }));
    const listener = vi.fn((message: Record<string, unknown>) => {
      if (message.type === 'session_reconnect_snapshot')
        conn.acknowledgeReconnectSnapshot('sess-1', 5, 'offer-1');
      return true;
    });
    conn.onMessage(listener);
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', connectionId: 'conn-1' });
    lastES()._emit('message', {
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 5,
      offerId: 'offer-1',
    });
    lastES()._emit('message', {
      type: 'block_delta',
      sessionId: 'sess-1',
      seq: 6,
      prevSessionSeq: 5,
    });
    expect(conn.getLastSeq('sess-1')).toBe(0);
    expect(listener.mock.calls.filter(([message]) => message.type === 'block_delta')).toHaveLength(
      0,
    );
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    resolveAck(new Response(JSON.stringify({ applied: true }), { status: 200 }));
    await vi.waitFor(() => expect(conn.getLastSeq('sess-1')).toBe(6));
    expect(listener.mock.calls.filter(([message]) => message.type === 'block_delta')).toHaveLength(
      1,
    );
  });

  it('does not start a persisted outbox when invalidated before connect', async () => {
    const fetch = vi.fn();
    const key = 'mitzo-send-outbox:https://localhost:3100/api/chat/send';
    const storage = {
      getItem: vi.fn((requested: string) =>
        requested === key
          ? JSON.stringify([
              {
                scope: 1,
                body: { type: 'send', clientMsgId: 'queued-1', prompt: 'do not replay' },
              },
            ])
          : null,
      ),
      setItem: vi.fn(),
    };
    const conn = new SseConnection(createConfig({ fetch, outboxStorage: storage }));

    conn.invalidateAuthentication();
    conn.connect();
    await Promise.resolve();

    expect(MockEventSource.instances).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('preserves persisted prompts while startup waits for authentication', async () => {
    const prompt = {
      type: 'send',
      sessionId: null,
      clientMsgId: 'persisted-before-reload',
      prompt: 'keep me',
    };
    const storage = {
      getItem: vi.fn(() => JSON.stringify([{ body: prompt, scope: 1 }])),
      setItem: vi.fn(),
    };
    const fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 202,
      json: async () => ({ accepted: true, clientMsgId: prompt.clientMsgId }),
    });
    const conn = new SseConnection(createConfig({ fetch, outboxStorage: storage }));

    conn.blockAuthentication();
    conn.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(storage.setItem).not.toHaveBeenCalled();

    conn.restoreAuthentication();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledWith(
      'https://localhost:3100/api/chat/send',
      expect.objectContaining({ body: JSON.stringify(prompt) }),
    );
  });

  it('serializes replay requests and includes sessions accepted during an in-flight replay', async () => {
    const replays: Array<{
      body: { sessions: Array<{ sessionId: string }> };
      resolve: (r: Response) => void;
    }> = [];
    const fetch = vi.fn((url: string, init?: RequestInit) => {
      if (url.endsWith('/reconnect'))
        return new Promise<Response>((resolve) =>
          replays.push({ body: JSON.parse(String(init?.body)), resolve }),
        );
      const body = JSON.parse(String(init?.body));
      return Promise.resolve({
        ok: true,
        status: 202,
        json: async () => ({
          accepted: true,
          clientMsgId: body.clientMsgId,
          sessionId: body.clientMsgId,
        }),
      } as Response);
    });
    const conn = new SseConnection(createConfig({ fetch }));
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();
    lastES()._emit('welcome', { connectionId: 'c1' });
    listener.mockClear();
    conn.send({ type: 'send', clientMsgId: 'one', sessionId: null, prompt: 'one' });
    await vi.advanceTimersByTimeAsync(0);
    conn.clearPendingSends();
    conn.send({ type: 'send', clientMsgId: 'two', sessionId: null, prompt: 'two' });
    await vi.advanceTimersByTimeAsync(0);
    expect(replays).toHaveLength(1);
    replays[0].resolve({ ok: true } as Response);
    await vi.advanceTimersByTimeAsync(0);
    expect(replays).toHaveLength(2);
    expect(replays[1].body.sessions.map((s) => s.sessionId)).toEqual(['one', 'two']);
    expect(listener.mock.calls.filter(([e]) => e.type === '_open')).toHaveLength(0);
    replays[1].resolve({ ok: true } as Response);
    await vi.advanceTimersByTimeAsync(0);
    expect(listener.mock.calls.filter(([e]) => e.type === '_open')).toHaveLength(1);
    conn.disconnect();
  });

  it('lets a pending replay own recovery across liveness checks', async () => {
    const doc = new EventTarget();
    Object.assign(doc, { visibilityState: 'visible' });
    vi.stubGlobal('document', doc);
    vi.stubGlobal('addEventListener', vi.fn());
    vi.stubGlobal('removeEventListener', vi.fn());
    let finishReplay!: (response: Response) => void;
    const fetch = vi.fn((url: string) =>
      url.endsWith('/reconnect')
        ? new Promise<Response>((resolve) => {
            finishReplay = resolve;
          })
        : Promise.resolve({ ok: true } as Response),
    );
    const conn = new SseConnection(createConfig({ fetch }));
    try {
      conn.trackSeq('slow-history', 12);
      conn.connect();
      const es = lastES();
      es._emit('welcome', { connectionId: 'replaying' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(es.readyState).not.toBe(2);
      expect(MockEventSource.instances).toHaveLength(1);
      expect(fetch.mock.calls.filter(([url]) => url.endsWith('/reconnect'))).toHaveLength(1);
      finishReplay({ ok: true } as Response);
      await vi.advanceTimersByTimeAsync(0);
      expect(conn.isConnected()).toBe(true);
    } finally {
      conn.disconnect();
      vi.unstubAllGlobals();
    }
  });

  it('serializes a fresh resume after backgrounding during a pending replay', async () => {
    const doc = new EventTarget();
    Object.assign(doc, { visibilityState: 'visible' });
    vi.stubGlobal('document', doc);
    vi.stubGlobal('addEventListener', vi.fn());
    vi.stubGlobal('removeEventListener', vi.fn());
    const beacon = vi.fn();
    vi.stubGlobal('navigator', { sendBeacon: beacon });
    const replays: Array<(response: Response) => void> = [];
    const fetch = vi.fn((url: string) =>
      url.endsWith('/reconnect')
        ? new Promise<Response>((resolve) => {
            replays.push(resolve);
          })
        : Promise.resolve({ ok: true } as Response),
    );
    const listener = vi.fn();
    const conn = new SseConnection(createConfig({ fetch, suspendUrl: '/suspend' }));
    conn.onMessage(listener);
    try {
      conn.trackSeq('suspended-during-replay', 12);
      conn.connect();
      const es = lastES();
      es._emit('welcome', { connectionId: 'replaying' });
      Object.assign(doc, { visibilityState: 'hidden' });
      doc.dispatchEvent(new Event('visibilitychange'));
      expect(beacon).toHaveBeenCalledOnce();
      Object.assign(doc, { visibilityState: 'visible' });
      doc.dispatchEvent(new Event('visibilitychange'));
      doc.dispatchEvent(new Event('visibilitychange'));
      expect(replays).toHaveLength(1);
      expect(es.readyState).not.toBe(2);
      replays[0]({ ok: true } as Response);
      await vi.advanceTimersByTimeAsync(0);
      expect(replays).toHaveLength(2);
      expect(listener.mock.calls.filter(([event]) => event.type === '_open')).toHaveLength(0);
      replays[1]({ ok: true } as Response);
      await vi.advanceTimersByTimeAsync(0);
      expect(conn.isConnected()).toBe(true);
      expect(listener.mock.calls.filter(([event]) => event.type === '_open')).toHaveLength(1);
      expect(MockEventSource.instances).toHaveLength(1);
    } finally {
      conn.disconnect();
      vi.unstubAllGlobals();
    }
  });

  it('still replaces a replay that exceeds its own deadline', async () => {
    const doc = new EventTarget();
    Object.assign(doc, { visibilityState: 'visible' });
    vi.stubGlobal('document', doc);
    vi.stubGlobal('addEventListener', vi.fn());
    vi.stubGlobal('removeEventListener', vi.fn());
    const fetch = vi.fn((url: string) =>
      url.endsWith('/reconnect')
        ? new Promise<Response>(() => {})
        : Promise.resolve({ ok: true } as Response),
    );
    const conn = new SseConnection(createConfig({ fetch }));
    try {
      conn.trackSeq('stalled-history', 12);
      conn.connect();
      const es = lastES();
      es._emit('welcome', { connectionId: 'stalled-replay' });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(es.readyState).toBe(2);
      await vi.advanceTimersByTimeAsync(500);
      expect(MockEventSource.instances).toHaveLength(2);
      expect(conn.isConnected()).toBe(false);
    } finally {
      conn.disconnect();
      vi.unstubAllGlobals();
    }
  });

  it('rebuilds a seemingly connected stream when its foreground probe receives no reply', async () => {
    const doc = new EventTarget();
    Object.assign(doc, { visibilityState: 'visible' });
    vi.stubGlobal('document', doc);
    vi.stubGlobal('addEventListener', vi.fn());
    vi.stubGlobal('removeEventListener', vi.fn());
    const onTransportReset = vi.fn();
    const conn = new SseConnection(createConfig({ onTransportReset }));
    try {
      conn.connect();
      const old = lastES();
      old._emit('welcome', { connectionId: 'old' });
      conn.trackSeq('watched-session', 4);
      doc.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(old.readyState).toBe(2);
      expect(MockEventSource.instances).toHaveLength(2);
      expect(conn.isConnected()).toBe(false);
      // The server detaches every watched session on this close: name why.
      expect(onTransportReset).toHaveBeenCalledExactlyOnceWith({
        reason: 'liveness_probe_timeout',
        watchedSessions: 1,
      });
    } finally {
      conn.disconnect();
      vi.unstubAllGlobals();
    }
  });

  it('counts the sessions reconnect advertises, not retained cursors, in a reset report', () => {
    const interests = new Set(['watched-with-cursor', 'watched-without-cursor', 'also-without']);
    const onTransportReset = vi.fn();
    const conn = new SseConnection(
      createConfig({
        onTransportReset,
        sessionInterest: {
          has: (id) => interests.has(id),
          sessions: () => [...interests],
          generation: () => '1',
          accepts: () => true,
        },
      }),
    );
    try {
      conn.connect();
      lastES()._emit('welcome', { connectionId: 'interest-count' });
      conn.trackSeq('watched-with-cursor', 3);
      // A retained cursor for a session no longer of interest is not watched.
      conn.trackSeq('no-longer-watched', 7);
      conn.checkAndReconnect(true, 'external');
      expect(onTransportReset).toHaveBeenCalledExactlyOnceWith({
        reason: 'external',
        // Three advertised interests; the two retained cursors would say 2.
        watchedSessions: 3,
      });
    } finally {
      conn.disconnect();
    }
  });

  it('keeps a stream that delivers the foreground probe over SSE', async () => {
    const doc = new EventTarget();
    Object.assign(doc, { visibilityState: 'visible' });
    vi.stubGlobal('document', doc);
    vi.stubGlobal('addEventListener', vi.fn());
    vi.stubGlobal('removeEventListener', vi.fn());
    const fetch = vi.fn().mockResolvedValue({ ok: true });
    const onTransportReset = vi.fn();
    const conn = new SseConnection(createConfig({ fetch, onTransportReset }));
    try {
      conn.connect();
      const es = lastES();
      es._emit('welcome', { connectionId: 'healthy' });
      conn.trackSeq('suspended-session', 12);
      doc.dispatchEvent(new Event('visibilitychange'));
      const call = fetch.mock.calls.find(([url]) => url.endsWith('/probe'));
      expect(call).toBeDefined();
      es._emit('message', { type: '_probe', nonce: JSON.parse(String(call![1].body)).nonce });
      await vi.advanceTimersByTimeAsync(1000);
      expect(MockEventSource.instances).toHaveLength(1);
      expect(onTransportReset).not.toHaveBeenCalled();
      expect(fetch.mock.calls.some(([url]) => url.endsWith('/reconnect'))).toBe(true);
      expect(conn.isConnected()).toBe(true);
    } finally {
      conn.disconnect();
      vi.unstubAllGlobals();
    }
  });

  it('recovers a stalled visible stream without a visibility change', async () => {
    const doc = new EventTarget();
    Object.assign(doc, { visibilityState: 'visible' });
    vi.stubGlobal('document', doc);
    vi.stubGlobal('addEventListener', vi.fn());
    vi.stubGlobal('removeEventListener', vi.fn());
    const conn = new SseConnection(createConfig());
    try {
      conn.connect();
      const old = lastES();
      old._emit('welcome', { connectionId: 'stalled' });
      // The idle probe fires at 10 s and its POST is accepted, so its echo gets
      // one liveness interval: a stalled stream with a working POST path is
      // replaced within about 20 s, not 11 s (the accepted trade-off).
      await vi.advanceTimersByTimeAsync(19_900);
      expect(old.readyState).not.toBe(2);
      await vi.advanceTimersByTimeAsync(200);
      expect(old.readyState).toBe(2);
      expect(MockEventSource.instances).toHaveLength(2);
    } finally {
      conn.disconnect();
      vi.unstubAllGlobals();
    }
  });

  it('probes visible streams without replay and stops probing on auth loss or disconnect', async () => {
    const doc = new EventTarget();
    Object.assign(doc, { visibilityState: 'visible' });
    vi.stubGlobal('document', doc);
    vi.stubGlobal('addEventListener', vi.fn());
    vi.stubGlobal('removeEventListener', vi.fn());
    const fetch = vi.fn().mockResolvedValue({ ok: true });
    const conn = new SseConnection(createConfig({ fetch }));
    try {
      conn.connect();
      const es = lastES();
      es._emit('welcome', { connectionId: 'healthy' });
      conn.trackSeq('s1', 12);
      conn.connect();
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(5000);
      es._emit('message', { type: 'block_delta', delta: 'still streaming' });
      await vi.advanceTimersByTimeAsync(5000);
      expect(fetch.mock.calls.some(([url]) => url.endsWith('/probe'))).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      const call = fetch.mock.calls.find(([url]) => url.endsWith('/probe'));
      expect(call).toBeDefined();
      es._emit('message', { type: '_probe', nonce: JSON.parse(String(call![1].body)).nonce });
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetch.mock.calls.some(([url]) => url.endsWith('/reconnect'))).toBe(false);
      expect(MockEventSource.instances).toHaveLength(1);
      Object.assign(doc, { visibilityState: 'hidden' });
      fetch.mockClear();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetch).not.toHaveBeenCalled();
      conn.invalidateAuthentication();
      expect(vi.getTimerCount()).toBe(0);
      conn.restoreAuthentication();
      conn.restoreAuthentication();
      expect(vi.getTimerCount()).toBe(1);
      conn.disconnect();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      conn.disconnect();
      vi.unstubAllGlobals();
    }
  });

  describe('idle liveness probe echo window', () => {
    function idleProbe(probeResponse: () => Promise<{ ok: boolean }>) {
      const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
      vi.stubGlobal('document', doc);
      vi.stubGlobal('addEventListener', vi.fn());
      vi.stubGlobal('removeEventListener', vi.fn());
      const fetch = vi.fn(
        async (url: string, _init?: RequestInit) =>
          (url.endsWith('/probe') ? await probeResponse() : { ok: true }) as Response,
      );
      const conn = new SseConnection(createConfig({ fetch }));
      conn.connect();
      const es = lastES();
      es._emit('welcome', { connectionId: 'idle' });
      conn.trackSeq('background-chat', 3);
      const nonce = () =>
        JSON.parse(String(fetch.mock.calls.find(([url]) => url.endsWith('/probe'))![1]!.body))
          .nonce as string;
      const replaced = () => es.readyState === 2;
      return { doc, fetch, conn, es, nonce, replaced };
    }

    it('keeps a healthy stream whose accepted idle probe echoes after one second', async () => {
      const p = idleProbe(async () => ({ ok: true }));
      try {
        await vi.advanceTimersByTimeAsync(10_000);
        // The server accepted the probe; the echo is late on a busy host.
        await vi.advanceTimersByTimeAsync(5000);
        expect(MockEventSource.instances).toHaveLength(1);
        p.es._emit('message', { type: '_probe', nonce: p.nonce() });
        await vi.advanceTimersByTimeAsync(10_000);
        // No replacement, so no watched session is detached.
        expect(p.replaced()).toBe(false);
        expect(MockEventSource.instances).toHaveLength(1);
      } finally {
        p.conn.disconnect();
        vi.unstubAllGlobals();
      }
    });

    it('replaces an accepted idle probe whose echo never arrives after one interval', async () => {
      const p = idleProbe(async () => ({ ok: true }));
      try {
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.advanceTimersByTimeAsync(9_900);
        expect(p.replaced()).toBe(false);
        await vi.advanceTimersByTimeAsync(200);
        expect(p.replaced()).toBe(true);
      } finally {
        p.conn.disconnect();
        vi.unstubAllGlobals();
      }
    });

    it.each([
      ['refused', async () => ({ ok: false })],
      ['failed', async () => Promise.reject(new Error('offline'))],
    ] as const)('still replaces fast when the idle probe POST is %s', async (_kind, response) => {
      const p = idleProbe(response);
      try {
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.advanceTimersByTimeAsync(0);
        expect(p.replaced()).toBe(true);
      } finally {
        p.conn.disconnect();
        vi.unstubAllGlobals();
      }
    });

    it('keeps a healthy stream whose idle probe POST settles after one second', async () => {
      // Busy host: the probe POST itself takes 4 s (CI job 148393023081 logged
      // 2.7-4.1 s API requests when the old 1 s bound reset the stream).
      let settle!: (value: { ok: boolean }) => void;
      const p = idleProbe(() => new Promise((resolve) => (settle = resolve)));
      try {
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.advanceTimersByTimeAsync(4000);
        expect(p.replaced()).toBe(false);
        settle({ ok: true });
        await vi.advanceTimersByTimeAsync(2000);
        p.es._emit('message', { type: '_probe', nonce: p.nonce() });
        await vi.advanceTimersByTimeAsync(20_000);
        expect(p.replaced()).toBe(false);
        expect(MockEventSource.instances).toHaveLength(1);
      } finally {
        p.conn.disconnect();
        vi.unstubAllGlobals();
      }
    });

    it('replaces an idle probe whose POST never settles after one interval', async () => {
      const p = idleProbe(() => new Promise(() => {}));
      try {
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.advanceTimersByTimeAsync(9_900);
        expect(p.replaced()).toBe(false);
        await vi.advanceTimersByTimeAsync(200);
        expect(p.replaced()).toBe(true);
      } finally {
        p.conn.disconnect();
        vi.unstubAllGlobals();
      }
    });

    it('replaces immediately when a slow idle probe POST is finally refused', async () => {
      let settle!: (value: { ok: boolean }) => void;
      const p = idleProbe(() => new Promise((resolve) => (settle = resolve)));
      try {
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.advanceTimersByTimeAsync(3000);
        expect(p.replaced()).toBe(false);
        settle({ ok: false });
        await vi.advanceTimersByTimeAsync(0);
        expect(p.replaced()).toBe(true);
      } finally {
        p.conn.disconnect();
        vi.unstubAllGlobals();
      }
    });

    it('restores the fast deadline when a foreground transition joins an unsettled idle probe', async () => {
      const p = idleProbe(() => new Promise(() => {}));
      try {
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.advanceTimersByTimeAsync(2000);
        expect(p.replaced()).toBe(false);
        p.doc.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(900);
        expect(p.replaced()).toBe(false);
        await vi.advanceTimersByTimeAsync(200);
        expect(p.replaced()).toBe(true);
      } finally {
        p.conn.disconnect();
        vi.unstubAllGlobals();
      }
    });

    it('restores the fast deadline when a foreground transition joins an accepted idle probe', async () => {
      const p = idleProbe(async () => ({ ok: true }));
      try {
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.advanceTimersByTimeAsync(2000);
        expect(p.replaced()).toBe(false);
        p.doc.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(1000);
        expect(p.replaced()).toBe(true);
      } finally {
        p.conn.disconnect();
        vi.unstubAllGlobals();
      }
    });
  });

  it('submits the first prompt while SSE and reconnect are unavailable', async () => {
    const fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 202,
      json: async () => ({ accepted: true, clientMsgId: 'first', sessionId: 'session' }),
    });
    const listener = vi.fn();
    const conn = new SseConnection(createConfig({ fetch }));
    conn.onMessage(listener);
    conn.connect();
    conn.send({ type: 'send', prompt: 'first', clientMsgId: 'first', sessionId: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledWith(
      'https://localhost:3100/api/chat/send',
      expect.objectContaining({ body: expect.stringContaining('first') }),
    );
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ type: '_send_accepted', sessionId: 'session' }),
    );
    expect(conn.getTrackedSessions()).toContain('session');
    lastES()._emit('welcome', { connectionId: 'fresh' });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledWith(
      'https://localhost:3100/api/chat/reconnect',
      expect.objectContaining({ body: expect.stringContaining('session') }),
    );
    conn.disconnect();
  });

  it('rebuilds the stream when a reconnect POST hangs', async () => {
    const fetch = vi.fn().mockReturnValue(new Promise(() => {}));
    const conn = new SseConnection(createConfig({ fetch }));
    conn.connect();
    conn.trackSeq('session', 1);
    lastES()._emit('welcome', { connectionId: 'old' });
    await vi.advanceTimersByTimeAsync(15500);
    expect(MockEventSource.instances).toHaveLength(2);
    conn.disconnect();
  });

  // ─── Connection lifecycle ────────────────────────────────────────────────

  it('creates EventSource on connect()', () => {
    const conn = new SseConnection(createConfig());
    conn.connect();

    expect(MockEventSource.instances).toHaveLength(1);
    expect(lastES().url).toBe('https://localhost:3100/api/chat/events');
  });

  it('stops reconnecting and rejects queued prompts when authentication expires', async () => {
    const fetch = vi.fn().mockReturnValue(new Promise<Response>(() => {}));
    const listener = vi.fn();
    const conn = new SseConnection(createConfig({ fetch }));
    conn.onMessage(listener);
    conn.connect();
    conn.send({ type: 'send', sessionId: null, clientMsgId: 'first', prompt: 'sensitive' });

    lastES()._emit('message', { type: 'auth_expired' });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ type: '_auth_lost' }));
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ type: '_send_uncertain', clientMsgId: 'first' }),
    );
    expect(MockEventSource.instances).toHaveLength(1);
    expect(conn.send({ type: 'send', clientMsgId: 'blocked', prompt: 'blocked' })).toBe(false);

    conn.checkAndReconnect(true);
    expect(MockEventSource.instances).toHaveLength(1);

    conn.restoreAuthentication();
    expect(MockEventSource.instances).toHaveLength(2);
  });

  it('uses refreshed credentials for the first prompt after reauthentication', async () => {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return {
        ok: true,
        status: 202,
        json: async () => ({
          accepted: true,
          clientMsgId: body.clientMsgId,
          sessionId: 'new-session',
        }),
      } as Response;
    });
    let token = 'expired';
    const conn = new SseConnection(
      createConfig({
        fetch,
        buildEventUrl: () => `https://localhost:3100/api/chat/events?token=${token}`,
      }),
    );
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'expired-id' });
    lastES()._emit('message', { type: 'auth_expired' });

    token = 'fresh';
    conn.restoreAuthentication();
    expect(lastES().url).toContain('token=fresh');
    conn.send({ type: 'send', sessionId: null, clientMsgId: 'after-login', prompt: 'safe' });
    await vi.advanceTimersByTimeAsync(0);

    const sendCall = fetch.mock.calls.find(([url]) => String(url).endsWith('/api/chat/send'));
    expect(new Headers(sendCall?.[1]?.headers).get('X-Connection-ID')).toBeNull();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'fresh-id' });

    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ type: '_send_accepted', clientMsgId: 'after-login' }),
    );
  });

  it('rebuilds the authenticated event URL for every connection attempt', () => {
    let token = 'first';
    const conn = new SseConnection(
      createConfig({
        buildEventUrl: () => `https://localhost:3100/api/chat/events?token=${token}`,
      }),
    );
    conn.connect();
    expect(lastES().url).toContain('token=first');

    token = 'refreshed';
    conn.checkAndReconnect(true);
    expect(lastES().url).toContain('token=refreshed');
  });

  it('becomes connected after welcome event', () => {
    const conn = new SseConnection(createConfig());
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();

    expect(conn.isConnected()).toBe(false);

    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });

    expect(conn.isConnected()).toBe(true);
    expect(conn.getConnectionId()).toBe('conn-abc');
    expect(listener).toHaveBeenCalledWith({ type: '_open' });
  });

  it('disconnect() closes EventSource', () => {
    const conn = new SseConnection(createConfig());
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });

    conn.disconnect();

    expect(conn.isConnected()).toBe(false);
    expect(lastES().readyState).toBe(2); // CLOSED
  });

  // ─── Message receiving (server → client) ─────────────────────────────────

  it('dispatches session events to listener', () => {
    const conn = new SseConnection(createConfig());
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });

    lastES()._emit('block_delta', {
      type: 'block_delta',
      sessionId: 'sess-1',
      seq: 5,
      delta: 'hello',
    });

    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'block_delta', delta: 'hello' }),
    );
  });

  it('tracks seq numbers from incoming events', () => {
    const conn = new SseConnection(createConfig());
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });

    lastES()._emit('block_delta', {
      type: 'block_delta',
      sessionId: 'sess-1',
      seq: 42,
      delta: 'x',
    });

    expect(conn.getLastSeq('sess-1')).toBe(42);
  });

  it('holds an invalid cursor until the snapshot is applied', () => {
    const conn = new SseConnection(createConfig());
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });
    conn.trackSeq('sess-1', 99);

    lastES()._emit('message', {
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 12,
      cursorValid: false,
    });
    lastES()._emit('message', { type: 'block_delta', sessionId: 'sess-1', seq: 11 });
    expect(conn.getLastSeq('sess-1')).toBe(99);
    conn.acknowledgeReconnectSnapshot('sess-1', 12);
    expect(conn.getLastSeq('sess-1')).toBe(12);
  });

  it('holds a chained event until an authoritative listener confirms application', async () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', connectionId: 'conn-1' });
    conn.trackSeq('sess-1', 5);
    const event = { type: 'block_delta', sessionId: 'sess-1', seq: 9, prevSessionSeq: 5 };
    lastES()._emit('message', event);
    expect(conn.getLastSeq('sess-1')).toBe(5);
    expect(
      mockFetch.mock.calls.some(([url]) => String(url).includes('session-event-applied')),
    ).toBe(false);
    conn.onMessage(() => true);
    lastES()._emit('message', event);
    await Promise.resolve();
    expect(conn.getLastSeq('sess-1')).toBe(9);
    expect(mockFetch).toHaveBeenCalledWith(
      'https://localhost:3100/api/chat/session-event-applied',
      expect.objectContaining({
        body: JSON.stringify({ type: 'session_event_applied', sessionId: 'sess-1', seq: 9 }),
      }),
    );
  });

  it('does not advance an unchained cursor when the reducer refuses the event', () => {
    const conn = new SseConnection(createConfig());
    conn.onMessage((msg) => (msg.type === 'block_delta' ? false : true));
    conn.connect();
    const first = lastES();
    first._emit('welcome', { type: 'welcome', connectionId: 'conn-1' });
    conn.trackSeq('sess-1', 2);
    first._emit('message', { type: 'block_delta', sessionId: 'sess-1', seq: 9, delta: 'bad' });
    expect(conn.getLastSeq('sess-1')).toBe(2);
    expect(lastES()).not.toBe(first);
  });

  it('cancels a predecessor-gap retry after explicit disconnect', () => {
    const conn = new SseConnection(createConfig());
    conn.onMessage(() => true);
    conn.connect();
    const first = lastES();
    first._emit('welcome', { type: 'welcome', connectionId: 'conn-1' });
    conn.trackSeq('sess-1', 2);
    first._emit('message', {
      type: 'block_delta',
      sessionId: 'sess-1',
      seq: 9,
      prevSessionSeq: 5,
    });
    conn.disconnect();
    vi.advanceTimersByTime(15_000);
    expect(lastES()).toBe(first);
  });

  it('resyncs instead of acknowledging a refused snapshot offer', () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    conn.onMessage((msg) => (msg.type === 'session_reconnect_snapshot' ? false : true));
    conn.connect();
    const first = lastES();
    first._emit('welcome', { type: 'welcome', connectionId: 'conn-1' });
    conn.trackSeq('sess-1', 5);
    first._emit('message', {
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 8,
      offerId: 'offer-refused',
      state: 'running',
    });
    expect(conn.getLastSeq('sess-1')).toBe(5);
    expect(
      mockFetch.mock.calls.some(([url]) => String(url).includes('reconnect-snapshot-applied')),
    ).toBe(false);
    expect(lastES()).not.toBe(first);
  });

  it('does not deliver an applied replay delta twice after snapshot restore fails', () => {
    const conn = new SseConnection(createConfig());
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', connectionId: 'conn-1' });
    conn.trackSeq('sess-1', 5);

    conn.checkAndReconnect(true);
    lastES()._emit('welcome', { type: 'welcome', connectionId: 'conn-2' });
    lastES()._emit('message', {
      type: 'block_delta',
      sessionId: 'sess-1',
      seq: 6,
      delta: 'hello',
    });
    lastES()._emit('message', {
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 6,
      cursorValid: true,
    });
    expect(conn.getLastSeq('sess-1')).toBe(5);

    conn.checkAndReconnect(true);
    lastES()._emit('welcome', { type: 'welcome', connectionId: 'conn-3' });
    lastES()._emit('message', {
      type: 'block_delta',
      sessionId: 'sess-1',
      seq: 6,
      delta: 'hello',
    });
    lastES()._emit('message', {
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 6,
      cursorValid: true,
    });

    expect(listener.mock.calls.filter(([msg]) => msg.type === 'block_delta')).toHaveLength(1);
    conn.acknowledgeReconnectSnapshot('sess-1', 6);
    expect(conn.getLastSeq('sess-1')).toBe(6);
  });

  it.each(['switch_session', 'session_suspend'])(
    'handles an expired connection for %s without a terminal chat error',
    async (type) => {
      const fetch = vi.fn().mockResolvedValue({ ok: true });
      const conn = new SseConnection(createConfig({ fetch }));
      const listener = vi.fn();
      conn.onMessage(listener);
      conn.connect();
      lastES()._emit('welcome', { connectionId: 'old' });
      conn.trackSeq('selected', 7);
      fetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: async () => ({
          code: 'connection_expired',
          error: 'Connection not registered',
        }),
      });
      listener.mockClear();
      conn.send({ type, sessionId: 'selected', sessions: [{ sessionId: 'selected', lastSeq: 7 }] });
      await vi.advanceTimersByTimeAsync(500);
      expect(listener).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
      if (type === 'session_suspend') {
        expect(listener).not.toHaveBeenCalled();
        expect(MockEventSource.instances).toHaveLength(1);
        expect(fetch.mock.calls.filter(([url]) => url.endsWith('/suspend'))).toHaveLength(1);
        conn.disconnect();
        return;
      }
      expect(lastES()).not.toBe(MockEventSource.instances[0]);
      lastES()._emit('welcome', { connectionId: 'new' });
      await vi.advanceTimersByTimeAsync(0);
      expect(conn.isConnected()).toBe(true);
      if (type === 'switch_session') {
        expect(fetch).toHaveBeenCalledWith(
          expect.stringContaining('/switch'),
          expect.objectContaining({
            headers: expect.objectContaining({ 'X-Connection-ID': 'new' }),
          }),
        );
      } else {
        expect(fetch.mock.calls.filter(([url]) => url.endsWith('/suspend'))).toHaveLength(1);
      }
      conn.disconnect();
    },
  );

  it('does not let a delayed old connection response tear down its replacement', async () => {
    let finish!: (response: unknown) => void;
    const fetch = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue({ ok: true });
    const conn = new SseConnection(createConfig({ fetch }));
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();
    lastES()._emit('welcome', { connectionId: 'old' });
    conn.send({ type: 'switch_session', sessionId: 'old-chat' });
    conn.clearPendingSends();
    conn.checkAndReconnect(true);
    const replacement = lastES();
    replacement._emit('welcome', { connectionId: 'new' });
    listener.mockClear();
    finish({ ok: false, status: 404, json: async () => ({ code: 'connection_expired' }) });
    await vi.advanceTimersByTimeAsync(1000);
    expect(conn.isConnected()).toBe(true);
    expect(lastES()).toBe(replacement);
    expect(listener).not.toHaveBeenCalled();
    conn.disconnect();
  });

  it('rehydrates only the latest switch intent after reconnect readiness', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true });
    const conn = new SseConnection(createConfig({ fetch }));
    conn.connect();
    lastES()._emit('welcome', { connectionId: 'old' });
    conn.send({ type: 'switch_session', sessionId: 'first' });
    conn.clearPendingSends();
    conn.send({ type: 'switch_session', sessionId: 'latest', historyCursor: 12 });
    conn.trackSeq('latest', 12);
    conn.checkAndReconnect(true);
    fetch.mockClear();
    lastES()._emit('welcome', { connectionId: 'new' });
    await vi.advanceTimersByTimeAsync(0);
    const switches = fetch.mock.calls.filter(([url]) => url.endsWith('/switch'));
    expect(switches).toHaveLength(1);
    expect(JSON.parse(switches[0][1].body)).toEqual({
      type: 'switch_session',
      sessionId: 'latest',
    });
    conn.disconnect();
  });

  it('keeps the REST cursor when navigation selects a chat outside an in-flight reconnect', async () => {
    let finishReconnect!: (response: Response) => void;
    const fetch = vi.fn((url: string, _init?: RequestInit) =>
      url.endsWith('/reconnect')
        ? new Promise<Response>((resolve) => {
            finishReconnect = resolve;
          })
        : Promise.resolve({ ok: true } as Response),
    );
    const conn = new SseConnection(createConfig({ fetch }));
    conn.trackSeq('previous', 7);
    conn.connect();
    lastES()._emit('welcome', { connectionId: 'new' });
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).sessions).toEqual([
      { sessionId: 'previous', lastSeq: 7 },
    ]);
    conn.clearSession('previous');
    conn.clearPendingSends();
    conn.trackSeq('selected', 0);
    conn.send({ type: 'switch_session', sessionId: 'selected' });
    conn.commitTranscriptCursor('selected', 12);
    conn.send({ type: 'switch_session', sessionId: 'selected', historyCursor: 12 });
    finishReconnect({ ok: true } as Response);
    await vi.advanceTimersByTimeAsync(0);
    const switches = fetch.mock.calls.filter(([url]) => url.endsWith('/switch'));
    expect(switches).toHaveLength(1);
    expect(JSON.parse(String(switches[0][1]?.body))).toEqual({
      type: 'switch_session',
      sessionId: 'selected',
      historyCursor: 12,
    });
    conn.disconnect();
  });

  it('bounds a stalled switch request and recovers without replaying destructive controls', async () => {
    const fetch = vi
      .fn()
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValue({ ok: true });
    const conn = new SseConnection(createConfig({ fetch }));
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();
    lastES()._emit('welcome', { connectionId: 'old' });
    conn.send({ type: 'switch_session', sessionId: 'selected' });
    await vi.advanceTimersByTimeAsync(10_500);
    expect(MockEventSource.instances).toHaveLength(2);
    expect(listener).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    lastES()._emit('welcome', { connectionId: 'new' });
    await vi.advanceTimersByTimeAsync(0);
    expect(conn.isConnected()).toBe(true);
    conn.disconnect();
  });

  it('ignores a permission network failure from a replaced transport', async () => {
    let fail!: (reason: unknown) => void;
    const fetch = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            fail = reject;
          }),
      )
      .mockResolvedValue({ ok: true });
    const conn = new SseConnection(createConfig({ fetch }));
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();
    lastES()._emit('welcome', { connectionId: 'old' });
    conn.send({
      type: 'permission_response',
      sessionId: 'selected',
      permId: 'p1',
      decision: 'once',
    });
    conn.checkAndReconnect(true);
    lastES()._emit('welcome', { connectionId: 'new' });
    listener.mockClear();
    fail(Error('old network failure'));
    await vi.advanceTimersByTimeAsync(0);
    expect(listener).not.toHaveBeenCalled();
    conn.disconnect();
  });

  it.each(['stop', 'interrupt', 'close', 'permission'])(
    'never retries %s automatically after transport expiry',
    async (endpoint) => {
      const fetch = vi.fn().mockResolvedValue({ ok: true });
      const conn = new SseConnection(createConfig({ fetch }));
      const listener = vi.fn();
      conn.onMessage(listener);
      conn.connect();
      lastES()._emit('welcome', { connectionId: 'old' });
      fetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: async () => ({ code: 'connection_expired' }),
      });
      const type =
        endpoint === 'close'
          ? 'session_close'
          : endpoint === 'permission'
            ? 'permission_response'
            : endpoint;
      conn.send({ type, sessionId: 'selected', permId: 'p1', clientMsgId: 'cancel-id' });
      await vi.advanceTimersByTimeAsync(500);
      lastES()._emit('welcome', { connectionId: 'new' });
      await vi.advanceTimersByTimeAsync(0);
      expect(fetch.mock.calls.filter(([url]) => url.endsWith('/' + endpoint))).toHaveLength(1);
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({
          type:
            endpoint === 'permission' ? 'permission_response_rejected' : 'session_control_rejected',
        }),
      );
      conn.disconnect();
    },
  );

  it.each(['Connection not registered', 'No SSE stream for this connection'])(
    'recognizes the legacy server expiry response: %s',
    async (error) => {
      const fetch = vi
        .fn()
        .mockResolvedValue({ ok: false, status: 404, json: async () => ({ error }) });
      const conn = new SseConnection(createConfig({ fetch }));
      conn.connect();
      lastES()._emit('welcome', { connectionId: 'old' });
      conn.send({ type: 'switch_session', sessionId: 'selected' });
      await vi.advanceTimersByTimeAsync(500);
      expect(MockEventSource.instances).toHaveLength(2);
      conn.disconnect();
    },
  );

  it('reports an unrelated 404 without entering a reconnect loop', async () => {
    const fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ error: 'Unknown route' }),
    });
    const conn = new SseConnection(createConfig({ fetch }));
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();
    lastES()._emit('welcome', { connectionId: 'old' });
    conn.send({ type: 'switch_session', sessionId: 'selected' });
    await vi.advanceTimersByTimeAsync(500);
    expect(MockEventSource.instances).toHaveLength(1);
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ type: '_control_error', sessionId: 'selected' }),
    );
    conn.disconnect();
  });

  it('defers expired background transport recovery until foreground', async () => {
    const fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ code: 'connection_expired' }),
    });
    const conn = new SseConnection(createConfig({ fetch }));
    conn.connect();
    lastES()._emit('welcome', { connectionId: 'old' });
    vi.stubGlobal('document', { visibilityState: 'hidden' });
    try {
      conn.send({ type: 'switch_session', sessionId: 'selected' });
      await vi.advanceTimersByTimeAsync(1000);
      expect(MockEventSource.instances).toHaveLength(1);
      expect(conn.isConnected()).toBe(false);
      vi.stubGlobal('document', { visibilityState: 'visible' });
      conn.checkAndReconnect();
      expect(MockEventSource.instances).toHaveLength(2);
    } finally {
      conn.disconnect();
      vi.unstubAllGlobals();
    }
  });

  it('does not carry a previous login switch intent into restored authentication', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true });
    const conn = new SseConnection(createConfig({ fetch }));
    conn.connect();
    lastES()._emit('welcome', { connectionId: 'old-login' });
    conn.send({ type: 'switch_session', sessionId: 'private-chat' });
    conn.invalidateAuthentication();
    conn.restoreAuthentication();
    fetch.mockClear();
    lastES()._emit('welcome', { connectionId: 'restored-login' });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch.mock.calls.filter(([url]) => url.endsWith('/switch'))).toHaveLength(0);
    conn.disconnect();
  });

  it.each(['switch_session', 'session_suspend'])(
    'does not get stuck on an unreadable error body for %s',
    async (type) => {
      let signal!: AbortSignal;
      const fetch = vi
        .fn()
        .mockImplementationOnce((_url, init) => {
          signal = init.signal;
          return Promise.resolve({ ok: false, status: 404, json: () => new Promise(() => {}) });
        })
        .mockResolvedValue({ ok: true });
      const conn = new SseConnection(createConfig({ fetch }));
      conn.connect();
      lastES()._emit('welcome', { connectionId: 'old' });
      conn.send({ type, sessionId: 'selected', sessions: [{ sessionId: 'selected', lastSeq: 0 }] });
      await vi.advanceTimersByTimeAsync(10_500);
      expect(signal.aborted).toBe(type === 'switch_session');
      expect(MockEventSource.instances).toHaveLength(type === 'switch_session' ? 2 : 1);
      conn.disconnect();
    },
  );

  // ─── Message sending (client → server) ─────────────────────────────────

  it('sends messages via POST with X-Connection-ID', () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });

    conn.send({ type: 'watch', sessionId: 'sess-1', prompt: 'hello', clientMsgId: 'msg-1' });

    expect(mockFetch).toHaveBeenCalledWith('https://localhost:3100/api/chat/watch', {
      method: 'POST',
      signal: expect.any(AbortSignal),
      headers: {
        'Content-Type': 'application/json',
        'X-Connection-ID': 'conn-abc',
      },
      body: JSON.stringify({
        type: 'watch',
        sessionId: 'sess-1',
        prompt: 'hello',
        clientMsgId: 'msg-1',
      }),
    });
  });

  it('maps message types to correct endpoints', () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });

    const types: Array<[string, string]> = [
      ['watch', 'watch'],
      ['stop', 'stop'],
      ['interrupt', 'interrupt'],
      ['permission_response', 'permission'],
      ['set_mode', 'mode'],
      ['watch', 'watch'],
      ['unwatch', 'unwatch'],
      ['switch_session', 'switch'],
      ['session_suspend', 'suspend'],
      ['session_close', 'close'],
      ['reconnect', 'reconnect'],
    ];

    for (const [msgType, endpoint] of types) {
      mockFetch.mockClear();
      conn.send({ type: msgType });
      expect(mockFetch).toHaveBeenCalledWith(
        `https://localhost:3100/api/chat/${endpoint}`,
        expect.any(Object),
      );
    }
  });

  it('preserves the exact scoped server rejection snapshot after an expired approval', async () => {
    const rejected = {
      type: 'permission_response_rejected',
      sessionId: 'sess-1',
      permId: 'perm-1',
      error: 'Already resolved on another device.',
      pendingPermissions: [],
    };
    const fetch = vi.fn().mockResolvedValue({ ok: false, status: 409, json: async () => rejected });
    const conn = new SseConnection(createConfig({ fetch }));
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });
    listener.mockClear();
    conn.send({
      type: 'permission_response',
      sessionId: 'sess-1',
      permId: 'perm-1',
      decision: 'once',
    });
    await vi.waitFor(() => expect(listener).toHaveBeenCalledWith(rejected));
  });

  it('reports permission POST failures as nonterminal permission rejections', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: false, status: 400 });
    const conn = new SseConnection(createConfig({ fetch }));
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });
    listener.mockClear();

    conn.send({
      type: 'permission_response',
      sessionId: 'sess-1',
      permId: 'perm-1',
      decision: 'once',
      answers: { question: ['   '] },
    });

    await vi.waitFor(() =>
      expect(listener).toHaveBeenCalledWith({
        type: 'permission_response_rejected',
        sessionId: 'sess-1',
        permId: 'perm-1',
        error: 'Could not submit the permission response (400). Review the prompt and try again.',
      }),
    );
    expect(listener).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it.each([
    ['switch_session', 'selected'],
    ['switch_session', null],
    ['reconnect', undefined],
  ] as const)('scopes %s POST errors to its requested session (%s)', async (type, sessionId) => {
    for (const networkFailure of [false, true]) {
      const fetch = networkFailure
        ? vi.fn().mockRejectedValue(new Error('offline'))
        : vi.fn().mockResolvedValue({ ok: false, status: 503 });
      const conn = new SseConnection(createConfig({ fetch }));
      const listener = vi.fn();
      conn.onMessage(listener);
      conn.connect();
      lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });
      listener.mockClear();
      conn.send({ type, ...(sessionId !== undefined ? { sessionId } : {}) });
      await vi.advanceTimersByTimeAsync(0);
      const error = listener.mock.calls.find(([msg]) => msg.type === '_control_error')?.[0];
      if (networkFailure) {
        expect(error).toBeUndefined();
        expect(conn.isConnected()).toBe(false);
      } else {
        expect(error).toMatchObject({ type: '_control_error' });
        if (sessionId) expect(error.sessionId).toBe(sessionId);
        else expect(error).not.toHaveProperty('sessionId');
      }
      conn.disconnect();
    }
  });

  it.each(['stop', 'interrupt', 'close'])(
    'keeps failed %s nonterminal even when queued before SSE readiness',
    async (control) => {
      for (const networkFailure of [false, true]) {
        const fetch = networkFailure
          ? vi.fn().mockRejectedValue(new Error('offline'))
          : vi.fn().mockResolvedValue({
              ok: false,
              status: 409,
              json: async () => ({
                type: 'session_control_rejected',
                sessionId: 'child',
                control,
                error: 'Use contributor controls',
                ...(control !== 'interrupt' ? { code: 'CONTRIBUTOR_STOP_REQUIRED' } : {}),
              }),
            });
        const conn = new SseConnection(createConfig({ fetch }));
        const listener = vi.fn();
        conn.onMessage(listener);
        conn.connect();
        expect(
          conn.send({ type: control === 'close' ? 'session_close' : control, sessionId: 'child' }),
        ).toBe(true);
        expect(fetch).not.toHaveBeenCalled();
        lastES()._emit('welcome', {
          type: 'welcome',
          protocolVersion: 2,
          connectionId: 'conn-abc',
        });
        await vi.waitFor(() =>
          expect(listener).toHaveBeenCalledWith(
            expect.objectContaining({
              type: 'session_control_rejected',
              sessionId: 'child',
              control,
              ...(!networkFailure && control !== 'interrupt'
                ? { code: 'CONTRIBUTOR_STOP_REQUIRED' }
                : {}),
              error: networkFailure
                ? expect.stringContaining('Please retry')
                : 'Use contributor controls',
            }),
          ),
        );
        expect(listener).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
        if (networkFailure || control === 'interrupt')
          expect(
            listener.mock.calls.find(
              ([message]) => message.type === 'session_control_rejected',
            )?.[0],
          ).not.toHaveProperty('code');
        conn.disconnect();
      }
    },
  );

  it('returns false for unknown message types', () => {
    const conn = new SseConnection(createConfig());
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });

    expect(conn.send({ type: 'unknown_garbage' })).toBe(false);
  });

  // ─── Pending send queue ──────────────────────────────────────────────────

  it('queues sends before welcome and flushes after', () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    conn.connect();

    // Not yet connected — should queue
    const queued = conn.send({ type: 'watch', prompt: 'queued', clientMsgId: 'q-1' });
    expect(queued).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();

    // Welcome arrives — should flush
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });

    expect(mockFetch).toHaveBeenCalledWith(
      'https://localhost:3100/api/chat/watch',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('drops oldest when queue exceeds MAX_PENDING_SENDS', () => {
    const conn = new SseConnection(createConfig());
    conn.connect();

    for (let i = 0; i < 101; i++) {
      conn.send({ type: 'watch', prompt: `msg-${i}`, clientMsgId: `id-${i}` });
    }

    // clearPendingSends exposes queue length indirectly
    // After 101 sends with max 100, oldest should be dropped
    // Flush and check
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    (conn as unknown as { config: { fetch: typeof mockFetch } }).config.fetch = mockFetch;
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });

    // Should have 100 sends, not 101
    expect(mockFetch).toHaveBeenCalledTimes(100);
  });

  it('clearPendingSends() empties the control queue', () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    conn.connect();

    conn.send({ type: 'watch', prompt: 'will be cleared', clientMsgId: 'c-1' });
    conn.clearPendingSends();

    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });

    // Only the calls from flush — should be 0 since we cleared
    expect(mockFetch).not.toHaveBeenCalled();
  });

  // ─── Reconnect ────────────────────────────────────────────────────────────

  it('notifies _close on error and recovers on next welcome', () => {
    const conn = new SseConnection(createConfig());
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });

    lastES()._triggerError();

    expect(listener).toHaveBeenCalledWith({ type: '_close' });
    expect(conn.isConnected()).toBe(false);
  });

  it('sends reconnect POST on welcome when has tracked sessions', () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });

    // Track a session
    conn.trackSeq('sess-1', 10);

    // Force reconnect — creates new EventSource
    conn.checkAndReconnect(true);
    mockFetch.mockClear();

    // New welcome arrives — should trigger reconnect POST
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-def' });

    expect(mockFetch).toHaveBeenCalledWith(
      'https://localhost:3100/api/chat/reconnect',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          type: 'reconnect',
          supportsAppliedCursor: true,
          sessions: [{ sessionId: 'sess-1', lastSeq: 10 }],
          lifecycleRevision: 1,
          replacesConnectionId: 'conn-abc',
        }),
      }),
    );
  });

  it('defers _connected until reconnect POST completes', async () => {
    let resolveReconnect!: (v: { ok: true }) => void;
    const mockFetch = vi.fn().mockImplementation((_url: string) => {
      if (_url.includes('/reconnect')) {
        return new Promise((resolve) => {
          resolveReconnect = resolve;
        });
      }
      return Promise.resolve({ ok: true });
    });
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });
    conn.trackSeq('sess-1', 10);

    // Force reconnect
    conn.checkAndReconnect(true);
    mockFetch.mockClear();
    listener.mockClear();

    // New welcome — reconnect POST fires but doesn't resolve yet
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-def' });

    // _connected should still be false while POST is in-flight
    expect(conn.isConnected()).toBe(false);
    expect(listener).not.toHaveBeenCalledWith({ type: '_open' });

    // Resolve the reconnect POST
    resolveReconnect({ ok: true });
    await vi.runAllTimersAsync();

    // Now _connected should be true and _open emitted
    expect(conn.isConnected()).toBe(true);
    expect(listener).toHaveBeenCalledWith({ type: '_open' });
  });

  it('bails out if disconnect() called during in-flight reconnect POST', async () => {
    let resolveReconnect!: (v: { ok: true }) => void;
    const mockFetch = vi.fn().mockImplementation((_url: string) => {
      if (_url.includes('/reconnect')) {
        return new Promise((resolve) => {
          resolveReconnect = resolve;
        });
      }
      return Promise.resolve({ ok: true });
    });
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });
    conn.trackSeq('sess-1', 10);

    // Force reconnect
    conn.checkAndReconnect(true);

    // New welcome — reconnect POST in-flight
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-def' });

    // Disconnect while POST is in-flight
    conn.disconnect();
    expect(conn.isConnected()).toBe(false);
    listener.mockClear();

    // Resolve the reconnect POST — staleness guard should bail out
    resolveReconnect({ ok: true });
    await vi.runAllTimersAsync();

    // Must remain disconnected — .finally() must not overwrite
    expect(conn.isConnected()).toBe(false);
    expect(listener).not.toHaveBeenCalledWith({ type: '_open' });
  });

  it('ignores stale reconnect POST when a newer welcome arrives', async () => {
    const reconnectCalls: Array<(v: { ok: true }) => void> = [];
    const mockFetch = vi.fn().mockImplementation((_url: string) => {
      if (_url.includes('/reconnect')) {
        return new Promise((resolve) => {
          reconnectCalls.push(resolve);
        });
      }
      return Promise.resolve({ ok: true });
    });
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });
    conn.trackSeq('sess-1', 10);

    // Force reconnect
    conn.checkAndReconnect(true);

    // First welcome — reconnect POST #1 in-flight
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-def' });
    const resolveFirst = reconnectCalls[0];

    // Second welcome arrives (rapid reconnect race) — reconnect POST #2 in-flight
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-ghi' });
    const resolveSecond = reconnectCalls[1];

    // Resolve the FIRST (stale) reconnect POST
    resolveFirst({ ok: true });
    await vi.advanceTimersByTimeAsync(0);

    // Must NOT set _connected — connectionId has moved on to conn-ghi
    expect(conn.isConnected()).toBe(false);
    expect(conn.getConnectionId()).toBe('conn-ghi');

    // Resolve the SECOND (current) reconnect POST
    listener.mockClear();
    resolveSecond({ ok: true });
    await vi.advanceTimersByTimeAsync(0);

    // Now _connected should be true
    expect(conn.isConnected()).toBe(true);
    expect(listener).toHaveBeenCalledWith({ type: '_open' });
  });

  it('flushes pending sends only after reconnect POST completes', async () => {
    let resolveReconnect!: (v: { ok: true }) => void;
    const postEndpoints: string[] = [];
    const mockFetch = vi.fn().mockImplementation((url: string) => {
      const endpoint = url.replace('https://localhost:3100/api/chat/', '');
      postEndpoints.push(endpoint);
      if (url.includes('/reconnect')) {
        return new Promise((resolve) => {
          resolveReconnect = resolve;
        });
      }
      return Promise.resolve({ ok: true });
    });
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });
    conn.trackSeq('sess-1', 10);

    // Force reconnect — sends are now queued
    conn.checkAndReconnect(true);
    conn.send({ type: 'watch', prompt: 'queued msg', clientMsgId: 'q-1' });
    postEndpoints.length = 0;

    // Welcome — reconnect POST fires, queued send waits
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-def' });

    // Only reconnect POST should have fired, not the queued send
    expect(postEndpoints).toEqual(['reconnect']);

    // Resolve reconnect — now the queued send should flush
    resolveReconnect({ ok: true });
    await vi.runAllTimersAsync();

    expect(postEndpoints).toEqual(['reconnect', 'watch']);
  });

  it('stays disconnected when reconnect POST fails', async () => {
    const mockFetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/reconnect')) {
        return Promise.resolve({ ok: false, status: 500 });
      }
      return Promise.resolve({ ok: true });
    });
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });
    conn.trackSeq('sess-1', 10);

    // Force reconnect
    conn.checkAndReconnect(true);
    conn.send({ type: 'watch', prompt: 'should stay queued', clientMsgId: 'q-1' });
    listener.mockClear();

    // New welcome — reconnect POST will fail
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-def' });
    await vi.runAllTimersAsync();

    // Must stay disconnected — server never ran handleReconnect
    expect(conn.isConnected()).toBe(false);
    expect(listener).not.toHaveBeenCalledWith({ type: '_open' });
  });

  it('stays disconnected when reconnect POST throws network error', async () => {
    const mockFetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/reconnect')) {
        return Promise.reject(new Error('network error'));
      }
      return Promise.resolve({ ok: true });
    });
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });
    conn.trackSeq('sess-1', 10);

    conn.checkAndReconnect(true);
    listener.mockClear();

    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-def' });
    await vi.runAllTimersAsync();

    expect(conn.isConnected()).toBe(false);
    expect(listener).not.toHaveBeenCalledWith({ type: '_open' });
  });

  it('recovers after failed reconnect when EventSource auto-reconnects', async () => {
    let callCount = 0;
    const mockFetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/reconnect')) {
        callCount++;
        // First reconnect fails, second succeeds
        if (callCount === 1) return Promise.resolve({ ok: false, status: 500 });
        return Promise.resolve({ ok: true });
      }
      return Promise.resolve({ ok: true });
    });
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });
    conn.trackSeq('sess-1', 10);

    // Force reconnect
    conn.checkAndReconnect(true);
    listener.mockClear();

    // First welcome — reconnect POST fails
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-def' });
    await vi.runAllTimersAsync();
    expect(conn.isConnected()).toBe(false);

    // EventSource auto-reconnect fires a new welcome
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-ghi' });
    await vi.runAllTimersAsync();

    // Second attempt succeeds
    expect(conn.isConnected()).toBe(true);
    expect(listener).toHaveBeenCalledWith({ type: '_open' });
  });

  it('dispatches SSE events to listener while reconnect POST is in-flight', async () => {
    let resolveReconnect!: (v: { ok: boolean }) => void;
    const mockFetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/reconnect')) {
        return new Promise((resolve) => {
          resolveReconnect = resolve;
        });
      }
      return Promise.resolve({ ok: true });
    });
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });
    conn.trackSeq('sess-1', 10);

    conn.checkAndReconnect(true);
    listener.mockClear();

    // Welcome — reconnect POST in-flight, _connected = false
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-def' });
    expect(conn.isConnected()).toBe(false);

    // Server replays events via SSE while reconnect POST is processing.
    // onmessage is independent of _connected — these must still dispatch.
    lastES()._emit('block_delta', {
      type: 'block_delta',
      sessionId: 'sess-1',
      seq: 11,
      delta: 'replayed',
    });

    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'block_delta', delta: 'replayed' }),
    );

    resolveReconnect({ ok: true });
    await vi.runAllTimersAsync();
  });

  it('queued sends survive POST failure and flush on successful retry', async () => {
    let callCount = 0;
    const postEndpoints: string[] = [];
    const mockFetch = vi.fn().mockImplementation((url: string) => {
      const endpoint = url.replace('https://localhost:3100/api/chat/', '');
      if (url.includes('/reconnect')) {
        callCount++;
        if (callCount === 1) return Promise.resolve({ ok: false, status: 500 });
        postEndpoints.push(endpoint);
        return Promise.resolve({ ok: true });
      }
      postEndpoints.push(endpoint);
      return Promise.resolve({ ok: true });
    });
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });
    conn.trackSeq('sess-1', 10);

    // Force reconnect and queue a send
    conn.checkAndReconnect(true);
    conn.send({ type: 'watch', prompt: 'must survive', clientMsgId: 'q-1' });
    postEndpoints.length = 0;

    // First welcome — reconnect fails, send stays queued
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-def' });
    await vi.runAllTimersAsync();
    expect(conn.isConnected()).toBe(false);
    expect(postEndpoints).toEqual([]);

    // Second welcome — reconnect succeeds, queued send flushes
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-ghi' });
    await vi.runAllTimersAsync();
    expect(conn.isConnected()).toBe(true);
    expect(postEndpoints).toEqual(['reconnect', 'watch']);
  });

  it('schedules delayed reconnect when reconnect POST fails', async () => {
    const mockFetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/reconnect')) {
        return Promise.resolve({ ok: false, status: 500 });
      }
      return Promise.resolve({ ok: true });
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });
    conn.trackSeq('sess-1', 10);

    // Force reconnect
    conn.checkAndReconnect(true);
    const esCountBefore = MockEventSource.instances.length;

    // Welcome — reconnect POST will fail
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-def' });
    await vi.runAllTimersAsync();

    // Should have scheduled a delayed reconnect (new ES after timer)
    expect(conn.isConnected()).toBe(false);
    expect(MockEventSource.instances.length).toBeGreaterThan(esCountBefore);

    warnSpy.mockRestore();
  });

  it('stale doReconnectPost does not set _connected when checkAndReconnect fires mid-flight', async () => {
    let resolveReconnect!: (v: { ok: boolean }) => void;
    const mockFetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/reconnect')) {
        return new Promise((resolve) => {
          resolveReconnect = resolve;
        });
      }
      return Promise.resolve({ ok: true });
    });
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });
    conn.trackSeq('sess-1', 10);

    // Force reconnect — creates ES2
    conn.checkAndReconnect(true);

    // ES2 welcome — doReconnectPost(conn-def) starts
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-def' });

    // checkAndReconnect fires again while POST is in-flight — creates ES3
    conn.checkAndReconnect(true);

    // Stale POST resolves successfully — must NOT set _connected
    resolveReconnect({ ok: true });
    await vi.runAllTimersAsync();

    // ES3 hasn't welcomed yet, so _connected must remain false
    expect(conn.isConnected()).toBe(false);
  });

  it('does not emit _close when checkAndReconnect called while already disconnected', () => {
    const conn = new SseConnection(createConfig());
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();
    // Don't send welcome — _connected stays false

    conn.checkAndReconnect(true);

    // _close should NOT have been emitted since we were never connected
    expect(listener).not.toHaveBeenCalledWith({ type: '_close' });
  });

  it('recovers via scheduleReconnect after repeated POST failures', async () => {
    let reconnectCallCount = 0;
    const mockFetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/reconnect')) {
        reconnectCallCount++;
        // Fail first two (initial + forced retry), succeed on third
        if (reconnectCallCount <= 2) return Promise.resolve({ ok: false, status: 500 });
        return Promise.resolve({ ok: true });
      }
      return Promise.resolve({ ok: true });
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });
    conn.trackSeq('sess-1', 10);

    // Force reconnect — POST fails, triggers checkAndReconnect(true)
    conn.checkAndReconnect(true);
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-def' });
    await vi.runAllTimersAsync();

    // Forced retry also fails
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-ghi' });
    await vi.runAllTimersAsync();
    expect(conn.isConnected()).toBe(false);

    // Third welcome — reconnect POST succeeds
    listener.mockClear();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-jkl' });
    await vi.runAllTimersAsync();

    expect(conn.isConnected()).toBe(true);
    expect(listener).toHaveBeenCalledWith({ type: '_open' });
    warnSpy.mockRestore();
  });

  it('connects immediately on reconnect when seqBySession is empty', () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });

    // Track and then clear — simulates all sessions being closed
    conn.trackSeq('sess-1', 10);
    conn.clearSession('sess-1');

    // Force reconnect — _isReconnect=true but seqBySession is empty
    conn.checkAndReconnect(true);
    mockFetch.mockClear();
    listener.mockClear();

    // New welcome — should skip reconnect POST and connect immediately
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-def' });

    expect(mockFetch).not.toHaveBeenCalled();
    expect(conn.isConnected()).toBe(true);
    expect(listener).toHaveBeenCalledWith({ type: '_open' });
  });

  it('restores tracked sessions on the first connection', () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    conn.connect();

    // Track a session BEFORE welcome (simulating a pre-existing session)
    conn.trackSeq('sess-1', 5);

    // A restored/accepted session needs replay even on the first stream.
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });

    expect(mockFetch).toHaveBeenCalledWith(
      'https://localhost:3100/api/chat/reconnect',
      expect.any(Object),
    );
  });

  it('reconnect URL never includes sessions query param', () => {
    const conn = new SseConnection(createConfig());
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });
    conn.trackSeq('sess-1', 10);

    // Force reconnect
    conn.checkAndReconnect(true);

    // URL should be clean — reconnect is handled via POST, not query param
    const newES = lastES();
    expect(newES.url).toBe('https://localhost:3100/api/chat/events');
  });

  it('detects a 401 when an EventSource cannot establish authentication', async () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: false, status: 401 });
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();

    lastES()._triggerError();
    await vi.advanceTimersByTimeAsync(0);

    expect(mockFetch).toHaveBeenCalledWith(
      'https://localhost:3100/api/auth/check',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(listener).toHaveBeenCalledWith({ type: '_auth_lost' });
    expect(lastES().readyState).toBe(2);
    conn.disconnect();
  });

  it('checkAndReconnect(false) is no-op when connected', () => {
    const conn = new SseConnection(createConfig());
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });

    const count = MockEventSource.instances.length;
    conn.checkAndReconnect(false);

    // Should NOT create a new EventSource
    expect(MockEventSource.instances.length).toBe(count);
  });

  it('fences an old ordinary ACK failure from a reselected subscription generation', async () => {
    const interests = new Map([['a', 'first']]);
    let failAck!: (error: Error) => void;
    const fetch = vi.fn((url: string) =>
      url.endsWith('/session-event-applied')
        ? new Promise<Response>((_resolve, reject) => {
            failAck = reject;
          })
        : Promise.resolve(Response.json({ applied: true })),
    );
    const conn = new SseConnection(
      createConfig({
        fetch,
        sessionInterest: {
          has: (id) => interests.has(id),
          sessions: () => [...interests.keys()],
          generation: (id) => interests.get(id),
          accepts: () => true,
        },
      }),
    );
    conn.connect();
    lastES()._emit('welcome', { connectionId: 'ordinary-ack' });
    conn.trackSeq('a', 0);
    conn.commitTranscriptCursor('a', 5);
    await vi.waitFor(() => expect(failAck).toBeTypeOf('function'));
    interests.delete('a');
    conn.clearSession('a');
    interests.set('a', 'second');
    conn.trackSeq('a', 0);
    failAck(Error('obsolete acknowledgement'));
    await vi.advanceTimersByTimeAsync(0);
    expect(MockEventSource.instances).toHaveLength(1);
    expect(conn.isConnected()).toBe(true);
    conn.disconnect();
  });

  // ─── Session tracking ──────────────────────────────────────────────────

  it('trackSeq / getLastSeq / clearSession', () => {
    const conn = new SseConnection(createConfig());

    conn.trackSeq('sess-1', 5);
    expect(conn.getLastSeq('sess-1')).toBe(5);
    expect(conn.getLastSeq('nonexistent')).toBe(0);

    conn.clearSession('sess-1');
    expect(conn.getLastSeq('sess-1')).toBe(0);
  });

  it('getTrackedSessions returns all tracked session IDs', () => {
    const conn = new SseConnection(createConfig());
    conn.trackSeq('sess-1', 1);
    conn.trackSeq('sess-2', 2);

    expect(conn.getTrackedSessions()).toEqual(expect.arrayContaining(['sess-1', 'sess-2']));
  });

  // ─── Suspend ──────────────────────────────────────────────────────────────

  it('sendSuspend posts to suspend endpoint when connected', () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });
    conn.trackSeq('sess-1', 42);

    conn.sendSuspend();

    expect(mockFetch).toHaveBeenCalledWith(
      'https://localhost:3100/api/chat/suspend',
      expect.objectContaining({
        method: 'POST',
        keepalive: true,
        headers: { 'Content-Type': 'application/json', 'X-Connection-ID': 'conn-abc' },
        body: expect.stringContaining('sess-1'),
      }),
    );
  });

  it.each(['network', 'http'])(
    'recovers after a %s suspend failure without a chat error',
    async (failure) => {
      const doc = new EventTarget();
      Object.assign(doc, { visibilityState: 'hidden' });
      vi.stubGlobal('document', doc);
      vi.stubGlobal('addEventListener', vi.fn());
      vi.stubGlobal('removeEventListener', vi.fn());
      const beacon = vi.fn();
      vi.stubGlobal('navigator', { sendBeacon: beacon });
      const fetch = vi.fn((url: string, _init?: RequestInit) => {
        if (url.endsWith('/suspend'))
          return failure === 'network'
            ? Promise.reject(new TypeError('Load failed'))
            : Promise.resolve({ ok: false, status: 404 } as Response);
        return Promise.resolve({ ok: true } as Response);
      });
      const conn = new SseConnection(createConfig({ fetch, suspendUrl: '/api/sessions/suspend' }));
      const listener = vi.fn();
      conn.onMessage(listener);
      try {
        conn.connect();
        const es = lastES();
        es._emit('welcome', { connectionId: 'conn-abc' });
        conn.trackSeq('sess-1', 42);
        listener.mockClear();
        doc.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(0);
        expect(listener).not.toHaveBeenCalled();
        expect(conn.getLastSeq('sess-1')).toBe(42);

        Object.assign(doc, { visibilityState: 'visible' });
        doc.dispatchEvent(new Event('visibilitychange'));
        const probe = fetch.mock.calls.find(([url]) => url.endsWith('/probe'));
        expect(probe).toBeDefined();
        es._emit('message', { type: '_probe', nonce: JSON.parse(String(probe![1]?.body)).nonce });
        await vi.advanceTimersByTimeAsync(0);
        const reconnect = fetch.mock.calls.find(([url]) => url.endsWith('/reconnect'));
        expect(reconnect).toBeDefined();
        expect(JSON.parse(String(reconnect![1]?.body))).toMatchObject({
          sessions: [{ sessionId: 'sess-1', lastSeq: 42 }],
        });
        expect(reconnect![1]?.keepalive).toBeUndefined();
        expect(conn.isConnected()).toBe(true);
        expect(listener.mock.calls.some(([message]) => message.type === 'error')).toBe(false);
        expect(beacon).not.toHaveBeenCalled();
      } finally {
        conn.disconnect();
        vi.unstubAllGlobals();
      }
    },
  );

  it('sendSuspend is no-op with no tracked sessions', () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    const conn = new SseConnection(createConfig({ fetch: mockFetch }));
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });

    conn.sendSuspend();

    expect(mockFetch).not.toHaveBeenCalled();
  });
});

it('forwards only exact authoritative interrupt rejection identity, never fabricating a receipt on lost response', async () => {
  for (const outcome of ['exact', 'wrong', 'lost']) {
    const fetch =
      outcome === 'lost'
        ? vi.fn().mockRejectedValue(Error('Response lost'))
        : vi.fn().mockResolvedValue({
            ok: false,
            status: 409,
            json: async () => ({
              type: 'session_control_rejected',
              sessionId: 'child',
              control: 'interrupt',
              error: 'Use contributor controls',
              clientMsgId: outcome === 'exact' ? 'submitted' : 'other',
            }),
          });
    const conn = new SseConnection(createConfig({ fetch }));
    const listener = vi.fn();
    conn.onMessage(listener);
    conn.connect();
    lastES()._emit('welcome', { type: 'welcome', protocolVersion: 2, connectionId: 'conn-abc' });
    conn.send({
      type: 'interrupt',
      sessionId: 'child',
      prompt: 'Exact draft',
      clientMsgId: 'submitted',
    });
    await vi.waitFor(() =>
      expect(
        listener.mock.calls.some(([message]) => message.type === 'session_control_rejected'),
      ).toBe(true),
    );
    const rejection = listener.mock.calls.find(
      ([message]) => message.type === 'session_control_rejected',
    )![0];
    if (outcome === 'exact') expect(rejection.clientMsgId).toBe('submitted');
    else expect(rejection).not.toHaveProperty('clientMsgId');
    conn.disconnect();
  }
});
