import { describe, it, expect, vi, beforeEach } from 'vitest';
import { messageIdentity } from '../src/message-identity.js';
import { createMitzoStore, TRANSCRIPT_PAGE_SIZE } from '../src/store.js';
import type { MitzoStoreOptions, MitzoStoreState } from '../src/store.js';
import type { TransportAdapter } from '../src/types.js';
import type { WebSocketLike } from '../src/ws-connection.js';
import { WS_READY_STATE } from '../src/types.js';
import { storedEventToClientMessage } from '@mitzo/protocol';
import { agentMessageTranscriptRow, type AgentMessage } from '@mitzo/protocol';
import { messagesReducer } from '../src/slices/messages.js';
import { INITIAL_TOKENS_STATE } from '../src/slices/tokens.js';
import type { StoreApi } from 'zustand/vanilla';

// ─── Mock WebSocket ─────────────────────────────────────────────────────────

class MockWebSocket implements WebSocketLike {
  readyState = WS_READY_STATE.CONNECTING;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  sent: string[] = [];

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = WS_READY_STATE.CLOSED;
  }

  simulateOpen() {
    this.readyState = WS_READY_STATE.OPEN;
    this.onopen?.({});
  }

  simulateMessage(msg: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }

  simulateClose() {
    this.readyState = WS_READY_STATE.CLOSED;
    this.onclose?.();
  }

  /** Complete the v2 hello/welcome handshake. */
  completeHandshake() {
    this.simulateOpen();
    this.simulateMessage({ type: 'welcome', protocolVersion: 2, connectionId: 'conn-1' });
  }

  parsedSent(): Record<string, unknown>[] {
    return this.sent.map((s) => JSON.parse(s));
  }
}

// ─── Mock transport ─────────────────────────────────────────────────────────

function mockTransport(): TransportAdapter {
  return {
    connectWs: vi.fn(),
    fetch: vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve([]),
      text: () => Promise.resolve(''),
    }),
  };
}

// ─── Helpers ────────────────────────────────────────────────────────────────

let lastWs: MockWebSocket;

function makeOptions(transport?: TransportAdapter): MitzoStoreOptions {
  return {
    transport: transport ?? mockTransport(),
    wsConfig: {
      buildUrl: () => 'ws://localhost:3000/ws',
      createWebSocket: () => {
        lastWs = new MockWebSocket();
        return lastWs;
      },
    },
  };
}

/** Create store and complete the v2 handshake so it's ready to use. */
function createReadyStore(transport?: TransportAdapter) {
  const store = createMitzoStore(makeOptions(transport));
  lastWs.completeHandshake();
  return store;
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('createMitzoStore', () => {
  it.each(['delivered', 'failed', 'newer-live'] as const)(
    'reconciles %s peer receipts through foreground history without losing live updates',
    async (scenario) => {
      const projection = {
        message: {
          messageId: '00000000-0000-4000-8000-000000000001',
          commandId: 'peer-command',
          senderConversationId: 'sender',
          recipientConversationId: 'sess-1',
          text: 'Retained peer text',
          replyTo: null,
          status: 'queued' as const,
          reason: null,
          sequence: 1,
        },
        direction: 'incoming' as const,
        senderName: 'Sender',
        recipientName: 'Receiver',
        timestamp: 100,
      };
      const queued = agentMessageTranscriptRow(projection, 1);
      const transport = mockTransport();
      const store = createReadyStore(transport);
      await store.getState().switchSession('sess-1');
      store.setState((s) => ({ messages: { ...s.messages, messages: [queued] } }));
      let finish!: (response: Response) => void;
      (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) =>
        url.includes('/messages')
          ? new Promise<Response>((resolve) => {
              finish = resolve;
            })
          : Promise.resolve(Response.json([])),
      );
      lastWs.simulateMessage({ type: '_foreground' });
      const status: AgentMessage['status'] = scenario === 'failed' ? 'failed' : 'delivered';
      if (scenario === 'newer-live')
        store.setState((s) => ({
          messages: messagesReducer(s.messages, {
            type: 'AGENT_MESSAGE',
            seq: 9,
            projection: {
              ...projection,
              message: { ...projection.message, status: 'failed', sequence: 3 },
            },
          }),
        }));
      const receipt = {
        ...agentMessageTranscriptRow(
          { ...projection, message: { ...projection.message, status, sequence: 2 } },
          7,
        ),
        startedSeq: 1,
      };
      finish(
        Response.json({
          messages: [
            receipt,
            {
              messageId: 'durable-marker',
              role: 'user',
              startedSeq: 2,
              blocks: [{ blockId: 'marker', blockType: 'text', content: 'Restored while offline' }],
            },
          ],
          current: null,
        }),
      );
      const expected = scenario === 'newer-live' ? 'failed' : status;
      const sequence = scenario === 'newer-live' ? 9 : 7;
      await vi.waitFor(() => {
        expect(
          store
            .getState()
            .messages.messages.some((message) => message.messageId === 'durable-marker'),
        ).toBe(true);
        expect(store.getState().messages.messages[0].agentMessage?.message.status).toBe(expected);
        expect(store.getState().messages.messages[0].agentMessageSeq).toBe(sequence);
      });
      expect(store.getState().messages.messages).toHaveLength(2);
      expect(store.getState().messages.messages[0].startedSeq).toBe(1);
    },
  );
  it('applies a redacted private provenance envelope before its successor without changing transcript content', async () => {
    const store = createReadyStore();
    await store.getState().switchSession('session');
    const messages = store.getState().messages;
    const marker = storedEventToClientMessage({
      type: 'ordinary_reply_source',
      sessionId: 'session',
      seq: 7,
      prevSessionSeq: 0,
      payload: {
        providerThreadId: 'private-thread',
        providerTurnId: 'private-turn',
        futurePrivateValue: 'private-future',
      },
    });
    expect(marker).toEqual({
      type: 'ordinary_reply_source',
      sessionId: 'session',
      seq: 7,
      prevSessionSeq: 0,
    });
    lastWs.simulateMessage(marker);
    expect(store.getState().messages).toBe(messages);
    expect(lastWs.parsedSent()).toContainEqual({
      type: 'session_event_applied',
      sessionId: 'session',
      seq: 7,
    });
    lastWs.simulateMessage({
      type: 'message_start',
      sessionId: 'session',
      seq: 9,
      prevSessionSeq: 7,
      messageId: 'next',
    });
    expect(store.getState().messages.current?.messageId).toBe('next');
    expect(lastWs.parsedSent()).toContainEqual({
      type: 'session_event_applied',
      sessionId: 'session',
      seq: 9,
    });
  });

  it.each(['codex_queue', 'user_message', 'session_end'])(
    'invalidates queue metadata for an active %s event only',
    async (type) => {
      const store = createReadyStore();
      await store.getState().switchSession('queue-session');
      const revision = store.getState().queueRevision;
      expect(revision).toBe(0);
      lastWs.simulateMessage({ type, sessionId: 'another-session', items: [] });
      lastWs.simulateMessage({ type, items: [] });
      expect(store.getState().queueRevision).toBe(revision);
      lastWs.simulateMessage({ type, sessionId: 'queue-session', items: [] });
      expect(store.getState().queueRevision).toBe(revision + 1);
    },
  );

  it('retains injected context when an older history request overlaps an optimistic send', async () => {
    const transport = mockTransport();
    const store = createReadyStore(transport);
    let complete!: (response: unknown) => void;
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const opening = store.getState().switchSession('context-session');
    const text = 'What state are my Strats in?';
    store.getState().sendMessage(text, { contextBlocks: ['Jira Essentials'] });
    const messageId = store.getState().messages.messages[0].messageId;
    const expanded = `The user has attached the following reference files for this message.\nUse them to inform your response.\n\n<context name="Jira Essentials" source="routing.md">\nMaintained Jira route\n</context>\n\n---CONTEXT_END---\n${text}`;
    complete({
      ok: true,
      json: async () => [
        {
          messageId,
          role: 'user',
          contextBlocks: ['Jira Essentials'],
          blocks: [{ blockId: 'text', blockType: 'text', content: expanded }],
        },
      ],
      text: async () => '',
    });
    await opening;
    expect(store.getState().messages.messages).toHaveLength(1);
    expect(store.getState().messages.messages[0].blocks[0].content).toBe(text);
    expect(store.getState().messages.messages[0].contextInjections?.[0].content).toBe(
      'Maintained Jira route',
    );
  });

  it('creates a store with initial state', () => {
    const store = createMitzoStore(makeOptions());
    const state = store.getState();

    expect(state.sessions.active).toBeNull();
    expect(state.messages.messages).toHaveLength(0);
    expect(state.messages.running).toBe(false);
    expect(state.messages.current).toBeNull();
    expect(state.connection.status).toBeDefined();
    expect(state.tasks.tree).toHaveLength(0);
    expect(state.sendError).toBeNull();
  });

  it('exposes action methods on the state', () => {
    const store = createMitzoStore(makeOptions());
    const state = store.getState();

    expect(typeof state.dispatchMessages).toBe('function');
    expect(typeof state.switchSession).toBe('function');
    expect(typeof state.newSession).toBe('function');
    expect(typeof state.sendMessage).toBe('function');
    expect(typeof state.stopGeneration).toBe('function');
    expect(typeof state.respondToPermission).toBe('function');
    expect(typeof state.setMode).toBe('function');
    expect(typeof state.setModel).toBe('function');
  });

  it('connects to WS and completes v2 handshake on creation', () => {
    createMitzoStore(makeOptions());
    const ws = lastWs;
    ws.simulateOpen();

    expect(ws.parsedSent()).toContainEqual({ type: 'hello', protocolVersion: 2 });
  });

  it('does not open the initial transport while authentication starts invalidated', () => {
    const options = makeOptions();
    const createWebSocket = vi.spyOn(options.wsConfig, 'createWebSocket');
    const store = createMitzoStore({ ...options, initiallyAuthenticated: false });

    expect(createWebSocket).not.toHaveBeenCalled();

    store.getState().restoreAuthentication();
    expect(createWebSocket).toHaveBeenCalledOnce();
  });

  it('preserves the persisted SSE outbox until startup authentication succeeds', async () => {
    const prompt = {
      type: 'send',
      sessionId: null,
      clientMsgId: 'persisted-startup',
      prompt: 'resume after reload',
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
    const eventSource = {
      readyState: 0,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      close: vi.fn(),
      onerror: null,
      onmessage: null,
    } as unknown as EventSource;
    const store = createMitzoStore({
      ...makeOptions(),
      initiallyAuthenticated: false,
      sseConfig: {
        baseUrl: 'https://localhost:3100',
        fetch,
        outboxStorage: storage,
        createEventSource: () => eventSource,
      },
    });

    await Promise.resolve();
    expect(fetch).not.toHaveBeenCalled();
    expect(storage.setItem).not.toHaveBeenCalled();

    store.getState().restoreAuthentication();
    await Promise.resolve();
    expect(fetch).toHaveBeenCalledWith(
      'https://localhost:3100/api/chat/send',
      expect.objectContaining({ body: JSON.stringify(prompt) }),
    );
  });

  it('sets connection status to connected after welcome', () => {
    const store = createReadyStore();
    expect(store.getState().connection.status).toBe('connected');
  });
});

describe('switchSession', () => {
  it('recovers the assigned new chat on a surviving foreground stream', async () => {
    vi.useFakeTimers();
    let visibility = 'visible';
    const browserListeners = new Map<string, () => void>();
    vi.stubGlobal('document', {
      get visibilityState() {
        return visibility;
      },
      addEventListener: (type: string, listener: () => void) =>
        browserListeners.set(type, listener),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal('addEventListener', vi.fn());
    vi.stubGlobal('removeEventListener', vi.fn());
    let welcome!: (event: MessageEvent) => void;
    const source = {
      addEventListener: (type: string, listener: (event: MessageEvent) => void) => {
        if (type === 'welcome') welcome = listener;
      },
      removeEventListener: vi.fn(),
      close: vi.fn(),
      onmessage: null as ((event: MessageEvent) => void) | null,
      onerror: null,
    };
    const emit = (message: Record<string, unknown>) =>
      source.onmessage?.(new MessageEvent('message', { data: JSON.stringify(message) }));
    // Keep mode hydration delayed until foreground recovery. Initial send
    // acceptance now attaches immediately, before that lifecycle transition.
    let recovering = false;
    const fetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/probe'))
        emit({ type: '_probe', nonce: JSON.parse(String(init?.body)).nonce });
      if (url.endsWith('/reconnect') && recovering)
        emit({ type: 'mode_changed', sessionId: 'assigned', mode: 'ask' });
      if (url.endsWith('/send')) {
        const body = JSON.parse(String(init?.body));
        return {
          ok: true,
          status: 202,
          json: async () => ({
            accepted: true,
            clientMsgId: body.clientMsgId,
            sessionId: 'assigned',
          }),
        };
      }
      return { ok: true };
    });
    const store = createMitzoStore({
      ...makeOptions(),
      sseConfig: {
        baseUrl: '',
        fetch,
        createEventSource: () => source as unknown as EventSource,
      },
    });
    try {
      welcome(new MessageEvent('welcome', { data: JSON.stringify({ connectionId: 'surviving' }) }));
      store.getState().newSession();
      store.getState().sendMessage('Start this chat');
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getState().sessions.active).toBe('assigned');
      expect(store.getState().modeChangeReady).toBe(false);
      visibility = 'hidden';
      browserListeners.get('visibilitychange')?.();
      await vi.advanceTimersByTimeAsync(0);
      fetch.mockClear();
      recovering = true;
      visibility = 'visible';
      browserListeners.get('visibilitychange')?.();
      await vi.advanceTimersByTimeAsync(0);
      const switches = fetch.mock.calls.filter(([url]) => String(url).endsWith('/switch'));
      expect(switches).toHaveLength(1);
      expect(JSON.parse(String(switches[0][1]?.body))).toMatchObject({ sessionId: 'assigned' });
      expect(store.getState().modeChangeReady).toBe(true);
    } finally {
      store.getState().invalidateAuthentication();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('keeps a streaming response intact when an HTTP control fails', async () => {
    const store = createReadyStore();
    await store.getState().switchSession('selected');
    lastWs.simulateMessage({ type: 'session_switched', sessionId: 'selected', mode: 'agent' });
    lastWs.simulateMessage({ type: 'message_start', sessionId: 'selected', messageId: 'answer' });
    lastWs.simulateMessage({
      type: 'block_start',
      sessionId: 'selected',
      blockId: 'text',
      blockType: 'text',
    });
    lastWs.simulateMessage({
      type: 'block_delta',
      sessionId: 'selected',
      blockId: 'text',
      delta: 'preserved',
    });
    lastWs.simulateMessage({
      type: 'session_state_changed',
      sessionId: 'selected',
      state: 'running',
    });
    const messages = store.getState().messages;
    lastWs.simulateMessage({
      type: '_control_error',
      operation: 'switch',
      sessionId: 'selected',
      error: 'Route unavailable',
    });
    expect(store.getState().messages).toBe(messages);
    expect(store.getState().messages.running).toBe(true);
    expect(store.getState().messages.current?.blocks.get('text')?.content).toBe('preserved');
    expect(store.getState().sendError).toBe('Route unavailable');
    lastWs.simulateMessage({ type: '_control_error', operation: 'suspend', error: 'Backgrounded' });
    expect(store.getState().messages).toBe(messages);
    lastWs.simulateMessage({
      type: '_control_error',
      operation: 'switch',
      sessionId: 'other',
      error: 'Old view',
    });
    expect(store.getState().sendError).toBe('Route unavailable');
  });

  it('commits the transcript cursor and drains a successor buffered during opening', async () => {
    const transport = mockTransport();
    let resolveHistory!: (value: unknown) => void;
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) =>
      url.includes('transcript=1')
        ? new Promise((resolve) => {
            resolveHistory = resolve;
          })
        : Promise.resolve({ ok: true, json: () => Promise.resolve([]) }),
    );
    const store = createReadyStore(transport);
    const opening = store.getState().switchSession('sess-1');
    lastWs.simulateMessage({
      type: 'message_start',
      sessionId: 'sess-1',
      messageId: 'next',
      seq: 8,
      prevSessionSeq: 7,
    });
    expect(store.getState().messages.current).toBeNull();
    resolveHistory({
      ok: true,
      json: () => Promise.resolve({ messages: [], current: null, currents: [], cursor: 7 }),
    });
    await opening;
    expect(store.getState().messages.current?.messageId).toBe('next');
    expect(lastWs.parsedSent()).toContainEqual({
      type: 'session_event_applied',
      sessionId: 'sess-1',
      seq: 8,
    });
  });

  it('does not acknowledge a zero cursor as a durable event', async () => {
    const transport = mockTransport();
    (transport.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ messages: [], current: null, currents: [], cursor: 0 }),
    });
    const store = createReadyStore(transport);
    await store.getState().switchSession('empty-session');
    expect(lastWs.parsedSent()).not.toContainEqual({
      type: 'session_event_applied',
      sessionId: 'empty-session',
      seq: 0,
    });
  });

  it('keeps a running state event that arrives while the transcript request is pending', async () => {
    const transport = mockTransport();
    let resolveHistory!: (value: unknown) => void;
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) =>
      url.includes('transcript=1')
        ? new Promise((resolve) => {
            resolveHistory = resolve;
          })
        : Promise.resolve({ ok: true, json: () => Promise.resolve([]) }),
    );
    const store = createReadyStore(transport);
    const opening = store.getState().switchSession('sess-1');
    lastWs.simulateMessage({
      type: 'session_state_changed',
      sessionId: 'sess-1',
      state: 'running',
    });
    expect(store.getState().messages.running).toBe(true);
    resolveHistory({
      ok: true,
      json: () => Promise.resolve({ messages: [], current: null, currents: [], cursor: 4 }),
    });
    await opening;
    expect(store.getState().messages.running).toBe(true);
  });

  it('opens attributed active turns as currents and replays a newer live suffix', async () => {
    const provenance = {
      seatId: 'architect',
      configRevision: 1,
      accountProfileRevision: 'account-1',
      seatProfileRevision: 'profile-1',
      contextGrantRevision: 1,
      authorityGrantRevision: 1,
      isolationDomainId: 'domain-1',
      isolationDomainRevision: 1,
    };
    const transport = mockTransport();
    let resolveHistory!: (value: unknown) => void;
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) =>
      url.includes('transcript=1')
        ? new Promise((resolve) => {
            resolveHistory = resolve;
          })
        : Promise.resolve({ ok: true, json: () => Promise.resolve([]) }),
    );
    const store = createReadyStore(transport);
    const opening = store.getState().switchSession('sess-1');
    lastWs.simulateMessage({
      type: 'block_delta',
      sessionId: 'sess-1',
      seq: 8,
      seatId: 'architect',
      symposiumProvenance: provenance,
      messageId: 'a1',
      blockId: 'b0',
      delta: ' suffix',
    });
    resolveHistory({
      ok: true,
      json: () =>
        Promise.resolve({
          cursor: 7,
          messages: [],
          current: null,
          currents: [
            {
              messageId: 'a1',
              startedSeq: 1,
              symposiumProvenance: provenance,
              blocks: [{ blockId: 'b0', blockType: 'text', content: 'prefix', done: false }],
            },
          ],
        }),
    });
    await opening;
    expect(
      store.getState().messages.currentByMessage[messageIdentity('a1', provenance)].blocks.get('b0')
        ?.content,
    ).toBe('prefix suffix');
    expect(store.getState().messages.messages).toEqual([]);
    expect(store.getState().messages.resyncRequired).toBe(false);
  });
  it('establishes a zero cursor so a missing predecessor can request a bounded reconnect snapshot', async () => {
    vi.useFakeTimers();
    try {
      const store = createReadyStore();
      await store.getState().switchSession('session-existing');
      const first = lastWs;
      first.simulateMessage({
        type: 'block_delta',
        sessionId: 'session-existing',
        seq: 9,
        prevSessionSeq: 5,
        messageId: 'reply',
        blockId: 'b0',
        delta: 'late',
      });
      vi.advanceTimersByTime(15_000);
      expect(lastWs).not.toBe(first);
      lastWs.completeHandshake();
      expect(lastWs.parsedSent()).toContainEqual({
        type: 'reconnect',
        supportsAppliedCursor: true,
        sessions: [
          { sessionId: 'session-existing', lastSeq: 0, subscriptionId: expect.any(String) },
        ],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('updates active session and resets messages', async () => {
    const store = createReadyStore();

    store.getState().dispatchMessages({
      type: 'USER_SEND',
      text: 'hello',
      clientMsgId: 'c1',
    });
    expect(store.getState().messages.messages).toHaveLength(1);

    await store.getState().switchSession('session-abc');

    expect(store.getState().sessions.active).toBe('session-abc');
    expect(store.getState().messages.messages).toHaveLength(0);
  });

  it('fetches messages for the session via API', async () => {
    const transport = mockTransport();
    const msgs = [
      {
        messageId: 'm1',
        role: 'assistant',
        blocks: [{ blockId: 'b1', blockType: 'text', content: 'hi' }],
      },
    ];
    (transport.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(msgs),
      text: () => Promise.resolve(''),
    });

    const store = createReadyStore(transport);
    await store.getState().switchSession('session-abc');

    // Opening reads only the newest screenful.
    expect(transport.fetch).toHaveBeenCalledWith(
      `/api/sessions/session-abc/messages?transcript=1&limit=${TRANSCRIPT_PAGE_SIZE}`,
      expect.objectContaining({ credentials: 'include' }),
    );
    expect(store.getState().messages.messages).toHaveLength(1);
    expect(store.getState().messages.messages[0].messageId).toBe('m1');
  });

  it('sends switch_session over WS', async () => {
    const store = createReadyStore();
    await store.getState().switchSession('session-abc');

    expect(lastWs.parsedSent()).toContainEqual({
      type: 'switch_session',
      clientManagedWatches: true,
      sessionId: 'session-abc',
    });
  });

  it('resets progress state on session switch', async () => {
    const store = createReadyStore();
    store.setState({
      progress: {
        blocks: { 'tool-1': { done: 3, total: 5, label: 'Build' } },
        toolIndex: { 'call-1': 'tool-1' },
      },
    });
    expect(Object.keys(store.getState().progress.blocks)).toHaveLength(1);

    await store.getState().switchSession('session-abc');

    expect(store.getState().progress.blocks).toEqual({});
    expect(store.getState().progress.toolIndex).toEqual({});
  });

  it('filters events from non-active sessions after switch', async () => {
    const store = createReadyStore();
    await store.getState().switchSession('session-b');

    // Events tagged with session-a should be ignored
    lastWs.simulateMessage({
      type: 'message_start',
      messageId: 'a-msg',
      sessionId: 'session-a',
    });

    expect(store.getState().messages.current).toBeNull();
    expect(store.getState().messages.messages).toHaveLength(0);
  });
});

describe('newSession', () => {
  it.each(['observed', 'unknown'] as const)(
    'resets prior %s native token state and permits durable hydration in a new conversation',
    async (sessionTotalStatus) => {
      const transport = mockTransport();
      vi.mocked(transport.fetch).mockImplementation(async (url) => ({
        ok: true,
        json: async () => (url.endsWith('/meta') ? { numTurns: 2, totalTokens: 1800 } : []),
      }));
      const store = createReadyStore(transport);
      const nativeTotal = sessionTotalStatus === 'observed' ? 24600 : 0;
      lastWs.simulateMessage({ type: 'session_id', sessionId: 'codex-old' });
      lastWs.simulateMessage({
        type: 'token_update',
        sessionId: 'codex-old',
        agentContext: 12300,
        contextCeiling: 128000,
        sessionTotal: nativeTotal,
        sessionTotalStatus,
        numTurns: 3,
        turnIndex: 3,
        numCompactions: 1,
      });
      expect(store.getState().tokens.sessionTotalStatus).toBe(sessionTotalStatus);
      lastWs.simulateMessage({
        type: 'session_switched',
        sessionId: 'codex-old',
        tokens: { input: 300, output: 400 },
      });
      await store.getState().fetchSessionMeta('codex-old');
      expect(store.getState().tokens.sessionTotal).toBe(nativeTotal);

      store.getState().newSession();
      expect(store.getState().tokens).toEqual(INITIAL_TOKENS_STATE);

      store.getState().sendMessage('new conversation', { model: 'claude-sonnet' });
      lastWs.simulateMessage({ type: 'session_id', sessionId: 'claude-new' });
      lastWs.simulateMessage({
        type: 'session_switched',
        sessionId: 'claude-new',
        tokens: { input: 300, output: 400, cacheRead: 200, cacheCreation: 100 },
      });
      expect(store.getState().tokens.sessionTotal).toBe(1000);
      await store.getState().fetchSessionMeta('claude-new');
      expect(store.getState().tokens).toMatchObject({
        sessionTotal: 1800,
        numTurns: 2,
        turnIndex: 2,
      });
      expect(store.getState().tokens.sessionTotalStatus).toBeUndefined();
    },
  );

  it('clears active session and resets messages', () => {
    const store = createReadyStore();
    store.setState((s) => ({
      sessions: { ...s.sessions, active: 'old-session' },
    }));

    store.getState().newSession();

    expect(store.getState().sessions.active).toBeNull();
    expect(store.getState().messages.messages).toHaveLength(0);
  });

  it('sends switch_session with null to clear server-side active', () => {
    const store = createReadyStore();
    store.getState().newSession();

    expect(lastWs.parsedSent()).toContainEqual({
      type: 'switch_session',
      clientManagedWatches: true,
      sessionId: null,
    });
  });

  it('resets progress state on new session', () => {
    const store = createReadyStore();
    store.setState({
      progress: {
        blocks: { 'tool-1': { done: 2, total: 4, label: 'Test' } },
        toolIndex: { 'call-1': 'tool-1' },
      },
    });
    expect(Object.keys(store.getState().progress.blocks)).toHaveLength(1);

    store.getState().newSession();

    expect(store.getState().progress.blocks).toEqual({});
    expect(store.getState().progress.toolIndex).toEqual({});
  });

  it('clears WS pending sends to prevent cross-session message leaks', () => {
    vi.useFakeTimers();
    try {
      const store = createMitzoStore(makeOptions());
      const ws1 = lastWs;
      ws1.completeHandshake();

      // Complete a turn so running=false
      store.getState().sendMessage('hello');
      lastWs.simulateMessage({ type: 'session_id', sessionId: 'sess-old' });
      lastWs.simulateMessage({ type: 'session_end', sessionId: 'sess-old' });
      expect(store.getState().messages.running).toBe(false);

      // WS dies (iOS background)
      ws1.simulateClose();

      // User sends while WS is down and running=false → goes to connection.pendingSends
      store.getState().sendMessage('stale message');
      expect(store.getState().sendError).toBeNull(); // confirms message was queued, not dropped

      // User starts a new session — should clear the WS queue
      store.getState().newSession();

      // WS reconnects (default reconnectDelayMs is 500ms)
      vi.advanceTimersByTime(600);
      const ws2 = lastWs;
      expect(ws2).not.toBe(ws1); // verify a new WS was created
      ws2.completeHandshake();

      // The stale message should NOT have been flushed to the new session
      const flushed = ws2
        .parsedSent()
        .filter((m) => m.type === 'send' && m.prompt === 'stale message');
      expect(flushed).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('isolates new session from old session messages via sessionId filter', async () => {
    const store = createReadyStore();
    await store.getState().switchSession('old-session');

    store.getState().newSession();

    // Messages tagged with old-session should be filtered out since
    // currentSessionId is now undefined (no active session)
    lastWs.simulateMessage({
      type: 'message_start',
      messageId: 'old-msg',
      sessionId: 'old-session',
    });

    expect(store.getState().messages.messages).toHaveLength(0);
    expect(store.getState().messages.current).toBeNull();
  });
});

describe('reconnect recovery', () => {
  it('restores a replacement snapshot when the previously streaming reply completes during restore', async () => {
    const transport = mockTransport();
    let resolveRestore!: (value: unknown) => void;
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.includes('throughSeq=7'))
        return new Promise((resolve) => {
          resolveRestore = resolve;
        });
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });
    const store = createReadyStore(transport);
    await store.getState().switchSession('sess-1');
    lastWs.simulateMessage({
      type: 'message_start',
      sessionId: 'sess-1',
      messageId: 'reply',
      seq: 1,
    });
    lastWs.simulateMessage({
      type: 'block_start',
      sessionId: 'sess-1',
      messageId: 'reply',
      blockId: 'text',
      blockType: 'text',
      seq: 2,
    });
    lastWs.simulateMessage({
      type: 'block_delta',
      sessionId: 'sess-1',
      messageId: 'reply',
      blockId: 'text',
      delta: 'reply text',
      seq: 3,
    });
    expect(store.getState().messages.current?.messageId).toBe('reply');
    lastWs.simulateMessage({
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 7,
      cursorValid: false,
      state: 'running',
    });
    lastWs.simulateMessage({
      type: 'message_end',
      sessionId: 'sess-1',
      messageId: 'reply',
      seq: 8,
    });
    lastWs.simulateMessage({ type: 'session_end', sessionId: 'sess-1', seq: 9 });
    resolveRestore({
      ok: true,
      json: () =>
        Promise.resolve({
          messages: [
            {
              messageId: 'input',
              role: 'user',
              blocks: [{ blockId: 'input-text', blockType: 'text', content: 'hello' }],
            },
          ],
          current: {
            messageId: 'reply',
            blocks: [{ blockId: 'text', blockType: 'text', content: 'reply text', done: false }],
          },
        }),
    });
    await vi.waitFor(() => expect(store.getState().historyLoading).toBe(false));
    expect(store.getState().historyError).toBeNull();
    expect(store.getState().messages.messages.map((message) => message.messageId)).toEqual([
      'input',
      'reply',
    ]);
    expect(store.getState().messages.messages[1].blocks[0].content).toBe('reply text');
    expect(store.getState().messages.running).toBe(false);
  });

  it('replays a late delta and terminal after a bounded cursor that already includes a follow-up user', async () => {
    const transport = mockTransport();
    let releaseRestore!: (value: unknown) => void;
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.includes('throughSeq=5'))
        return new Promise((resolve) => {
          releaseRestore = resolve;
        });
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });
    const store = createReadyStore(transport);
    await store.getState().switchSession('sess-1');
    lastWs.simulateMessage({
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 5,
      cursorValid: true,
      state: 'running',
    });
    lastWs.simulateMessage({
      type: 'block_delta',
      sessionId: 'sess-1',
      messageId: 'assistant',
      blockId: 'partial',
      blockType: 'text',
      delta: 'after',
      seq: 6,
    });
    lastWs.simulateMessage({ type: 'session_end', sessionId: 'sess-1', seq: 7 });
    releaseRestore({
      ok: true,
      json: () =>
        Promise.resolve({
          messages: [
            {
              messageId: 'initial',
              role: 'user',
              startedSeq: 1,
              blocks: [{ blockId: 'u1', blockType: 'text', content: 'start' }],
            },
            {
              messageId: 'followup',
              role: 'user',
              startedSeq: 5,
              blocks: [{ blockId: 'u2', blockType: 'text', content: 'interrupt' }],
            },
          ],
          current: {
            messageId: 'assistant',
            startedSeq: 2,
            blocks: [{ blockId: 'partial', blockType: 'text', content: 'before ', done: false }],
          },
        }),
    });

    await vi.waitFor(() => expect(store.getState().historyLoading).toBe(false));
    expect(store.getState().messages.current).toBeNull();
    expect(store.getState().messages.messages.map(({ messageId }) => messageId)).toEqual([
      'initial',
      'assistant',
      'followup',
    ]);
    expect(store.getState().messages.messages[1].blocks[0].content).toBe('before after');
  });

  it('applies the same bounded streaming transcript through SSE', async () => {
    const transport = mockTransport();
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            url.includes('throughSeq=7')
              ? {
                  messages: [],
                  current: {
                    messageId: 'a1',
                    blocks: [
                      { blockId: 'b1', blockType: 'text', content: 'reopened', done: false },
                    ],
                  },
                }
              : [],
          ),
      }),
    );
    let welcome!: (event: MessageEvent) => void;
    const source = {
      readyState: 1,
      addEventListener: vi.fn((type: string, listener: (event: MessageEvent) => void) => {
        if (type === 'welcome') welcome = listener;
      }),
      removeEventListener: vi.fn(),
      close: vi.fn(),
      onmessage: null as ((event: MessageEvent) => void) | null,
      onerror: null,
    };
    const store = createMitzoStore({
      ...makeOptions(transport),
      sseConfig: {
        baseUrl: '',
        fetch: vi.fn().mockResolvedValue({ ok: true }),
        createEventSource: () => source as unknown as EventSource,
      },
    });
    welcome(
      new MessageEvent('welcome', {
        data: JSON.stringify({ type: 'welcome', connectionId: 'c1' }),
      }),
    );
    await store.getState().switchSession('sess-1');
    source.onmessage?.(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'session_reconnect_snapshot',
          sessionId: 'sess-1',
          cursor: 7,
          cursorValid: true,
          state: 'running',
        }),
      }),
    );

    await vi.waitFor(() => expect(store.getState().messages.current?.messageId).toBe('a1'));
    expect(store.getState().messages.current?.blocks.get('b1')?.content).toBe('reopened');
  });

  it('restores a typed in-flight turn without treating its blocks as finished history', async () => {
    const transport = mockTransport();
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            url.includes('throughSeq=7')
              ? {
                  messages: [{ messageId: 'u1', role: 'user', blocks: [] }],
                  current: {
                    messageId: 'a1',
                    blocks: [
                      {
                        blockId: 'thinking',
                        blockType: 'thinking',
                        content: 'considering',
                        done: true,
                      },
                      { blockId: 'text', blockType: 'text', content: 'partial', done: false },
                    ],
                  },
                }
              : [],
          ),
      }),
    );
    const store = createReadyStore(transport);
    await store.getState().switchSession('sess-1');

    lastWs.simulateMessage({
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 7,
      cursorValid: true,
      state: 'running',
    });

    await vi.waitFor(() => expect(store.getState().messages.current?.messageId).toBe('a1'));
    expect(store.getState().messages.messages.map((message) => message.messageId)).toEqual(['u1']);
    expect(store.getState().messages.current?.blocks.get('thinking')).toMatchObject({
      content: 'considering',
      done: true,
    });
    expect(store.getState().messages.current?.blocks.get('text')).toMatchObject({
      content: 'partial',
      done: false,
    });
  });

  it('restores two seat currents before replaying post-cursor events for each seat', async () => {
    const provenance = (seatId: string) => ({
      seatId,
      configRevision: 1,
      accountProfileRevision: 'account-1',
      seatProfileRevision: 'profile-1',
      contextGrantRevision: 1,
      authorityGrantRevision: 1,
      isolationDomainId: 'domain-1',
      isolationDomainRevision: 1,
      membershipGeneration: 1,
    });
    const transport = mockTransport();
    let resolveRestore!: (value: unknown) => void;
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) =>
      url.includes('throughSeq=7')
        ? new Promise((resolve) => {
            resolveRestore = resolve;
          })
        : Promise.resolve({ ok: true, json: () => Promise.resolve([]) }),
    );
    const store = createReadyStore(transport);
    await store.getState().switchSession('sess-1');
    lastWs.simulateMessage({
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 7,
      cursorValid: false,
      state: 'running',
    });
    lastWs.simulateMessage({
      type: 'block_delta',
      sessionId: 'sess-1',
      seq: 8,
      seatId: 'architect',
      symposiumProvenance: provenance('architect'),
      messageId: 'a1',
      blockId: 'b0',
      delta: ' suffix',
    });
    lastWs.simulateMessage({
      type: 'session_end',
      sessionId: 'sess-1',
      seq: 9,
      seatId: 'reviewer',
      symposiumProvenance: provenance('reviewer'),
    });
    resolveRestore({
      ok: true,
      json: () =>
        Promise.resolve({
          messages: [],
          current: null,
          currents: ['architect', 'reviewer'].map((seatId, index) => ({
            messageId: `a${index + 1}`,
            startedSeq: index + 1,
            symposiumProvenance: provenance(seatId),
            blocks: [{ blockId: 'b0', blockType: 'text', content: seatId, done: false }],
          })),
        }),
    });
    await vi.waitFor(() => expect(store.getState().historyLoading).toBe(false));
    expect(
      store
        .getState()
        .messages.currentByMessage[messageIdentity('a1', provenance('architect'))].blocks.get('b0')
        ?.content,
    ).toBe('architect suffix');
    expect(
      store.getState().messages.currentByMessage[messageIdentity('a2', provenance('reviewer'))],
    ).toBeUndefined();
    expect(store.getState().messages.messages).toMatchObject([
      { messageId: 'a2', symposiumProvenance: { seatId: 'reviewer' } },
    ]);
    expect(store.getState().messages.resyncRequired).toBe(false);
  });

  it('keeps the existing transcript when bounded REST reports ambiguous seat currents', async () => {
    const provenance = {
      seatId: 'reviewer',
      configRevision: 1,
      accountProfileRevision: 'account-1',
      seatProfileRevision: 'profile-1',
      contextGrantRevision: 1,
      authorityGrantRevision: 1,
      isolationDomainId: 'domain-1',
      isolationDomainRevision: 1,
    };
    const transport = mockTransport();
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            url.includes('throughSeq=7')
              ? {
                  messages: [],
                  current: null,
                  currents: ['a1', 'a2'].map((messageId) => ({
                    messageId,
                    symposiumProvenance: provenance,
                    blocks: [],
                  })),
                }
              : [],
          ),
      }),
    );
    const store = createReadyStore(transport);
    await store.getState().switchSession('sess-1');
    store.setState((state) => ({
      messages: {
        ...state.messages,
        messages: [{ messageId: 'visible', role: 'assistant', blocks: [] }],
      },
    }));
    lastWs.simulateMessage({
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 7,
      cursorValid: false,
      state: 'running',
    });
    await vi.waitFor(() => expect(store.getState().historyError).toMatch(/restore/i));
    expect(store.getState().messages.messages.map((message) => message.messageId)).toEqual([
      'visible',
    ]);
    expect(store.getState().messages.currentByMessage).toEqual({});
  });

  it('keeps newer live deltas when the bounded snapshot has the same message ID', async () => {
    const transport = mockTransport();
    let resolveRestore!: (value: unknown) => void;
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.includes('throughSeq=7'))
        return new Promise((resolve) => {
          resolveRestore = resolve;
        });
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });
    const store = createReadyStore(transport);
    await store.getState().switchSession('sess-1');
    lastWs.simulateMessage({
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 7,
      cursorValid: false,
      state: 'running',
    });
    lastWs.simulateMessage({ type: 'message_start', sessionId: 'sess-1', messageId: 'a1', seq: 8 });
    lastWs.simulateMessage({
      type: 'block_start',
      sessionId: 'sess-1',
      messageId: 'a1',
      blockId: 'b1',
      blockType: 'text',
      seq: 9,
    });
    lastWs.simulateMessage({
      type: 'block_delta',
      sessionId: 'sess-1',
      messageId: 'a1',
      blockId: 'b1',
      delta: 'newer text',
      seq: 10,
    });
    resolveRestore({
      ok: true,
      json: () =>
        Promise.resolve({
          messages: [],
          current: {
            messageId: 'a1',
            blocks: [{ blockId: 'b1', blockType: 'text', content: 'older', done: false }],
          },
        }),
    });

    await vi.waitFor(() => expect(store.getState().historyLoading).toBe(false));
    expect(store.getState().messages.current?.blocks.get('b1')?.content).toBe('newer text');
  });

  it('replays post-cursor live blocks over the durable partial prefix after a delayed restore', async () => {
    const transport = mockTransport();
    let resolveRestore!: (value: unknown) => void;
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.includes('throughSeq=7'))
        return new Promise((resolve) => {
          resolveRestore = resolve;
        });
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });
    const store = createReadyStore(transport);
    await store.getState().switchSession('sess-1');
    lastWs.simulateMessage({
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 7,
      cursorValid: false,
      state: 'running',
    });
    // The client has no block A yet: these actions are ignored by the live reducer.
    lastWs.simulateMessage({
      type: 'block_delta',
      sessionId: 'sess-1',
      messageId: 'a1',
      blockId: 'a',
      delta: ' suffix',
      seq: 8,
    });
    lastWs.simulateMessage({
      type: 'block_start',
      sessionId: 'sess-1',
      messageId: 'a1',
      blockId: 'b',
      blockType: 'text',
      seq: 9,
    });
    lastWs.simulateMessage({
      type: 'block_delta',
      sessionId: 'sess-1',
      messageId: 'a1',
      blockId: 'b',
      delta: 'later block',
      seq: 10,
    });
    resolveRestore({
      ok: true,
      json: () =>
        Promise.resolve({
          messages: [],
          current: {
            messageId: 'a1',
            blocks: [{ blockId: 'a', blockType: 'text', content: 'durable prefix', done: false }],
          },
        }),
    });

    await vi.waitFor(() => expect(store.getState().historyLoading).toBe(false));
    expect(store.getState().messages.current?.blocks.get('a')?.content).toBe(
      'durable prefix suffix',
    );
    expect(store.getState().messages.current?.blocks.get('b')?.content).toBe('later block');
    expect(store.getState().messages.current?.blockOrder).toEqual(['a', 'b']);
  });

  it('continues a nested subagent block from the bounded transcript', async () => {
    const transport = mockTransport();
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            url.includes('throughSeq=7')
              ? {
                  messages: [],
                  current: {
                    messageId: 'a1',
                    blocks: [
                      {
                        blockId: 'parent',
                        blockType: 'tool_use',
                        content: '',
                        done: false,
                        subagent: {
                          messageId: 's1',
                          running: true,
                          blocks: [
                            {
                              blockId: 'nested',
                              blockType: 'text',
                              content: 'saved ',
                              done: false,
                            },
                          ],
                        },
                      },
                    ],
                  },
                }
              : [],
          ),
      }),
    );
    const store = createReadyStore(transport);
    await store.getState().switchSession('sess-1');
    lastWs.simulateMessage({
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 7,
      cursorValid: true,
      state: 'running',
    });
    await vi.waitFor(() => expect(store.getState().messages.current?.messageId).toBe('a1'));
    lastWs.simulateMessage({
      type: 'subagent_block_delta',
      sessionId: 'sess-1',
      parentBlockId: 'parent',
      blockId: 'nested',
      delta: 'continued',
      seq: 8,
    });
    const subagent = store.getState().messages.current?.blocks.get('parent')?.subagent;
    expect(subagent && 'blockOrder' in subagent && subagent.blocks.get('nested')?.content).toBe(
      'saved continued',
    );
  });

  it('replays a later completed turn once after a delayed partial restore', async () => {
    const transport = mockTransport();
    let resolveRestore!: (value: unknown) => void;
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.includes('throughSeq=7'))
        return new Promise((resolve) => {
          resolveRestore = resolve;
        });
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });
    const store = createReadyStore(transport);
    await store.getState().switchSession('sess-1');
    lastWs.simulateMessage({
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 7,
      cursorValid: false,
      state: 'running',
    });
    lastWs.simulateMessage({
      type: 'message_start',
      sessionId: 'sess-1',
      messageId: 'later',
      seq: 8,
    });
    lastWs.simulateMessage({
      type: 'block_start',
      sessionId: 'sess-1',
      messageId: 'later',
      blockId: 'new',
      blockType: 'text',
      seq: 9,
    });
    lastWs.simulateMessage({
      type: 'block_delta',
      sessionId: 'sess-1',
      messageId: 'later',
      blockId: 'new',
      delta: 'new turn',
      seq: 10,
    });
    lastWs.simulateMessage({
      type: 'message_end',
      sessionId: 'sess-1',
      messageId: 'later',
      seq: 11,
    });
    resolveRestore({
      ok: true,
      json: () =>
        Promise.resolve({
          messages: [],
          current: {
            messageId: 'earlier',
            blocks: [
              { blockId: 'old', blockType: 'text', content: 'earlier partial', done: false },
            ],
          },
        }),
    });

    await vi.waitFor(() => expect(store.getState().historyLoading).toBe(false));
    expect(
      store.getState().messages.messages.map((message) => ({
        messageId: message.messageId,
        content: message.blocks[0]?.content,
      })),
    ).toEqual([
      { messageId: 'earlier', content: 'earlier partial' },
      { messageId: 'later', content: 'new turn' },
    ]);
    expect(store.getState().messages.current).toBeNull();
  });

  it('does not restore a delayed bounded turn into a different selected session', async () => {
    const transport = mockTransport();
    let resolveRestore!: (value: unknown) => void;
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.includes('/sess-1/messages?throughSeq=7'))
        return new Promise((resolve) => {
          resolveRestore = resolve;
        });
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });
    const store = createReadyStore(transport);
    await store.getState().switchSession('sess-1');
    lastWs.simulateMessage({
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 7,
      cursorValid: true,
      state: 'running',
    });
    await store.getState().switchSession('sess-2');
    resolveRestore({
      ok: true,
      json: () =>
        Promise.resolve({
          messages: [],
          current: { messageId: 'wrong-session', blocks: [] },
        }),
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(store.getState().sessions.active).toBe('sess-2');
    expect(store.getState().messages.current).toBeNull();
    expect(store.getState().messages.messages).toEqual([]);
  });

  it('clears a stale streaming turn when the durable boundary is terminal', async () => {
    const transport = mockTransport();
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            url.includes('throughSeq=7')
              ? {
                  messages: [
                    {
                      messageId: 'a1',
                      role: 'assistant',
                      blocks: [{ blockId: 'b1', blockType: 'text', content: 'partial' }],
                    },
                  ],
                  current: null,
                }
              : [],
          ),
      }),
    );
    const store = createReadyStore(transport);
    await store.getState().switchSession('sess-1');
    store.getState().dispatchMessages({ type: 'MESSAGE_START', messageId: 'a1' });
    store.getState().dispatchMessages({
      type: 'BLOCK_START',
      blockId: 'b1',
      blockType: 'text',
    });
    lastWs.simulateMessage({
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 7,
      cursorValid: true,
      state: 'idle',
    });

    await vi.waitFor(() => expect(store.getState().messages.messages[0]?.messageId).toBe('a1'));
    expect(store.getState().messages.current).toBeNull();
    expect(store.getState().messages.running).toBe(false);
  });

  it('re-fetches messages through the exact reconnect snapshot cursor', async () => {
    const transport = mockTransport();
    const msgs = [
      {
        messageId: 'm1',
        role: 'assistant',
        blocks: [{ blockId: 'b1', blockType: 'text', content: 'recovered' }],
      },
    ];
    (transport.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(msgs),
      text: () => Promise.resolve(''),
    });

    const store = createReadyStore(transport);
    await store.getState().switchSession('sess-1');

    lastWs.simulateMessage({
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 42,
      cursorValid: true,
      state: 'idle',
    });

    // Wait for the async fetch
    await new Promise((r) => setTimeout(r, 50));

    // A recovery read covers at least one screenful of the loaded view.
    expect(transport.fetch).toHaveBeenCalledWith(
      `/api/sessions/sess-1/messages?throughSeq=42&limit=${TRANSCRIPT_PAGE_SIZE}`,
      expect.objectContaining({ credentials: 'include' }),
    );
  });

  it('replaces stale local messages after an invalid cursor', async () => {
    const transport = mockTransport();
    const durable = [
      {
        messageId: 'durable',
        role: 'assistant',
        blocks: [{ blockId: 'b1', blockType: 'text', content: 'saved' }],
      },
    ];
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve(url.includes('throughSeq=7') ? durable : []),
        text: () => Promise.resolve(''),
      }),
    );
    const store = createReadyStore(transport);
    await store.getState().switchSession('sess-1');
    store.setState((s) => ({
      messages: {
        ...s.messages,
        messages: [{ messageId: 'stale', role: 'assistant', blocks: [] }],
      },
    }));

    lastWs.simulateMessage({
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 7,
      cursorValid: false,
      state: 'idle',
      pendingPermissions: [],
    });

    await vi.waitFor(() =>
      expect(store.getState().messages.messages.map((m) => m.messageId)).toEqual(['durable']),
    );
    expect(store.getState().messages.permission).toBeNull();
  });

  it('keeps visible history and the old cursor when bounded restore fails', async () => {
    const transport = mockTransport();
    let rejectRestore!: (error: Error) => void;
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.includes('throughSeq=7'))
        return new Promise((_resolve, reject) => {
          rejectRestore = reject;
        });
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });
    const store = createReadyStore(transport);
    await store.getState().switchSession('sess-1');
    store.setState((s) => ({
      messages: {
        ...s.messages,
        messages: [{ messageId: 'stale', role: 'assistant', blocks: [] }],
      },
    }));

    lastWs.simulateMessage({
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 7,
      cursorValid: false,
      state: 'idle',
    });
    expect(store.getState().messages.messages.map((m) => m.messageId)).toEqual(['stale']);
    rejectRestore(new Error('offline'));
    await vi.waitFor(() => expect(store.getState().historyError).toMatch(/restore/i));
    expect(store.getState().messages.messages.map((m) => m.messageId)).toEqual(['stale']);
  });

  it('keeps messages delivered after an invalid snapshot while bounded restore is in flight', async () => {
    const transport = mockTransport();
    let releaseRestore!: (value: unknown) => void;
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.includes('throughSeq=7'))
        return new Promise((resolve) => {
          releaseRestore = resolve;
        });
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });
    const store = createReadyStore(transport);
    await store.getState().switchSession('sess-1');

    lastWs.simulateMessage({
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 7,
      cursorValid: false,
      state: 'running',
    });
    lastWs.simulateMessage({
      type: 'user_message',
      sessionId: 'sess-1',
      messageId: 'live',
      text: 'arrived after snapshot',
      seq: 8,
    });
    releaseRestore({
      ok: true,
      json: () => Promise.resolve([{ messageId: 'durable', role: 'user', blocks: [] }]),
    });

    await vi.waitFor(() =>
      expect(store.getState().messages.messages.map((m) => m.messageId)).toEqual([
        'durable',
        'live',
      ]),
    );
  });

  it('keeps an optimistic prompt confirmed after the snapshot when its echo is deduplicated', async () => {
    const transport = mockTransport();
    let releaseRestore!: (value: unknown) => void;
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.includes('throughSeq=7'))
        return new Promise((resolve) => {
          releaseRestore = resolve;
        });
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });
    const store = createReadyStore(transport);
    await store.getState().switchSession('sess-1');
    store.getState().sendMessage('accepted prompt');
    const optimistic = store.getState().messages.messages[0];
    store.setState((s) => ({
      messages: {
        ...s.messages,
        messages: [{ messageId: 'stale', role: 'user', blocks: [] }, optimistic],
      },
    }));

    lastWs.simulateMessage({
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 7,
      cursorValid: false,
      state: 'running',
    });
    lastWs.simulateMessage({
      type: 'user_message',
      sessionId: 'sess-1',
      messageId: optimistic.messageId,
      text: 'accepted prompt',
      seq: 8,
    });
    lastWs.simulateMessage({
      type: 'user_message',
      sessionId: 'sess-1',
      messageId: 'stale',
      text: 'old prompt',
      seq: 6,
    });
    expect(store.getState().messages.messages[1]).toMatchObject({
      ...optimistic,
      startedSeq: 8,
    });
    releaseRestore({
      ok: true,
      json: () => Promise.resolve([{ messageId: 'durable', role: 'user', blocks: [] }]),
    });

    await vi.waitFor(() => expect(store.getState().historyLoading).toBe(false));
    expect(store.getState().messages.messages.map((m) => m.messageId)).toEqual([
      'durable',
      optimistic.messageId,
    ]);
  });

  it('keeps the durable sequence when a bounded restore retains an optimistic user object', async () => {
    const transport = mockTransport();
    let promptId = '';
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            url.includes('throughSeq=7')
              ? {
                  messages: [
                    {
                      messageId: promptId,
                      role: 'user',
                      startedSeq: 5,
                      blocks: [{ blockId: 'saved', blockType: 'text', content: 'continue' }],
                    },
                  ],
                  current: null,
                }
              : [],
          ),
      }),
    );
    const store = createReadyStore(transport);
    await store.getState().switchSession('sess-1');
    store.getState().sendMessage('continue', {
      images: [{ data: 'data', mediaType: 'image/png', preview: 'preview' }],
      contextBlocks: ['constitution'],
    });
    const optimistic = store.getState().messages.messages[0];
    promptId = optimistic.messageId;
    lastWs.simulateMessage({
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 7,
      cursorValid: false,
      state: 'idle',
    });
    await vi.waitFor(() => expect(store.getState().historyLoading).toBe(false));
    expect(store.getState().messages.messages).toHaveLength(1);
    expect(store.getState().messages.messages[0]).toMatchObject({
      messageId: promptId,
      startedSeq: 5,
      images: ['preview'],
      contextBlocks: ['constitution'],
      blocks: optimistic.blocks,
    });
  });

  it('keeps a pending optimistic prompt until its echo arrives after bounded restore', async () => {
    const transport = mockTransport();
    let releaseRestore!: (value: unknown) => void;
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.includes('throughSeq=7'))
        return new Promise((resolve) => {
          releaseRestore = resolve;
        });
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });
    const store = createReadyStore(transport);
    await store.getState().switchSession('sess-1');
    store.getState().sendMessage('pending prompt');
    const promptId = store.getState().messages.messages[0].messageId;

    lastWs.simulateMessage({
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 7,
      cursorValid: false,
      state: 'running',
    });
    releaseRestore({
      ok: true,
      json: () => Promise.resolve([{ messageId: 'durable', role: 'user', blocks: [] }]),
    });

    await vi.waitFor(() => expect(store.getState().historyLoading).toBe(false));
    expect(store.getState().messages.messages.map((m) => m.messageId)).toEqual([
      'durable',
      promptId,
    ]);

    lastWs.simulateMessage({
      type: 'user_message',
      sessionId: 'sess-1',
      messageId: promptId,
      text: 'pending prompt',
      seq: 8,
    });
    expect(store.getState().messages.messages.map((m) => m.messageId)).toEqual([
      'durable',
      promptId,
    ]);
  });

  it('keeps a newer live version when bounded history has the same message ID', async () => {
    const transport = mockTransport();
    let releaseRestore!: (value: unknown) => void;
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.includes('throughSeq=7'))
        return new Promise((resolve) => {
          releaseRestore = resolve;
        });
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
    });
    const store = createReadyStore(transport);
    await store.getState().switchSession('sess-1');
    store.setState((s) => ({
      messages: {
        ...s.messages,
        messages: [
          {
            messageId: 'assistant-1',
            role: 'assistant',
            blocks: [{ blockId: 'tool-1', blockType: 'tool_use', content: '', toolId: 'call-1' }],
          },
        ],
      },
    }));

    lastWs.simulateMessage({
      type: 'session_reconnect_snapshot',
      sessionId: 'sess-1',
      cursor: 7,
      cursorValid: false,
      state: 'running',
    });
    lastWs.simulateMessage({
      type: 'tool_result',
      sessionId: 'sess-1',
      toolId: 'call-1',
      result: 'new result',
      isError: false,
      seq: 8,
    });
    releaseRestore({
      ok: true,
      json: () =>
        Promise.resolve([
          {
            messageId: 'assistant-1',
            role: 'assistant',
            blocks: [{ blockId: 'tool-1', blockType: 'tool_use', content: '', toolId: 'call-1' }],
          },
        ]),
    });

    await vi.waitFor(() => expect(store.getState().historyLoading).toBe(false));
    expect(store.getState().messages.messages[0].blocks[0].toolResult).toBe('new result');
    expect(store.getState().messages.messages).toHaveLength(1);
  });
});

describe('sendMessage', () => {
  it('sends a prepared repository receipt only when creating a new conversation', async () => {
    const store = createReadyStore();
    store.getState().sendMessage('start repository task', {
      repositoryWorkspaceId: '8ca30b0d-3e65-4eeb-8244-f6277350818f',
    });
    expect(lastWs.parsedSent().find((message) => message.type === 'send')).toMatchObject({
      sessionId: null,
      repositoryWorkspaceId: '8ca30b0d-3e65-4eeb-8244-f6277350818f',
    });
    lastWs.simulateMessage({ type: 'session_id', sessionId: 'repository-chat' });
    store
      .getState()
      .sendMessage('continue repository task', { repositoryWorkspaceId: 'different-source' });
    const messages = lastWs.parsedSent().filter((message) => message.type === 'send');
    expect(messages.at(-1)).toMatchObject({ sessionId: 'repository-chat' });
    expect(messages.at(-1)).not.toHaveProperty('repositoryWorkspaceId');
  });
  it('adds optimistic user message', () => {
    const store = createReadyStore();
    store.getState().sendMessage('hello');

    const { messages, running } = store.getState().messages;
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe('user');
    expect(messages[0].blocks[0].content).toBe('hello');
    expect(running).toBe(true);
  });

  it('sends v2 send message with sessionId=null for new sessions', () => {
    const store = createReadyStore();
    store.getState().sendMessage('hello');

    const sends = lastWs.parsedSent().filter((m) => m.type === 'send');
    expect(sends).toHaveLength(1);
    expect(sends[0].sessionId).toBeNull();
    expect(sends[0].prompt).toBe('hello');
    expect(sends[0].clientMsgId).toBeDefined();
  });

  it('sends v2 send message with sessionId for existing sessions', async () => {
    const store = createReadyStore();
    await store.getState().switchSession('sess-abc');

    // Simulate server assigning session (via session_id event)
    lastWs.simulateMessage({ type: 'session_id', sessionId: 'sess-abc' });

    store.getState().sendMessage('follow-up');

    const sends = lastWs.parsedSent().filter((m) => m.type === 'send');
    expect(sends).toHaveLength(1);
    expect(sends[0].sessionId).toBe('sess-abc');
    expect(sends[0].prompt).toBe('follow-up');
    // v2: no `resume` field
    expect(sends[0].resume).toBeUndefined();
  });

  it('sends the second message to WS after first turn completes', async () => {
    const store = createReadyStore();

    store.getState().sendMessage('first');
    lastWs.simulateMessage({ type: 'session_id', sessionId: 'sess-xyz' });
    lastWs.simulateMessage({ type: 'session_end', sessionId: 'sess-xyz' });

    expect(store.getState().messages.running).toBe(false);
    const sentBefore = lastWs.sent.length;

    store.getState().sendMessage('second');

    const newSends = lastWs.sent.slice(sentBefore).map((s) => JSON.parse(s));
    expect(newSends).toContainEqual(
      expect.objectContaining({ type: 'send', prompt: 'second', sessionId: 'sess-xyz' }),
    );
  });

  it('sends second message immediately while first turn is running (server dedup)', async () => {
    const store = createReadyStore();

    store.getState().sendMessage('first');
    lastWs.simulateMessage({ type: 'session_id', sessionId: 'sess-q' });

    // Turn is still running — P2: second send goes immediately (server deduplicates)
    const sentBefore = lastWs.sent.length;
    store.getState().sendMessage('second');

    const newSends = lastWs.sent.slice(sentBefore).map((s) => JSON.parse(s));
    expect(newSends).toContainEqual(expect.objectContaining({ type: 'send', prompt: 'second' }));

    // Optimistic user message should appear in the store
    const userMsgs = store.getState().messages.messages.filter((m) => m.role === 'user');
    expect(userMsgs).toHaveLength(2);
  });
});

describe('WS → store wiring', () => {
  let store: StoreApi<MitzoStoreState>;

  beforeEach(async () => {
    const transport = mockTransport();
    (transport.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve([]),
      text: () => Promise.resolve(''),
    });
    store = createReadyStore(transport);
    await store.getState().switchSession('test-session');
  });

  it('dispatches MESSAGE_START through the protocol parser', () => {
    lastWs.simulateMessage({
      type: 'message_start',
      messageId: 'msg-1',
      sessionId: 'test-session',
    });

    expect(store.getState().messages.current).not.toBeNull();
    expect(store.getState().messages.current!.messageId).toBe('msg-1');
  });

  it('dispatches full message turn and finalizes', () => {
    lastWs.simulateMessage({
      type: 'message_start',
      messageId: 'msg-1',
      sessionId: 'test-session',
    });
    lastWs.simulateMessage({
      type: 'block_start',
      messageId: 'msg-1',
      blockId: 'b1',
      blockType: 'text',
      sessionId: 'test-session',
    });
    lastWs.simulateMessage({
      type: 'block_delta',
      messageId: 'msg-1',
      blockId: 'b1',
      blockType: 'text',
      delta: 'Hello!',
      sessionId: 'test-session',
    });
    lastWs.simulateMessage({
      type: 'block_end',
      messageId: 'msg-1',
      blockId: 'b1',
      blockType: 'text',
      sessionId: 'test-session',
    });
    lastWs.simulateMessage({ type: 'message_end', messageId: 'msg-1', sessionId: 'test-session' });

    expect(store.getState().messages.current).toBeNull();
    expect(store.getState().messages.messages).toHaveLength(1);
    expect(store.getState().messages.messages[0].blocks[0].content).toBe('Hello!');
  });

  it('dispatches session_end and clears running', () => {
    store.getState().dispatchMessages({ type: 'SESSION_STATE_CHANGED', state: 'running' });
    expect(store.getState().messages.running).toBe(true);

    lastWs.simulateMessage({ type: 'session_end', sessionId: 'test-session' });

    expect(store.getState().messages.running).toBe(false);
  });

  it('dispatches task_state updates', () => {
    lastWs.simulateMessage({
      type: 'task_state',
      tasks: [{ id: 't1', summary: 'Task 1', status: 'pending', children: [] }],
    });

    expect(store.getState().tasks.tree).toHaveLength(1);
    expect(store.getState().tasks.tree[0].id).toBe('t1');
  });

  it('dispatches task_updated recursively', () => {
    lastWs.simulateMessage({
      type: 'task_state',
      tasks: [
        {
          id: 't1',
          summary: 'Parent',
          status: 'pending',
          children: [{ id: 't2', summary: 'Child', status: 'pending', children: [] }],
        },
      ],
    });

    lastWs.simulateMessage({
      type: 'task_updated',
      task: { id: 't2', summary: 'Child Updated', status: 'done', children: [] },
    });

    expect(store.getState().tasks.tree[0].children[0].summary).toBe('Child Updated');
    expect(store.getState().tasks.tree[0].children[0].status).toBe('done');
  });

  it('dispatches task_deleted recursively', () => {
    lastWs.simulateMessage({
      type: 'task_state',
      tasks: [
        {
          id: 't1',
          summary: 'Parent',
          status: 'pending',
          children: [{ id: 't2', summary: 'Child', status: 'pending', children: [] }],
        },
      ],
    });

    lastWs.simulateMessage({ type: 'task_deleted', taskId: 't2' });

    expect(store.getState().tasks.tree).toHaveLength(1);
    expect(store.getState().tasks.tree[0].children).toHaveLength(0);
  });

  it('accepts session_id matching the active session', () => {
    lastWs.simulateMessage({ type: 'session_id', sessionId: 'test-session' });

    // Active session remains test-session (confirmed, not changed)
    expect(store.getState().sessions.active).toBe('test-session');
  });

  it('rejects session_id from a different session when active is set', () => {
    lastWs.simulateMessage({ type: 'session_id', sessionId: 'foreign-session' });

    // Should NOT hijack the active session
    expect(store.getState().sessions.active).toBe('test-session');
  });

  it('dispatches error messages', () => {
    lastWs.simulateMessage({ type: 'error', error: 'Something broke' });

    const msgs = store.getState().messages.messages;
    expect(msgs.length).toBeGreaterThan(0);
    expect(msgs[msgs.length - 1].blocks[0].content).toContain('Something broke');
  });
});

describe('stopGeneration', () => {
  it('sends v2 stop message with sessionId over WS', async () => {
    const store = createReadyStore();
    await store.getState().switchSession('test-session');

    store.getState().stopGeneration();

    const sent = lastWs.parsedSent();
    const stop = sent.find((m) => m.type === 'stop');
    expect(stop).toBeDefined();
    expect(stop!.sessionId).toBe('test-session');
  });

  it('does not send stop before session_id arrives', () => {
    const store = createReadyStore();
    store.getState().sendMessage('hello');

    store.getState().stopGeneration();

    const sent = lastWs.parsedSent();
    const stop = sent.find((m) => m.type === 'stop');
    expect(stop).toBeUndefined();
  });
});

describe('rejected session controls', () => {
  it.each(['stop', 'send', 'interrupt', 'close'])(
    'keeps the active stream on a scoped %s rejection',
    async (control) => {
      const store = createReadyStore();
      await store.getState().switchSession('child');
      lastWs.simulateMessage({
        type: 'session_state_changed',
        sessionId: 'child',
        state: 'running',
      });
      lastWs.simulateMessage({
        type: 'message_start',
        sessionId: 'child',
        messageId: 'active-turn',
      });
      lastWs.simulateMessage({
        type: 'block_start',
        sessionId: 'child',
        messageId: 'active-turn',
        blockId: 'text',
        blockType: 'text',
      });
      lastWs.simulateMessage({
        type: 'block_delta',
        sessionId: 'child',
        messageId: 'active-turn',
        blockId: 'text',
        blockType: 'text',
        delta: 'Retained reply',
      });
      lastWs.simulateMessage({
        type: 'permission_request',
        sessionId: 'child',
        permId: 'permission',
        toolName: 'Bash',
        toolInput: 'inspect',
      });
      const permission = store.getState().messages.permission;
      const stream = store.getState().messages.current;
      expect(stream?.blocks.get('text')?.content).toBe('Retained reply');
      const activeSocket = lastWs;
      lastWs.simulateMessage({
        type: 'session_control_rejected',
        sessionId: 'other',
        control,
        error: 'Foreign rejection',
      });
      expect(store.getState().messages.messages).toHaveLength(0);
      expect(lastWs).toBe(activeSocket);
      lastWs.simulateMessage({
        type: 'session_control_rejected',
        sessionId: 'child',
        control,
        error: 'Use contributor controls',
      });
      expect(store.getState().messages.running).toBe(true);
      expect(store.getState().messages.current).toBe(stream);
      expect(store.getState().messages.permission).toBe(permission);
      store.getState().respondToPermission('permission', 'once');
      expect(lastWs.parsedSent().at(-1)).toMatchObject({
        type: 'permission_response',
        sessionId: 'child',
        permId: 'permission',
        decision: 'once',
      });
      expect(store.getState().messages.permission).toBe(permission);
      lastWs.simulateMessage({
        type: 'block_delta',
        sessionId: 'child',
        messageId: 'active-turn',
        blockId: 'text',
        blockType: 'text',
        delta: ' continues',
      });
      expect(store.getState().messages.current?.blocks.get('text')?.content).toBe(
        'Retained reply continues',
      );
      expect(store.getState().messages.messages.at(-1)?.blocks[0].content).toContain(
        'Use contributor controls',
      );
      lastWs.simulateMessage({ type: 'session_state_changed', sessionId: 'child', state: 'idle' });
      expect(store.getState().messages.running).toBe(false);
      lastWs.simulateMessage({
        type: 'session_state_changed',
        sessionId: 'child',
        state: 'running',
      });
      lastWs.simulateMessage({ type: 'error', sessionId: 'child', error: 'Provider failed' });
      expect(store.getState().messages.running).toBe(false);
      expect(store.getState().messages.current).toBeNull();
      expect(store.getState().messages.messages.at(-1)?.blocks[0].content).toContain(
        'Provider failed',
      );
    },
  );
  it('reports an unqueued Stop without changing running or its stream', async () => {
    const store = createReadyStore();
    await store.getState().switchSession('child');
    lastWs.simulateMessage({ type: 'session_state_changed', sessionId: 'child', state: 'running' });
    lastWs.readyState = WS_READY_STATE.CLOSED;
    store.getState().stopGeneration();
    expect(store.getState().sendError).toContain('Stop was not delivered');
    expect(store.getState().messages.running).toBe(true);
  });
});

describe('respondToPermission', () => {
  it('keeps the card until server acknowledgement after sending its decision', async () => {
    const store = createReadyStore();
    await store.getState().switchSession('test-session');

    lastWs.simulateMessage({
      type: 'permission_request',
      permId: 'perm-1',
      toolName: 'Bash',
      toolInput: 'rm -rf /',
      tier: 'elevated',
      approvalScope: 'conversation',
      sessionId: 'test-session',
    });
    expect(store.getState().messages.permission).toMatchObject({
      permId: 'perm-1',
      approvalScope: 'conversation',
    });

    store.getState().respondToPermission('perm-1', 'once');

    // Transport acceptance is not server acceptance.
    expect(store.getState().messages.permission?.permId).toBe('perm-1');
    lastWs.simulateMessage({
      type: 'permission_resolved',
      permId: 'perm-1',
      sessionId: 'test-session',
    });
    expect(store.getState().messages.permission).toBeNull();

    const sent = lastWs.parsedSent();
    const response = sent.find((m) => m.type === 'permission_response');
    expect(response).toEqual({
      type: 'permission_response',
      sessionId: 'test-session',
      permId: 'perm-1',
      decision: 'once',
    });
  });
});

describe('respondToPermission — queued on disconnect', () => {
  it('keeps permission visible while a response is queued during reconnect', async () => {
    const store = createReadyStore();
    await store.getState().switchSession('test-session');

    lastWs.simulateMessage({
      type: 'permission_request',
      permId: 'perm-1',
      toolName: 'Bash',
      toolInput: 'rm -rf /',
      tier: 'elevated',
      sessionId: 'test-session',
    });
    expect(store.getState().messages.permission).not.toBeNull();

    // Disconnect — send() queues the message (reconnect timer active)
    lastWs.simulateClose();

    store.getState().respondToPermission('perm-1', 'once');

    // Keep the card available until the server resolves it.
    expect(store.getState().messages.permission?.permId).toBe('perm-1');
  });
});

describe('respondToPermission — first turn edge case', () => {
  it('sends permission_response without sessionId when no session is active', () => {
    const store = createReadyStore();
    store.getState().sendMessage('hello');

    // Permission arrives before session_id
    lastWs.simulateMessage({
      type: 'permission_request',
      permId: 'perm-1',
      toolName: 'Bash',
      toolInput: 'ls',
      tier: 'elevated',
    });

    store.getState().respondToPermission('perm-1', 'once');

    const sent = lastWs.parsedSent();
    const response = sent.find((m) => m.type === 'permission_response');
    expect(response).toBeDefined();
    expect(response).not.toHaveProperty('sessionId');
    expect(response!.permId).toBe('perm-1');
    expect(response!.decision).toBe('once');
  });
});

describe('sendMessage — session expired recovery', () => {
  it('shows error on "No conversation found" without clearing session', async () => {
    const store = createReadyStore();
    await store.getState().switchSession('old-session-id');

    store.getState().sendMessage('first attempt');

    lastWs.simulateMessage({
      type: 'error',
      error:
        'Claude Code returned an error result: No conversation found with session ID: old-session-id',
    });

    // Session stays active — server handles retry without resume
    expect(store.getState().sessions.active).toBe('old-session-id');
    // Error is added as a message to the user
    const msgs = store.getState().messages.messages;
    const errMsg = msgs.find((m) =>
      m.blocks?.some((b: { content?: string }) => b.content?.includes('No conversation found')),
    );
    expect(errMsg).toBeDefined();
  });
});

describe('interruptMessage', () => {
  it('includes the bound account and model from opts when provided', () => {
    const store = createReadyStore();
    store.getState().sendMessage('first');
    lastWs.simulateMessage({ type: 'session_id', sessionId: 'sess-int' });

    store.getState().interruptMessage('urgent', { accountId: 'work', model: 'claude-opus-4-6' });

    const interrupts = lastWs.parsedSent().filter((m) => m.type === 'interrupt');
    expect(interrupts).toHaveLength(1);
    expect(interrupts[0].accountId).toBe('work');
    expect(interrupts[0].model).toBe('claude-opus-4-6');
  });

  it('falls back to config.modelId when opts.model is not provided', () => {
    const store = createReadyStore();
    store.getState().setModel('claude-sonnet-4-6');
    store.getState().sendMessage('first');
    lastWs.simulateMessage({ type: 'session_id', sessionId: 'sess-int2' });

    store.getState().interruptMessage('urgent');

    const interrupts = lastWs.parsedSent().filter((m) => m.type === 'interrupt');
    expect(interrupts).toHaveLength(1);
    expect(interrupts[0].model).toBe('claude-sonnet-4-6');
  });

  it('opts.model takes precedence over config.modelId', () => {
    const store = createReadyStore();
    store.getState().setModel('claude-sonnet-4-6');
    store.getState().sendMessage('first');
    lastWs.simulateMessage({ type: 'session_id', sessionId: 'sess-int3' });

    store.getState().interruptMessage('urgent', { model: 'claude-opus-4-8' });

    const interrupts = lastWs.parsedSent().filter((m) => m.type === 'interrupt');
    expect(interrupts).toHaveLength(1);
    expect(interrupts[0].model).toBe('claude-opus-4-8');
  });

  it('does not include model field when both opts and config are null', () => {
    const store = createReadyStore();
    store.getState().sendMessage('first');
    lastWs.simulateMessage({ type: 'session_id', sessionId: 'sess-int4' });

    store.getState().interruptMessage('urgent');

    const interrupts = lastWs.parsedSent().filter((m) => m.type === 'interrupt');
    expect(interrupts).toHaveLength(1);
    expect(interrupts[0].model).toBeUndefined();
  });
});

describe('session isolation via sessionId filtering', () => {
  it('ignores events tagged with a different sessionId', async () => {
    const store = createReadyStore();
    await store.getState().switchSession('session-b');

    lastWs.simulateMessage({
      type: 'message_start',
      messageId: 'a-msg',
      sessionId: 'session-a',
    });
    lastWs.simulateMessage({
      type: 'block_start',
      messageId: 'a-msg',
      blockId: 'b1',
      blockType: 'text',
      sessionId: 'session-a',
    });
    lastWs.simulateMessage({
      type: 'block_delta',
      messageId: 'a-msg',
      blockId: 'b1',
      blockType: 'text',
      delta: 'should not appear',
      sessionId: 'session-a',
    });

    expect(store.getState().messages.messages).toHaveLength(0);
    expect(store.getState().messages.current).toBeNull();
  });

  it('accepts events tagged with the active sessionId', async () => {
    const store = createReadyStore();
    await store.getState().switchSession('session-b');

    lastWs.simulateMessage({
      type: 'message_start',
      messageId: 'b-msg',
      sessionId: 'session-b',
    });

    expect(store.getState().messages.current).not.toBeNull();
    expect(store.getState().messages.current!.messageId).toBe('b-msg');
  });

  it('rejects session_end from a foreign session when active session is set', async () => {
    const store = createReadyStore();
    await store.getState().switchSession('session-b');
    store.getState().dispatchMessages({ type: 'SESSION_STATE_CHANGED', state: 'running' });

    lastWs.simulateMessage({
      type: 'session_end',
      sessionId: 'session-a',
    });

    // running should NOT be cleared — the event was from a different session
    expect(store.getState().messages.running).toBe(true);
  });

  it('rejects session_id from a foreign session when active session is set', async () => {
    const store = createReadyStore();
    await store.getState().switchSession('session-b');

    lastWs.simulateMessage({
      type: 'session_id',
      sessionId: 'session-a',
    });

    // Active session should NOT change
    expect(store.getState().sessions.active).toBe('session-b');
  });

  it('accepts session_id when no active session (new session assignment)', () => {
    const store = createReadyStore();

    lastWs.simulateMessage({
      type: 'session_id',
      sessionId: 'brand-new',
    });

    expect(store.getState().sessions.active).toBe('brand-new');
  });

  it('accepts global events without sessionId', async () => {
    const store = createReadyStore();
    await store.getState().switchSession('session-b');

    lastWs.simulateMessage({
      type: 'task_state',
      tasks: [{ id: 't1', summary: 'Global task', status: 'pending', children: [] }],
    });

    expect(store.getState().tasks.tree).toHaveLength(1);
  });

  it('drops session_end when no active session (null-session filter)', async () => {
    const store = createReadyStore();
    await store.getState().switchSession('old-session');
    store.getState().dispatchMessages({ type: 'SESSION_STATE_CHANGED', state: 'running' });

    store.getState().newSession();

    lastWs.simulateMessage({
      type: 'session_end',
      sessionId: 'old-session',
    });

    // running should still be false from newSession reset, not from session_end
    // The session_end event should have been dropped by the tightened filter
    expect(store.getState().messages.running).toBe(false);
  });

  it('ignores another chat approval while the new-chat screen is idle or sending', async () => {
    const store = createReadyStore();
    const approval = {
      type: 'permission_request',
      permId: 'p1',
      toolName: 'Write',
      toolInput: '{}',
      sessionId: 'another-session',
    };
    lastWs.simulateMessage(approval);
    expect(store.getState().messages.permission).toBeNull();

    store.getState().sendMessage('Start my chat');
    lastWs.simulateMessage(approval);
    expect(store.getState().messages.permission).toBeNull();
  });

  it('routes approvals and their dismissal only after the new chat is assigned', () => {
    const store = createReadyStore();
    store.getState().sendMessage('Start my chat');
    const approval = {
      type: 'permission_request',
      permId: 'p1',
      toolName: 'Write',
      toolInput: '{}',
      sessionId: 'new-session',
    };
    lastWs.simulateMessage({ ...approval, permId: 'foreign', sessionId: 'another-session' });
    lastWs.simulateMessage(approval);
    expect(store.getState().messages.permission).toBeNull();
    lastWs.simulateMessage({ type: 'session_id', sessionId: 'new-session' });
    expect(store.getState().messages.permission?.permId).toBe('p1');
    store.getState().respondToPermission('p1', 'once');
    expect(lastWs.parsedSent().at(-1)).toMatchObject({
      type: 'permission_response',
      sessionId: 'new-session',
      permId: 'p1',
    });
    lastWs.simulateMessage({
      type: 'permission_resolved',
      sessionId: 'new-session',
      permId: 'p1',
    });
    expect(store.getState().messages.permission).toBeNull();
  });

  it.each(['permission_resolved', 'permission_timeout'])(
    'does not restore an early approval already cleared by %s before assignment',
    (type) => {
      const store = createReadyStore();
      store.getState().sendMessage('Start my chat');
      lastWs.simulateMessage({
        type: 'permission_request',
        sessionId: 'new-session',
        permId: 'p1',
        toolName: 'Bash',
        toolInput: 'npm test',
      });
      lastWs.simulateMessage({ type, sessionId: 'new-session', permId: 'p1' });
      lastWs.simulateMessage({ type: 'session_id', sessionId: 'new-session' });
      expect(store.getState().messages.permission).toBeNull();
    },
  );
});

it('does not send stale mode when sending immediately after switching sessions', async () => {
  const store = createReadyStore();
  store.getState().setMode('auto');
  const switching = store.getState().switchSession('cold-ask-session');
  store.getState().sendMessage('continue', { mode: 'auto' });
  const sent = lastWs.parsedSent().find((message) => message.type === 'send');
  expect(sent).toMatchObject({ sessionId: 'cold-ask-session' });
  expect(sent).not.toHaveProperty('mode');
  await switching;
});

describe('setMode', () => {
  it('keeps the picker unavailable until the selected session mode is hydrated', async () => {
    const store = createReadyStore();
    await store.getState().switchSession('selected');
    expect(store.getState().modeChangeReady).toBe(false);
    store.getState().setMode('auto');
    expect(lastWs.parsedSent().some((msg) => msg.type === 'set_mode')).toBe(false);
    lastWs.simulateMessage({ type: 'session_switched', sessionId: 'old', mode: 'auto' });
    lastWs.simulateMessage({ type: 'session_switched', sessionId: 'selected', mode: 'invalid' });
    lastWs.simulateMessage({ type: 'session_id', sessionId: 'selected' });
    expect(store.getState().modeChangeReady).toBe(false);
    lastWs.simulateMessage({ type: 'session_switched', sessionId: 'selected', mode: 'ask' });
    expect(store.getState().modeChangeReady).toBe(true);
    expect(store.getState().config.mode).toBe('ask');
  });

  it('releases hydration immediately when the switch request cannot be sent', async () => {
    const store = createReadyStore();
    lastWs.readyState = WS_READY_STATE.CLOSED;
    await store.getState().switchSession('selected');
    expect(store.getState().modeChangeReady).toBe(true);
    expect(store.getState().sendError).toContain('Could not switch session');
    lastWs.completeHandshake();
    store.getState().setMode('ask');
    expect(lastWs.parsedSent().find((msg) => msg.type === 'set_mode')).toMatchObject({
      sessionId: 'selected',
      mode: 'ask',
    });
  });

  it('releases switch hydration after a matching terminal error', async () => {
    const store = createReadyStore();
    await store.getState().switchSession('selected');
    lastWs.simulateMessage({ type: 'error', error: 'Unrelated global failure' });
    expect(store.getState().modeChangeReady).toBe(false);
    lastWs.simulateMessage({ type: 'error', sessionId: 'old', error: 'old failure' });
    expect(store.getState().modeChangeReady).toBe(false);
    lastWs.simulateMessage({ type: 'error', sessionId: 'selected', error: 'Session unavailable' });
    expect(store.getState().modeChangeReady).toBe(true);
  });

  it('keeps mode fixed until startup readiness, even after send acceptance', () => {
    const store = createReadyStore();
    store.getState().sendMessage('hello');
    const sent = lastWs.parsedSent().find((msg) => msg.type === 'send')!;
    expect(store.getState().modeChangeReady).toBe(false);
    store.getState().setMode('ask');
    lastWs.simulateMessage({
      type: '_send_accepted',
      sessionId: 'new-chat',
      clientMsgId: sent.clientMsgId,
    });
    store.getState().setMode('ask');
    expect(store.getState().config.mode).toBe('agent');
    expect(lastWs.parsedSent().some((msg) => msg.type === 'set_mode')).toBe(false);
    lastWs.simulateMessage({ type: 'session_id', sessionId: 'new-chat' });
    expect(store.getState().modeChangeReady).toBe(true);
    store.getState().setMode('ask');
    expect(lastWs.parsedSent()).toContainEqual({
      type: 'set_mode',
      sessionId: 'new-chat',
      mode: 'ask',
    });
  });

  it('releases startup controls after a legacy WebSocket native command', () => {
    const store = createReadyStore();
    store.getState().sendMessage('/skills');
    lastWs.simulateMessage({
      type: 'native_command_result',
      command: 'skills',
      content: 'Available skills',
    });
    expect(store.getState().modeChangeReady).toBe(true);
  });

  it('releases the mode control after a native command creates no session', () => {
    const store = createReadyStore();
    store.getState().sendMessage('/skills');
    const sent = lastWs.parsedSent().find((msg) => msg.type === 'send')!;
    lastWs.simulateMessage({
      type: '_send_accepted',
      sessionId: null,
      clientMsgId: sent.clientMsgId,
    });
    expect(store.getState().modeChangeReady).toBe(true);
    store.getState().setMode('ask');
    expect(store.getState().config.mode).toBe('ask');
  });

  it('releases the startup mode control after a startup failure', () => {
    const store = createReadyStore();
    store.getState().sendMessage('hello');
    lastWs.simulateMessage({ type: 'error', error: 'Account verification failed' });
    expect(store.getState().modeChangeReady).toBe(true);
    store.getState().setMode('ask');
    expect(store.getState().config.mode).toBe('ask');
  });

  it('restores the new-chat mode picker when abandoning startup', () => {
    const store = createReadyStore();
    store.getState().sendMessage('hello');
    store.getState().newSession();
    expect(store.getState().modeChangeReady).toBe(true);
    store.getState().setMode('ask');
    expect(store.getState().config.mode).toBe('ask');
  });

  it('waits for the active session acknowledgement before changing mode', async () => {
    const store = createReadyStore();
    store.getState().setMode('agent');
    await store.getState().switchSession('test-session');
    lastWs.simulateMessage({ type: 'session_switched', sessionId: 'test-session', mode: 'agent' });
    store.getState().setMode('auto');
    expect(store.getState().config.mode).toBe('agent');
    expect(lastWs.parsedSent()).toContainEqual({
      type: 'set_mode',
      sessionId: 'test-session',
      mode: 'auto',
    });
    lastWs.simulateMessage({ type: 'mode_changed', sessionId: 'test-session', mode: 'auto' });
    expect(store.getState().config.mode).toBe('auto');
  });

  it('updates the new chat default immediately without a server request', () => {
    const store = createReadyStore();
    store.getState().setMode('ask');
    expect(store.getState().config.mode).toBe('ask');
    expect(lastWs.parsedSent().some((msg) => msg.type === 'set_mode')).toBe(false);
  });

  it('hydrates mode on session switch and ignores foreign or invalid acknowledgements', async () => {
    const store = createReadyStore();
    await store.getState().switchSession('test-session');
    lastWs.simulateMessage({ type: 'session_switched', sessionId: 'test-session', mode: 'ask' });
    expect(store.getState().config.mode).toBe('ask');
    lastWs.simulateMessage({ type: 'mode_changed', sessionId: 'other-session', mode: 'auto' });
    lastWs.simulateMessage({ type: 'mode_changed', sessionId: 'test-session', mode: 'invalid' });
    expect(store.getState().config.mode).toBe('ask');
  });
});

describe('setModel', () => {
  it('updates config modelId', () => {
    const store = createReadyStore();
    store.getState().setModel('claude-sonnet-4-5-20250514');
    expect(store.getState().config.modelId).toBe('claude-sonnet-4-5-20250514');
  });
});

describe('dispatchMessages', () => {
  it('applies messages reducer action directly', () => {
    const store = createReadyStore();
    store.getState().dispatchMessages({ type: 'SESSION_STATE_CHANGED', state: 'running' });
    expect(store.getState().messages.running).toBe(true);
  });
});

describe('loadTasks', () => {
  it.each(['success', 'failure'] as const)(
    'keeps the latest admitted task read authoritative after newer %s and an older late reply',
    async (outcome) => {
      let releaseOlder!: (response: Response) => void;
      let releaseNewer!: (response: Response) => void;
      let rejectNewer!: (cause: Error) => void;
      const olderResponse = new Promise<Response>((resolve) => {
        releaseOlder = resolve;
      });
      const newerResponse = new Promise<Response>((resolve, reject) => {
        releaseNewer = resolve;
        rejectNewer = reject;
      });
      const response = (id: string) =>
        new Response(
          JSON.stringify({
            tasks: [{ id, title: id, status: 'pending_review', children: [] }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      const taskResponses = [Promise.resolve(response('last-good')), olderResponse, newerResponse];
      const transport = mockTransport();
      vi.mocked(transport.fetch).mockImplementation(async (url) => {
        expect(url).toBe('/api/tasks');
        const next = taskResponses.shift();
        if (!next) throw Error('Unexpected extra task read');
        return next;
      });
      const socket = vi.fn(() => {
        throw Error('No socket allowed in task-read ordering test');
      });
      const options = makeOptions(transport);
      const store = createMitzoStore({
        ...options,
        initiallyAuthenticated: false,
        wsConfig: { ...options.wsConfig, createWebSocket: socket },
      });
      await store.getState().loadTasks();
      const older = store.getState().loadTasks();
      const newer = store.getState().loadTasks();
      if (outcome === 'success') releaseNewer(response('newer-success'));
      else rejectNewer(new Error('Latest task read failed'));
      await newer;
      const expected = outcome === 'success' ? 'newer-success' : 'last-good';
      expect(store.getState().tasks.tree[0].id).toBe(expected);
      releaseOlder(response('older-late'));
      await older;
      expect(store.getState().tasks.tree[0].id).toBe(expected);
      expect(transport.fetch).toHaveBeenCalledTimes(3);
      expect(socket).not.toHaveBeenCalled();
    },
  );
  it('fetches tasks from API and sets store.tasks.tree', async () => {
    const transport = mockTransport();
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url === '/api/tasks') {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              tasks: [{ id: 't1', title: 'Task 1', status: 'pending', children: [] }],
            }),
          text: () => Promise.resolve(''),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve([]),
        text: () => Promise.resolve(''),
      });
    });

    const store = createReadyStore(transport);
    await store.getState().loadTasks();

    expect(store.getState().tasks.tree).toHaveLength(1);
    expect(store.getState().tasks.tree[0].id).toBe('t1');
  });
});

describe('loadLoopStatus', () => {
  it('fetches loop status from API and sets store.tasks.loopStatus', async () => {
    const transport = mockTransport();
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url === '/api/loop/status') {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              state: 'running',
              goalId: 'g1',
              activeTaskId: 't1',
              progress: { done: 2, total: 5 },
              specMode: false,
              awaitingApproval: true,
            }),
          text: () => Promise.resolve(''),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve([]),
        text: () => Promise.resolve(''),
      });
    });

    const store = createReadyStore(transport);
    await store.getState().loadLoopStatus();

    expect(store.getState().tasks.loopStatus.state).toBe('running');
    expect(store.getState().tasks.loopStatus.goalId).toBe('g1');
    expect(store.getState().tasks.loopStatus.awaitingApproval).toBe(true);
  });
});

describe('loadInbox', () => {
  it('fetches inbox items from API and sets store.inbox', async () => {
    const transport = mockTransport();
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url === '/api/inbox') {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve([
              {
                filename: 'f1.md',
                agent: 'troubadour',
                title: 'Hello',
                tags: [],
                timestamp: '2026-04-17',
                preview: 'hi',
              },
            ]),
          text: () => Promise.resolve(''),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve([]),
        text: () => Promise.resolve(''),
      });
    });

    const store = createReadyStore(transport);
    await store.getState().loadInbox();

    expect(store.getState().inbox.items).toHaveLength(1);
    expect(store.getState().inbox.count).toBe(1);
    expect(store.getState().inbox.items[0].filename).toBe('f1.md');
  });
});

describe('task CRUD actions', () => {
  it('createTask calls the API', async () => {
    const transport = mockTransport();
    (transport.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({ id: 't-new', title: 'New Task', status: 'pending', children: [] }),
      text: () => Promise.resolve(''),
    });
    const store = createReadyStore(transport);

    await store.getState().createTask({ title: 'New Task' });

    expect(transport.fetch).toHaveBeenCalledWith(
      '/api/tasks',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('deleteTask calls the API', async () => {
    const transport = mockTransport();
    (transport.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({}),
      text: () => Promise.resolve(''),
    });
    const store = createReadyStore(transport);

    await store.getState().deleteTask('t1');

    expect(transport.fetch).toHaveBeenCalledWith(
      '/api/tasks/t1',
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('startLoop calls the API', async () => {
    const transport = mockTransport();
    (transport.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({}),
      text: () => Promise.resolve(''),
    });
    const store = createReadyStore(transport);

    await store.getState().startLoop('g1', true);

    expect(transport.fetch).toHaveBeenCalledWith(
      '/api/loop/start',
      expect.objectContaining({ method: 'POST' }),
    );
  });
});

describe('foreground recovery', () => {
  it('surfaces a failed valid-cursor reconnect transcript instead of silently ending recovery', async () => {
    vi.useFakeTimers();
    try {
      const transport = mockTransport();
      const store = createReadyStore(transport);
      const socket = lastWs;
      await store.getState().switchSession('sess-1');
      (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation(() => new Promise(() => {}));
      socket.simulateMessage({
        type: 'session_reconnect_snapshot',
        sessionId: 'sess-1',
        cursor: 1,
        cursorValid: true,
        state: 'idle',
        pendingPermissions: [],
        offerId: '12345678-1234-4123-8123-123456789abc',
      });
      expect(store.getState().historyLoading).toBe(true);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(store.getState().historyLoading).toBe(false);
      expect(store.getState().historyError).toBe(
        'Could not restore this conversation. Please retry.',
      );
      expect(
        socket.parsedSent().some((message) => message.type === 'reconnect_snapshot_applied'),
      ).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a pending session switch as the single history owner on foreground', async () => {
    const transport = mockTransport();
    let finish!: (value: unknown) => void;
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) =>
      url.includes('/messages')
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : Promise.resolve({ ok: true, json: async () => [] }),
    );
    const store = createReadyStore(transport);
    const opening = store.getState().switchSession('sess-1');
    lastWs.simulateMessage({ type: '_foreground' });
    expect(
      (transport.fetch as ReturnType<typeof vi.fn>).mock.calls.filter(([url]) =>
        String(url).includes('/messages'),
      ),
    ).toHaveLength(1);
    finish({
      ok: true,
      json: async () => ({
        messages: [{ messageId: 'saved', role: 'assistant', blocks: [], isStreaming: false }],
        current: null,
        cursor: 12,
      }),
    });
    await opening;
    expect(store.getState().historyLoading).toBe(false);
    expect(store.getState().historyError).toBeNull();
    expect(store.getState().messages.messages.map((m) => m.messageId)).toEqual(['saved']);
    expect(lastWs.parsedSent()).toContainEqual({
      type: 'switch_session',
      clientManagedWatches: true,
      sessionId: 'sess-1',
      historyCursor: 12,
    });
  });

  it('keeps loaded messages visible without history loading while foreground recovery is pending', async () => {
    const transport = mockTransport();
    let finish!: (value: unknown) => void;
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) =>
      url.includes('/messages')
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : Promise.resolve({ ok: true, json: async () => [] }),
    );
    const store = createReadyStore(transport);
    const existing = {
      messageId: 'existing',
      role: 'assistant' as const,
      blocks: [],
      isStreaming: false,
    };
    store.setState((s) => ({
      sessions: { ...s.sessions, active: 'sess-1' },
      messages: { ...s.messages, messages: [existing] },
    }));
    lastWs.simulateMessage({ type: '_foreground' });
    expect(store.getState().historyLoading).toBe(false);
    expect(store.getState().messages.messages).toEqual([existing]);
    finish({
      ok: true,
      json: async () => [
        existing,
        { messageId: 'missed', role: 'assistant', blocks: [], isStreaming: false },
      ],
    });
    await vi.waitFor(() =>
      expect(store.getState().messages.messages.map((m) => m.messageId)).toEqual([
        'existing',
        'missed',
      ]),
    );
    expect(store.getState().historyLoading).toBe(false);
  });

  it('restores seat currents while retaining a newer ordinary current covered by the cursor', async () => {
    const seat = {
      seatId: 'architect',
      configRevision: 1,
      membershipGeneration: 1,
      accountProfileRevision: 'a',
      seatProfileRevision: 's',
      contextGrantRevision: 1,
      authorityGrantRevision: 1,
      isolationDomainId: 'shared',
      isolationDomainRevision: 1,
    };
    const transport = mockTransport();
    let request = 0;
    let resolveForeground!: (value: unknown) => void;
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (!url.includes('transcript=1'))
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      request++;
      return request === 1
        ? Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ messages: [], current: null, currents: [], cursor: 0 }),
          })
        : new Promise((resolve) => {
            resolveForeground = resolve;
          });
    });
    const store = createReadyStore(transport);
    await store.getState().switchSession('sess-1');
    lastWs.simulateMessage({ type: '_foreground' });
    lastWs.simulateMessage({
      type: 'message_start',
      sessionId: 'sess-1',
      messageId: 'ordinary-live',
      seq: 5,
    });
    expect(store.getState().messages.current?.messageId).toBe('ordinary-live');
    resolveForeground({
      ok: true,
      json: () =>
        Promise.resolve({
          messages: [],
          current: null,
          cursor: 5,
          currents: [
            {
              messageId: 'seat-live',
              startedSeq: 1,
              symposiumProvenance: seat,
              blocks: [{ blockId: 'b0', blockType: 'text', content: 'before', done: false }],
            },
          ],
        }),
    });
    await vi.waitFor(() =>
      expect(
        store.getState().messages.currentByMessage[messageIdentity('seat-live', seat)],
      ).toBeDefined(),
    );
    expect(store.getState().messages.current?.messageId).toBe('ordinary-live');
    lastWs.simulateMessage({
      type: 'block_delta',
      sessionId: 'sess-1',
      seq: 6,
      seatId: 'architect',
      symposiumProvenance: seat,
      messageId: 'seat-live',
      blockId: 'b0',
      delta: ' after',
    });
    expect(
      store
        .getState()
        .messages.currentByMessage[messageIdentity('seat-live', seat)].blocks.get('b0')?.content,
    ).toBe('before after');
    expect(store.getState().messages.resyncRequired).toBe(false);
  });

  it('restores a live seat as a current and accepts its next chained block', async () => {
    const transport = mockTransport();
    const seat = {
      seatId: 'architect',
      configRevision: 1,
      membershipGeneration: 1,
      accountProfileRevision: 'a',
      seatProfileRevision: 's',
      contextGrantRevision: 1,
      authorityGrantRevision: 1,
      isolationDomainId: 'shared',
      isolationDomainRevision: 1,
    };
    let request = 0;
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (!url.includes('transcript=1'))
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      request++;
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            request === 1
              ? { messages: [], current: null, currents: [], cursor: 0 }
              : {
                  messages: [],
                  current: null,
                  cursor: 5,
                  currents: [
                    {
                      messageId: 'provider-id',
                      startedSeq: 1,
                      symposiumProvenance: seat,
                      blocks: [
                        { blockId: 'b0', blockType: 'text', content: 'before', done: false },
                      ],
                    },
                  ],
                },
          ),
      });
    });
    const store = createReadyStore(transport);
    await store.getState().switchSession('sess-1');
    lastWs.simulateMessage({ type: '_foreground' });
    await vi.waitFor(() =>
      expect(
        store.getState().messages.currentByMessage[messageIdentity('provider-id', seat)],
      ).toBeDefined(),
    );
    lastWs.simulateMessage({
      type: 'block_delta',
      sessionId: 'sess-1',
      seq: 6,
      prevSessionSeq: 5,
      seatId: 'architect',
      symposiumProvenance: seat,
      messageId: 'provider-id',
      blockId: 'b0',
      delta: ' after',
    });
    expect(
      store
        .getState()
        .messages.currentByMessage[messageIdentity('provider-id', seat)].blocks.get('b0')?.content,
    ).toBe('before after');
    expect(store.getState().messages.resyncRequired).toBe(false);
  });

  it('re-fetches messages when store has active session but no messages', async () => {
    const transport = mockTransport();
    const restoredMessages = [
      { messageId: 'msg-1', role: 'assistant', blocks: [], isStreaming: false },
    ];
    // Mock all fetch calls to return messages for /messages endpoints
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve(restoredMessages),
        text: () => Promise.resolve(''),
      }),
    );
    const store = createReadyStore(transport);

    // Set an active session with no messages (simulates iOS page eviction)
    store.setState((s) => ({
      sessions: { ...s.sessions, active: 'sess-1' },
    }));

    // Simulate _foreground event
    lastWs.simulateMessage({ type: '_foreground' });

    // Wait for the async fetch to resolve
    await vi.waitFor(() => {
      expect(store.getState().messages.messages.length).toBeGreaterThan(0);
    });
  });

  it('always re-fetches on foreground even when messages already exist', async () => {
    const transport = mockTransport();
    const store = createReadyStore(transport);

    store.setState((s) => ({
      sessions: { ...s.sessions, active: 'sess-1' },
      messages: {
        ...s.messages,
        messages: [{ role: 'assistant', blocks: [], isStreaming: false } as never],
      },
    }));

    (transport.fetch as ReturnType<typeof vi.fn>).mockClear();

    lastWs.simulateMessage({ type: '_foreground' });

    await new Promise((r) => setTimeout(r, 50));

    const fetchCalls = (transport.fetch as ReturnType<typeof vi.fn>).mock.calls;
    const sessionMsgCalls = fetchCalls.filter(
      (c: unknown[]) => typeof c[0] === 'string' && (c[0] as string).includes('/messages'),
    );
    expect(sessionMsgCalls).toHaveLength(1);
  });

  it('does not clobber messages that arrived between fetch start and resolve', async () => {
    const transport = mockTransport();
    let resolveFetch!: (v: unknown) => void;
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('/messages')) {
        return new Promise((r) => {
          resolveFetch = r;
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve([]),
        text: () => Promise.resolve(''),
      });
    });
    const store = createReadyStore(transport);

    store.setState((s) => ({
      sessions: { ...s.sessions, active: 'sess-1' },
    }));

    // Trigger foreground — fetch starts but hasn't resolved yet
    lastWs.simulateMessage({ type: '_foreground' });

    // Meanwhile, live data arrives and populates the store
    store.setState((s) => ({
      messages: {
        ...s.messages,
        messages: [{ role: 'assistant', blocks: [], isStreaming: false } as never],
      },
    }));

    // Now the fetch resolves with stale data
    resolveFetch({
      ok: true,
      json: () =>
        Promise.resolve([
          { role: 'assistant', blocks: [{ type: 'text', text: 'stale' }], isStreaming: false },
          { role: 'assistant', blocks: [{ type: 'text', text: 'stale2' }], isStreaming: false },
        ]),
      text: () => Promise.resolve(''),
    });

    await new Promise((r) => setTimeout(r, 50));

    // Foreground recovery always calls RESTORE — invalid messages are filtered by the
    // reducer's shape validation, so only valid ones survive. The stale test data
    // lacks messageId and proper block structure, so RESTORE filters them out.
    // The original 1 live message persists since RESTORE merges.
    expect(store.getState().messages.messages).toHaveLength(1);
  });

  it('preserves streaming state when REST returns empty array', async () => {
    const transport = mockTransport();
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('/messages')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve([]),
          text: () => Promise.resolve(''),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve([]),
        text: () => Promise.resolve(''),
      });
    });
    const store = createReadyStore(transport);

    store.setState((s) => ({
      sessions: { ...s.sessions, active: 'sess-1' },
    }));

    // Simulate an in-progress streaming message
    const streamingCurrent = {
      messageId: 'msg-streaming',
      blocks: new Map([
        [
          'b0',
          {
            blockId: 'b0',
            blockType: 'text' as const,
            content: 'Let me check the memory vault.',
            done: false,
          },
        ],
      ]),
      blockOrder: ['b0'],
    };
    store.setState((s) => ({
      messages: {
        ...s.messages,
        messages: [
          {
            messageId: 'user-1',
            role: 'user' as const,
            timestamp: Date.now(),
            blocks: [{ blockId: 'u0', blockType: 'text' as const, content: 'hello' }],
          },
        ],
        current: streamingCurrent,
      },
    }));

    // Foreground fires — REST returns empty (timing gap)
    lastWs.simulateMessage({ type: '_foreground' });
    await new Promise((r) => setTimeout(r, 50));

    // Streaming state must survive — not wiped
    const state = store.getState().messages;
    expect(state.current).not.toBeNull();
    expect(state.current?.messageId).toBe('msg-streaming');
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0].messageId).toBe('user-1');
  });

  // syncRunningState removed — running state is server-authoritative.
  // Verify session_state_changed events correctly update running after foreground.
  it('session_state_changed updates running after foreground restore', async () => {
    const transport = mockTransport();
    const store = createReadyStore(transport);

    // Establish session so session-scoped event filter accepts sess-1 events
    lastWs.simulateMessage({ type: 'session_id', sessionId: 'sess-1' });

    // Session is idle
    expect(store.getState().messages.running).toBe(false);

    // Server sends session_state_changed: running
    lastWs.simulateMessage({
      type: 'session_state_changed',
      sessionId: 'sess-1',
      state: 'running',
      internalState: 'ACTIVE',
      timestamp: Date.now(),
    });
    expect(store.getState().messages.running).toBe(true);

    // Server sends session_state_changed: idle
    lastWs.simulateMessage({
      type: 'session_state_changed',
      sessionId: 'sess-1',
      state: 'idle',
      internalState: 'ENDED',
      timestamp: Date.now(),
    });
    expect(store.getState().messages.running).toBe(false);
  });
});

describe('account selection', () => {
  it('includes the selected account in the initial send payload', () => {
    const store = createReadyStore();
    store
      .getState()
      .sendMessage('hello', { accountId: 'work', model: 'sonnet', reasoningEffort: 'high' });
    expect(lastWs.parsedSent().find((m) => m.type === 'send')).toMatchObject({
      accountId: 'work',
      model: 'sonnet',
      reasoningEffort: 'high',
    });
  });

  it('sends an explicit null when thinking is reset to the model default', () => {
    const store = createReadyStore();
    store
      .getState()
      .sendMessage('hello', { accountId: 'work', model: 'sonnet', reasoningEffort: null });
    expect(lastWs.parsedSent().find((m) => m.type === 'send')).toMatchObject({
      accountId: 'work',
      model: 'sonnet',
      reasoningEffort: null,
    });
  });
});

describe('delivery status', () => {
  it('keeps pending delivery separate from an error', () => {
    const store = createMitzoStore(makeOptions());
    lastWs.completeHandshake();
    store.getState().sendMessage('hello');
    const command = lastWs.parsedSent().find((m) => m.type === 'send')!;
    lastWs.simulateMessage({
      type: '_send_pending',
      clientMsgId: command.clientMsgId,
      retrying: true,
    });
    expect(store.getState().sendError).toBeNull();
    expect(store.getState().sendStatus).toContain('retry');
    lastWs.simulateMessage({
      type: '_send_failed',
      clientMsgId: command.clientMsgId,
      error: 'Rejected',
    });
    expect(store.getState().sendStatus).toBeNull();
    expect(store.getState().sendError).toBe('Rejected');
  });

  it('surfaces delivery ambiguity without presenting it as a safe retry', () => {
    const store = createReadyStore();
    store.getState().sendMessage('hello');
    const command = lastWs.parsedSent().find((message) => message.type === 'send')!;
    const error =
      'The server may have accepted this message; check the conversation before sending it again.';

    lastWs.simulateMessage({
      type: '_send_uncertain',
      clientMsgId: command.clientMsgId,
      error,
    });

    expect(store.getState().sendStatus).toBeNull();
    expect(store.getState().sendError).toBe(error);
  });
});
it('sends question answers without losing the request identity', async () => {
  const store = createReadyStore();
  await store.getState().switchSession('test-session');
  const answers = { q1: ['Personal'] };
  store.getState().respondToPermission('question-1', 'once', answers);
  expect(lastWs.parsedSent()).toContainEqual({
    type: 'permission_response',
    sessionId: 'test-session',
    permId: 'question-1',
    decision: 'once',
    answers,
  });
});

it('keeps a second prompt visible after responding to the first', async () => {
  const store = createReadyStore();
  await store.getState().switchSession('test-session');
  for (const permId of ['p1', 'p2'])
    lastWs.simulateMessage({
      type: 'permission_request',
      sessionId: 'test-session',
      permId,
      toolName: 'Bash',
      toolInput: 'pwd',
    });
  store.getState().respondToPermission('p1', 'deny');
  expect(store.getState().messages.permission?.permId).toBe('p1');
  lastWs.simulateMessage({ type: 'permission_resolved', permId: 'p1', sessionId: 'test-session' });
  expect(store.getState().messages.permission?.permId).toBe('p2');
});

it('coordinates the server watch with the installed REST cursor', async () => {
  const transport = mockTransport();
  (transport.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
    ok: true,
    json: async () => ({ messages: [], current: null, cursor: 40 }),
  });
  const store = createReadyStore(transport);
  await store.getState().switchSession('history-race');
  expect(lastWs.parsedSent()).toContainEqual({
    type: 'switch_session',
    clientManagedWatches: true,
    sessionId: 'history-race',
    historyCursor: 40,
  });
});

it('advances the permission queue locally when expiry denial loses to server timeout', () => {
  const store = createReadyStore();
  const request = (permId: string) => ({ permId, toolName: 'Bash', toolInput: 'echo ok' });
  store.getState().dispatchMessages({ type: 'PERMISSION_REQUEST', payload: request('expired') });
  store.getState().dispatchMessages({ type: 'PERMISSION_REQUEST', payload: request('valid') });
  store.getState().expirePermission('expired');
  lastWs.simulateMessage({ type: 'permission_response_rejected', permId: 'expired', error: '409' });
  expect(store.getState().messages.permission?.permId).toBe('valid');
  expect(store.getState().messages.permissionQueue).toEqual([]);
});

it('reconciles a rejected dead card with live approvals instead of trapping the session', async () => {
  const store = createReadyStore();
  await store.getState().switchSession('test-session');
  const request = (permId: string) => ({
    permId,
    sessionId: 'test-session',
    toolName: 'Bash',
    toolInput: 'pwd',
  });
  store.getState().dispatchMessages({ type: 'PERMISSION_REQUEST', payload: request('dead') });
  lastWs.simulateMessage({
    type: 'permission_response_rejected',
    sessionId: 'test-session',
    permId: 'dead',
    error: 'Request expired',
    pendingPermissions: [request('live')],
  });
  expect(store.getState().messages.permission?.permId).toBe('live');
  expect(store.getState().messages.permission?.responseError).toBeUndefined();
  lastWs.simulateMessage({
    type: 'session_switched',
    sessionId: 'test-session',
    pendingPermissions: [],
  });
  expect(store.getState().messages.permission).toBeNull();
});

it('retains a rejected live question and its validation error', async () => {
  const store = createReadyStore();
  await store.getState().switchSession('test-session');
  const request = {
    permId: 'live',
    sessionId: 'test-session',
    toolName: 'AskUserQuestion',
    toolInput: '',
  };
  lastWs.simulateMessage({
    type: 'permission_response_rejected',
    sessionId: 'test-session',
    permId: 'live',
    error: 'Complete all questions',
    pendingPermissions: [request],
  });
  expect(store.getState().messages.permission).toMatchObject({
    permId: 'live',
    responseError: 'Complete all questions',
  });
});

it('reports launch delivery for the matching HTTP acknowledgement only', () => {
  const store = createReadyStore();
  const onDelivery = vi.fn();
  store.getState().sendMessage('Launch', { onDelivery });
  const id = store.getState().messages.messages.at(-1)!.messageId;
  lastWs.simulateMessage({ type: '_send_accepted', clientMsgId: 'unrelated', sessionId: 'other' });
  expect(onDelivery).not.toHaveBeenCalled();
  lastWs.simulateMessage({ type: '_send_accepted', clientMsgId: id, sessionId: 'target' });
  expect(onDelivery).toHaveBeenCalledExactlyOnceWith('accepted');
});

it('confirms a WebSocket launch from its matching persisted user message', () => {
  const store = createReadyStore();
  const onDelivery = vi.fn();
  store.getState().sendMessage('Launch', { onDelivery });
  const id = store.getState().messages.messages.at(-1)!.messageId;
  lastWs.simulateMessage({ type: 'session_id', sessionId: 'target' });
  lastWs.simulateMessage({
    type: 'user_message',
    sessionId: 'target',
    messageId: id,
    text: 'Launch',
  });
  expect(onDelivery).toHaveBeenCalledExactlyOnceWith('accepted');
});

it.each(['foreground', 'offscreen'] as const)(
  'binds an unassigned send only through its scoped exact initial echo while %s',
  async (scope) => {
    const store = createReadyStore();
    const onDelivery = vi.fn();
    const onSessionAssigned = vi.fn();
    store.getState().sendMessage('Initial draft', { onDelivery, onSessionAssigned });
    const id = store.getState().messages.messages.at(-1)!.messageId;
    const initialSocket = lastWs;
    lastWs.simulateMessage({ type: '_send_uncertain', clientMsgId: id });
    lastWs.simulateMessage({ type: 'user_message', messageId: id, text: 'Initial draft' });
    lastWs.simulateMessage({
      type: 'user_message',
      sessionId: 'unrelated',
      messageId: 'different',
      text: 'Other input',
    });
    expect(onDelivery).toHaveBeenCalledExactlyOnceWith('uncertain');
    expect(onSessionAssigned).not.toHaveBeenCalled();
    expect(store.getState().sessions.active).toBeNull();
    if (scope === 'offscreen') await store.getState().switchSession('other-chat');
    const echo = {
      type: 'user_message',
      sessionId: 'target',
      messageId: id,
      text: 'Initial draft',
    };
    lastWs.simulateMessage(echo);
    lastWs.simulateMessage(echo);
    lastWs.simulateMessage({ type: 'session_id', sessionId: 'target', clientMsgId: id });
    expect(onSessionAssigned).toHaveBeenCalledExactlyOnceWith('target');
    expect(onDelivery.mock.calls).toEqual([['uncertain'], ['accepted']]);
    expect(store.getState().sessions.active).toBe(scope === 'foreground' ? 'target' : 'other-chat');
    expect(store.getState().messages.messages.some((m) => m.messageId === id)).toBe(
      scope === 'foreground',
    );
    const sockets = [...new Set([initialSocket, lastWs])];
    expect(
      sockets.flatMap((socket) => socket.parsedSent()).filter((m) => m.type === 'send'),
    ).toEqual([expect.objectContaining({ clientMsgId: id, prompt: 'Initial draft' })]);
  },
);

it('rejects a foreign same-ID echo for an assigned observed ordinary send', async () => {
  const store = createReadyStore();
  await store.getState().switchSession('target');
  const onDelivery = vi.fn();
  store.getState().sendMessage('Exact draft', { onDelivery });
  const id = store.getState().messages.messages.at(-1)!.messageId;
  lastWs.simulateMessage({ type: '_send_uncertain', clientMsgId: id, sessionId: 'target' });
  expect(onDelivery).toHaveBeenCalledExactlyOnceWith('uncertain');
  lastWs.simulateMessage({
    type: 'user_message',
    sessionId: 'foreign',
    messageId: id,
    text: 'Exact draft',
  });
  expect(onDelivery).toHaveBeenCalledExactlyOnceWith('uncertain');
  lastWs.simulateMessage({ type: 'user_message', messageId: id, text: 'Exact draft' });
  expect(onDelivery).toHaveBeenCalledExactlyOnceWith('uncertain');
  const echo = { type: 'user_message', sessionId: 'target', messageId: id, text: 'Exact draft' };
  lastWs.simulateMessage(echo);
  lastWs.simulateMessage(echo);
  expect(onDelivery.mock.calls).toEqual([['uncertain'], ['accepted']]);
  expect(lastWs.parsedSent().filter((m) => m.type === 'send')).toEqual([
    expect.objectContaining({ clientMsgId: id, prompt: 'Exact draft' }),
  ]);
});

it('rejects foreign same-ID history and accepts the original ordinary send transcript once', async () => {
  const transport = mockTransport();
  const store = createReadyStore(transport);
  // Other stores can reconnect during awaits and replace the shared fixture pointer.
  const socket = lastWs;
  await store.getState().switchSession('target');
  const onDelivery = vi.fn();
  store.getState().sendMessage('Exact draft', { onDelivery });
  const id = store.getState().messages.messages.at(-1)!.messageId;
  await store.getState().switchSession('foreign');
  (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => ({
    ok: true,
    json: async () =>
      url.includes('/messages') ? [{ messageId: id, role: 'user', blocks: [], timestamp: 1 }] : [],
  }));
  socket.simulateMessage({ type: '_foreground' });
  await vi.waitFor(() =>
    expect(store.getState().messages.messages.some((m) => m.messageId === id)).toBe(true),
  );
  expect(onDelivery).not.toHaveBeenCalled();
  await store.getState().switchSession('target');
  socket.simulateMessage({ type: '_foreground' });
  await vi.waitFor(() => expect(onDelivery).toHaveBeenCalledExactlyOnceWith('accepted'));
  socket.simulateMessage({
    type: 'user_message',
    sessionId: 'target',
    messageId: id,
    text: 'Exact draft',
  });
  expect(onDelivery).toHaveBeenCalledExactlyOnceWith('accepted');
  expect(socket.parsedSent().filter((m) => m.type === 'send')).toHaveLength(1);
});

it('scopes offscreen reconnect receipts to their requested session instead of another send ID', async () => {
  const transport = mockTransport();
  const store = createReadyStore(transport);
  // Other test stores may reconnect during the transcript await and replace lastWs.
  const receiptSocket = lastWs;
  await store.getState().switchSession('offscreen');
  const offscreenDelivery = vi.fn();
  store.getState().sendMessage('Offscreen draft', { onDelivery: offscreenDelivery });
  const offscreenId = store.getState().messages.messages.at(-1)!.messageId;
  await store.getState().switchSession('target');
  const onDelivery = vi.fn();
  store.getState().sendMessage('Exact draft', { onDelivery });
  const id = store.getState().messages.messages.at(-1)!.messageId;
  (transport.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
    ok: true,
    json: async () => ({
      messages: [offscreenId, id].map((messageId) => ({
        messageId,
        role: 'user',
        blocks: [],
        timestamp: 1,
      })),
      cursor: 3,
    }),
  });
  receiptSocket.simulateMessage({
    type: 'session_reconnect_snapshot',
    sessionId: 'offscreen',
    cursor: 3,
    state: 'idle',
  });
  await vi.waitFor(() => expect(offscreenDelivery).toHaveBeenCalledExactlyOnceWith('accepted'));
  expect(onDelivery).not.toHaveBeenCalled();
  expect(store.getState().sessions.active).toBe('target');
  receiptSocket.simulateMessage({
    type: 'user_message',
    sessionId: 'target',
    messageId: id,
    text: 'Exact draft',
  });
  expect(onDelivery).toHaveBeenCalledExactlyOnceWith('accepted');
  expect(receiptSocket.parsedSent().filter((m) => m.type === 'send')).toHaveLength(2);
});

it('releases a WebSocket launch for retry when startup fails before assignment', () => {
  const store = createReadyStore();
  const onDelivery = vi.fn();
  store.getState().sendMessage('Launch', { onDelivery });
  lastWs.simulateMessage({ type: 'error', error: 'Startup rejected' });
  expect(onDelivery).toHaveBeenCalledExactlyOnceWith('failed');
  expect(store.getState().messages.running).toBe(false);
});

it('releases only the matching launch when startup fails after assignment', () => {
  const store = createReadyStore();
  const onDelivery = vi.fn();
  store.getState().sendMessage('Launch', { onDelivery });
  const id = store.getState().messages.messages.at(-1)!.messageId;
  lastWs.simulateMessage({ type: 'error', clientMsgId: 'other', error: 'Other startup rejected' });
  expect(onDelivery).not.toHaveBeenCalled();
  lastWs.simulateMessage({ type: 'session_id', sessionId: 'target' });
  lastWs.simulateMessage({ type: 'error', clientMsgId: 'other', error: 'Other startup rejected' });
  expect(onDelivery).not.toHaveBeenCalled();
  lastWs.simulateMessage({ type: 'error', clientMsgId: id, error: 'Startup rejected' });
  expect(onDelivery).toHaveBeenCalledExactlyOnceWith('failed');
  expect(store.getState().messages.running).toBe(false);
});

it.each(['new', 'switch'] as const)(
  'settles launch receipts after %s chat navigation without importing the old transcript',
  async (navigation) => {
    const store = createReadyStore();
    store.getState().setPendingSession({ prompt: 'Launch', context: 'Telos', telosTaskId: 'task' });
    store.getState().sendPendingSession();
    const id = store.getState().messages.messages.at(-1)!.messageId;
    lastWs.simulateMessage({ type: 'session_id', sessionId: 'launch-session' });
    if (navigation === 'new') store.getState().newSession();
    else await store.getState().switchSession('other-session');
    lastWs.simulateMessage({
      type: 'user_message',
      sessionId: 'launch-session',
      messageId: id,
      text: 'Launch',
    });
    expect(store.getState().pendingSession).toBeNull();
    expect(store.getState().pendingSessionSending).toBe(false);
    expect(store.getState().messages.messages.some((m) => m.messageId === id)).toBe(false);
  },
);

it('sends an approved briefing snapshot and account without replacing either with draft defaults', () => {
  const store = createReadyStore();
  store.getState().setPendingSession({
    prompt: 'Discuss this briefing',
    context: 'Briefing 2026-10-09',
    contextBlocks: ['Exact saved report'],
    sourceSnapshots: [
      { kind: 'briefing', date: '2026-10-09', revision: 'a'.repeat(64), content: 'Exact snapshot' },
    ],
    accountSelection: { accountId: 'work', model: 'luna', reasoningEffort: 'low' },
  });
  const assigned = vi.fn();
  store.getState().sendPendingSession({
    accountId: 'personal',
    model: 'other',
    contextBlocks: ['Extra context'],
    onSessionAssigned: assigned,
  });
  const sent = lastWs.parsedSent().find((message) => message.type === 'send');
  expect(sent).toMatchObject({
    accountId: 'work',
    model: 'luna',
    reasoningEffort: 'low',
    contextBlocks: ['Exact saved report', 'Extra context'],
    sourceSnapshots: [
      { kind: 'briefing', date: '2026-10-09', revision: 'a'.repeat(64), content: 'Exact snapshot' },
    ],
  });
  lastWs.simulateMessage({ type: 'session_id', sessionId: 'briefing-chat' });
  expect(assigned).toHaveBeenCalledWith('briefing-chat');
  const messageId = store.getState().messages.messages.at(-1)!.messageId;
  lastWs.simulateMessage({
    type: 'user_message',
    sessionId: 'briefing-chat',
    messageId,
    text: 'Discuss this briefing',
    sourceSnapshots: sent?.sourceSnapshots,
  });
  expect(store.getState().messages.messages.at(-1)?.sourceSnapshots).toEqual(sent?.sourceSnapshots);
});

it('does not restore cleared launch chrome on a late startup rejection', () => {
  const store = createReadyStore();
  store.getState().setPendingSession({ prompt: 'Launch', context: 'Telos' });
  store.getState().sendPendingSession();
  const id = store.getState().messages.messages.at(-1)!.messageId;
  lastWs.simulateMessage({ type: 'session_id', sessionId: 'launch-session' });
  store.getState().newSession();
  lastWs.simulateMessage({
    type: 'error',
    sessionId: 'launch-session',
    clientMsgId: id,
    error: 'Rejected',
  });
  expect(store.getState().pendingSession).toBeNull();
  expect(store.getState().pendingSessionSending).toBe(false);
});

it('clears queued launch chrome when New cancels an untransmitted send', () => {
  const store = createMitzoStore(makeOptions());
  store.getState().setPendingSession({ prompt: 'Queued launch', context: 'Telos' });
  store.getState().sendPendingSession();
  expect(store.getState().pendingSessionSending).toBe(true);
  store.getState().newSession();
  expect(store.getState().pendingSessionSending).toBe(false);
  expect(store.getState().pendingSession).toBeNull();
});

it('retains an offscreen launch reconnect subscription and reconciles its persisted receipt', async () => {
  const transport = mockTransport();
  const store = createReadyStore(transport);
  store.getState().setPendingSession({ prompt: 'Launch', context: 'Telos' });
  store.getState().sendPendingSession();
  const id = store.getState().messages.messages.at(-1)!.messageId;
  lastWs.simulateMessage({ type: 'session_id', sessionId: 'launch-session' });
  store.getState().newSession();
  const previousSocket = lastWs;
  store.getState().forceReconnect();
  await vi.waitFor(() => expect(lastWs).not.toBe(previousSocket));
  lastWs.completeHandshake();
  expect(lastWs.parsedSent().find((m) => m.type === 'reconnect')).toMatchObject({
    sessions: expect.arrayContaining([
      { sessionId: 'launch-session', lastSeq: 0, subscriptionId: expect.any(String) },
    ]),
  });
  (transport.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
    ok: true,
    json: async () => ({
      messages: [{ messageId: id, role: 'user', text: 'Launch', blocks: [], timestamp: 1 }],
      cursor: 3,
    }),
  });
  lastWs.simulateMessage({
    type: 'session_reconnect_snapshot',
    sessionId: 'launch-session',
    cursor: 3,
    state: 'idle',
  });
  await vi.waitFor(() => expect(store.getState().pendingSession).toBeNull());
  expect(store.getState().messages.messages).toHaveLength(0);
});

it.each(['new', 'switch'] as const)(
  'tracks a launch assigned after %s navigation without changing the selected chat',
  async (navigation) => {
    const transport = mockTransport();
    const store = createReadyStore(transport);
    store.getState().setPendingSession({ prompt: 'Launch', context: 'Telos' });
    store.getState().sendPendingSession();
    const id = store.getState().messages.messages.at(-1)!.messageId;
    if (navigation === 'new') store.getState().newSession();
    else await store.getState().switchSession('other-session');
    const selected = store.getState().sessions.active;
    lastWs.simulateMessage({ type: 'session_id', sessionId: 'late-launch', clientMsgId: id });
    expect(store.getState().sessions.active).toBe(selected);
    const previousSocket = lastWs;
    store.getState().forceReconnect();
    await vi.waitFor(() => expect(lastWs).not.toBe(previousSocket));
    lastWs.completeHandshake();
    expect(lastWs.parsedSent().find((m) => m.type === 'reconnect')).toMatchObject({
      sessions: expect.arrayContaining([
        { sessionId: 'late-launch', lastSeq: 0, subscriptionId: expect.any(String) },
      ]),
    });
    (transport.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      json: async () => ({
        messages: [{ messageId: id, role: 'user', text: 'Launch', blocks: [], timestamp: 1 }],
        cursor: 3,
      }),
    });
    lastWs.simulateMessage({
      type: 'session_reconnect_snapshot',
      sessionId: 'late-launch',
      cursor: 3,
      state: 'idle',
    });
    await vi.waitFor(() => expect(store.getState().pendingSession).toBeNull());
    expect(store.getState().sessions.active).toBe(selected);
    expect(store.getState().messages.messages).toHaveLength(0);
  },
);

it('does not select an offscreen launch when assignment follows its HTTP receipt', () => {
  const store = createReadyStore();
  store.getState().setPendingSession({ prompt: 'Launch', context: 'Telos' });
  store.getState().sendPendingSession();
  const id = store.getState().messages.messages.at(-1)!.messageId;
  store.getState().newSession();
  lastWs.simulateMessage({ type: '_send_accepted', clientMsgId: id, sessionId: 'late-launch' });
  expect(store.getState().pendingSession).toBeNull();
  expect(store.getState().sessions.active).toBeNull();
  lastWs.simulateMessage({ type: 'session_id', clientMsgId: id, sessionId: 'late-launch' });
  expect(store.getState().sessions.active).toBeNull();
});

it('removes the rejected optimistic launch before retrying without duplicating its prompt', () => {
  const store = createReadyStore();
  store.getState().setPendingSession({ prompt: 'Launch', context: 'Telos' });
  store.getState().sendPendingSession();
  const rejectedId = store.getState().messages.messages.at(-1)!.messageId;
  lastWs.simulateMessage({ type: 'session_id', sessionId: 'target', clientMsgId: rejectedId });
  lastWs.simulateMessage({ type: 'error', clientMsgId: rejectedId, error: 'Startup failed' });
  expect(store.getState().messages.messages.some((m) => m.messageId === rejectedId)).toBe(false);
  expect(store.getState().sendPendingSession()).toBe(false);
  store.getState().sendPendingSession();
  const retryId = store.getState().messages.messages.at(-1)!.messageId;
  lastWs.simulateMessage({ type: 'session_id', sessionId: 'target', clientMsgId: retryId });
  lastWs.simulateMessage({
    type: 'user_message',
    sessionId: 'target',
    messageId: retryId,
    text: 'Launch',
  });
  expect(store.getState().messages.messages.filter((m) => m.role === 'user')).toHaveLength(1);
  expect(store.getState().pendingSession).toBeNull();
});

it('keeps navigation on the selected session after the previous launch fails', async () => {
  const store = createReadyStore();
  store.getState().setPendingSession({ prompt: 'Launch', context: 'Telos', telosTaskId: 'task' });
  store.getState().sendPendingSession({ accountId: 'personal', model: 'luna' });
  const id = store.getState().messages.messages.at(-1)!.messageId;
  lastWs.simulateMessage({ type: 'session_id', sessionId: 'launch-a', clientMsgId: id });
  await store.getState().switchSession('unrelated-b');
  lastWs.simulateMessage({ type: 'error', clientMsgId: id, error: 'Startup failed' });
  expect(store.getState().sessions.active).toBe('unrelated-b');
  expect(store.getState().pendingSession).toBeNull();
  expect(store.getState().sendPendingSession()).toBe(false);
  expect(lastWs.parsedSent().filter((m) => m.type === 'send')).toHaveLength(1);
});

it('retires the first launch foreground assignment when a replacement opens in the draft', () => {
  const store = createReadyStore();
  store.getState().setPendingSession({ prompt: 'Launch A', context: 'A', telosTaskId: 'task-a' });
  store.getState().sendPendingSession();
  const a = store.getState().messages.messages.at(-1)!.messageId;
  store.getState().setPendingSession({ prompt: 'Launch B', context: 'B', telosTaskId: 'task-b' });
  lastWs.simulateMessage({ type: 'session_id', sessionId: 'session-a', clientMsgId: a });
  expect(store.getState().sessions.active).toBeNull();
  expect(store.getState().messages.messages).toHaveLength(0);
  store.getState().sendPendingSession();
  expect(
    lastWs
      .parsedSent()
      .filter((m) => m.type === 'send')
      .at(-1),
  ).toMatchObject({
    sessionId: null,
    prompt: 'Launch B',
    telosTaskId: 'task-b',
  });
  lastWs.simulateMessage({
    type: 'user_message',
    sessionId: 'session-a',
    messageId: a,
    text: 'Launch A',
  });
  expect(store.getState().pendingSession?.prompt).toBe('Launch B');
  expect(store.getState().pendingSessionSending).toBe(true);
});

it('retires a dismissed launch before a later launch opens in its unassigned draft', () => {
  const store = createReadyStore();
  store.getState().setPendingSession({ prompt: 'A', context: 'A' });
  store.getState().sendPendingSession();
  const a = store.getState().messages.messages.at(-1)!.messageId;
  store.getState().clearPendingSession();
  store.getState().setPendingSession({ prompt: 'B', context: 'B' });
  lastWs.simulateMessage({ type: 'session_id', sessionId: 'session-a', clientMsgId: a });
  expect(store.getState().sessions.active).toBeNull();
  store.getState().sendPendingSession();
  expect(
    lastWs
      .parsedSent()
      .filter((m) => m.type === 'send')
      .at(-1),
  ).toMatchObject({ sessionId: null, prompt: 'B' });
});

it('clears an unsent launch when opening an unrelated session', async () => {
  const store = createReadyStore();
  store.getState().setPendingSession({ prompt: 'Launch', context: 'Telos', telosTaskId: 'task' });
  await store.getState().switchSession('unrelated');
  expect(store.getState().pendingSession).toBeNull();
  expect(store.getState().sendPendingSession()).toBe(false);
  expect(store.getState().sessions.active).toBe('unrelated');
  expect(lastWs.parsedSent().filter((m) => m.type === 'send')).toHaveLength(0);
});

it('New clears launch chrome and fences late assignment from the previous launch', () => {
  const store = createReadyStore();
  store.getState().setPendingSession({ prompt: 'Launch', context: 'Briefing' });
  store.getState().sendPendingSession();
  const id = store.getState().messages.messages.at(-1)!.messageId;
  store.getState().newSession();
  expect(store.getState().pendingSession).toBeNull();
  expect(store.getState().pendingSessionSending).toBe(false);
  lastWs.simulateMessage({ type: 'session_id', sessionId: 'old-launch', clientMsgId: id });
  expect(store.getState().sessions.active).toBeNull();
  expect(store.getState().messages.messages).toEqual([]);
});

it.each([false, true])(
  'keeps an offscreen launch startup failure out of the selected running chat (assigned: %s)',
  async (assigned) => {
    const store = createReadyStore();
    store.getState().setPendingSession({ prompt: 'Launch', context: 'Telos' });
    store.getState().sendPendingSession();
    const a = store.getState().messages.messages.at(-1)!.messageId;
    if (assigned)
      lastWs.simulateMessage({ type: 'session_id', sessionId: 'launch-a', clientMsgId: a });
    await store.getState().switchSession('running-b');
    store.getState().dispatchMessages({ type: 'USER_SEND', text: 'B', clientMsgId: 'b-message' });
    const before = store.getState().messages;
    for (let duplicate = 0; duplicate < 2; duplicate++) {
      lastWs.simulateMessage({ type: 'error', clientMsgId: a, error: 'Startup failed' });
      expect(store.getState().messages).toEqual(before);
      expect(store.getState().sendError).toBeNull();
    }
    expect(store.getState().pendingSessionSending).toBe(false);
    expect(store.getState().sessions.active).toBe('running-b');
  },
);

it.each(['foreground', 'offscreen'] as const)(
  'notifies only the matching repository send of assignment while %s',
  async (scope) => {
    const store = createReadyStore();
    const assigned = vi.fn();
    store.getState().sendMessage('Edit repo', {
      repositoryWorkspaceId: '8ca30b0d-3e65-4eeb-8244-f6277350818f',
      onSessionAssigned: assigned,
    });
    const id = store.getState().messages.messages.at(-1)!.messageId;
    expect(lastWs.parsedSent().find((msg) => msg.type === 'send')).not.toHaveProperty(
      'onSessionAssigned',
    );
    if (scope === 'offscreen') await store.getState().switchSession('other-chat');
    lastWs.simulateMessage({ type: 'session_id', sessionId: 'other', clientMsgId: 'unrelated' });
    expect(assigned).not.toHaveBeenCalled();
    lastWs.simulateMessage({ type: 'session_id', sessionId: 'repo-chat', clientMsgId: id });
    expect(assigned).toHaveBeenCalledExactlyOnceWith('repo-chat');
  },
);

it('preserves the unassigned repository receipt when startup fails before assignment', () => {
  const store = createReadyStore();
  const assigned = vi.fn();
  store.getState().sendMessage('Edit repo', {
    repositoryWorkspaceId: '8ca30b0d-3e65-4eeb-8244-f6277350818f',
    onSessionAssigned: assigned,
  });
  const id = store.getState().messages.messages.at(-1)!.messageId;
  lastWs.simulateMessage({ type: 'error', clientMsgId: id, error: 'Startup rejected' });
  lastWs.simulateMessage({ type: 'session_id', sessionId: 'unrelated', clientMsgId: 'different' });
  expect(assigned).not.toHaveBeenCalled();
});

it('settles only a matching session/control/command interrupt rejection without losing live state', async () => {
  const store = createReadyStore();
  await store.getState().switchSession('child');
  lastWs.simulateMessage({ type: 'session_state_changed', sessionId: 'child', state: 'running' });
  lastWs.simulateMessage({ type: 'message_start', sessionId: 'child', messageId: 'live' });
  const current = store.getState().messages.current;
  const failed = vi.fn();
  store.getState().interruptMessage('Rejected exact draft', { onDelivery: failed });
  const command = lastWs.parsedSent().find((message) => message.type === 'interrupt')!;
  for (const override of [
    { sessionId: 'other' },
    { clientMsgId: 'unrelated' },
    { control: 'send' },
  ]) {
    lastWs.simulateMessage({
      type: 'session_control_rejected',
      sessionId: 'child',
      control: 'interrupt',
      clientMsgId: command.clientMsgId,
      error: 'Use contributor controls',
      ...override,
    });
    expect(failed).not.toHaveBeenCalled();
    expect(
      store
        .getState()
        .messages.messages.some((message) => message.messageId === command.clientMsgId),
    ).toBe(true);
  }
  lastWs.simulateMessage({
    type: 'session_control_rejected',
    sessionId: 'child',
    control: 'interrupt',
    clientMsgId: command.clientMsgId,
    error: 'Use contributor controls',
  });
  expect(failed).toHaveBeenCalledExactlyOnceWith('failed');
  expect(
    store.getState().messages.messages.some((message) => message.messageId === command.clientMsgId),
  ).toBe(false);
  expect(store.getState().messages.current).toBe(current);
  expect(store.getState().messages.running).toBe(true);
});

it('keeps scoped refusal feedback for ordinary sends that have no composer delivery observer', async () => {
  const store = createReadyStore();
  await store.getState().switchSession('child');
  lastWs.simulateMessage({ type: 'session_state_changed', sessionId: 'child', state: 'running' });
  lastWs.simulateMessage({ type: 'message_start', sessionId: 'child', messageId: 'live' });
  const stream = store.getState().messages.current;
  store.getState().sendMessage('ordinary submitted input');
  const command = lastWs.parsedSent().find((message) => message.type === 'send')!;
  lastWs.simulateMessage({
    type: 'session_control_rejected',
    sessionId: 'child',
    control: 'send',
    clientMsgId: command.clientMsgId,
    error: 'Use contributor controls',
  });
  expect(store.getState().messages.messages.at(-1)?.blocks[0]?.content).toContain(
    'Use contributor controls',
  );
  expect(store.getState().messages.current).toBe(stream);
  expect(store.getState().messages.running).toBe(true);
});

it('clears a previous approval error before every retry so identical rejections remain retryable', async () => {
  const store = createReadyStore();
  await store.getState().switchSession('test-session');
  lastWs.simulateMessage({
    type: 'permission_request',
    sessionId: 'test-session',
    permId: 'retry',
    toolName: 'Bash',
    toolInput: 'echo ok',
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    lastWs.simulateMessage({
      type: 'permission_response_rejected',
      sessionId: 'test-session',
      permId: 'retry',
      error: 'Same retryable conflict',
    });
    expect(store.getState().messages.permission?.responseError).toBe('Same retryable conflict');
    store.getState().respondToPermission('retry', 'always');
    expect(store.getState().messages.permission?.responseError).toBeUndefined();
    expect(store.getState().messages.permission?.permId).toBe('retry');
  }
});

it.each(['unavailable', 'throws'])(
  'keeps an approval retryable when transport %s',
  async (failure) => {
    const store = createReadyStore();
    await store.getState().switchSession('test-session');
    lastWs.simulateMessage({
      type: 'permission_request',
      sessionId: 'test-session',
      permId: 'unsent',
      toolName: 'Bash',
      toolInput: 'echo ok',
    });
    const socket = lastWs;
    if (failure === 'unavailable') socket.readyState = WS_READY_STATE.CLOSED;
    else
      vi.spyOn(socket, 'send').mockImplementation(() => {
        throw new Error('Offline transport');
      });
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => store.getState().respondToPermission('unsent', 'always')).not.toThrow();
      expect(store.getState().messages.permission).toMatchObject({
        permId: 'unsent',
        responseError: expect.stringContaining('try again'),
      });
    }
    expect(
      socket.parsedSent().filter((message) => message.type === 'permission_response'),
    ).toHaveLength(0);
  },
);

it.each(['public', 'protocol'])(
  'restores retry for an unconfirmed response on an authoritative %s snapshot without resending',
  async (path) => {
    const store = createReadyStore();
    await store.getState().switchSession('test-session');
    const question = {
      permId: 'lost',
      sessionId: 'test-session',
      toolName: 'AskUserQuestion',
      toolInput: '',
      questions: [
        {
          id: 'choice',
          header: 'Choice',
          question: 'Choose?',
          multiSelect: false,
          options: [{ label: 'Yes', description: '' }],
        },
      ],
    };
    lastWs.simulateMessage({ type: 'permission_request', ...question });
    lastWs.simulateMessage({
      type: 'permission_request',
      sessionId: 'test-session',
      permId: 'queued',
      toolName: 'Write',
      toolInput: 'notes',
    });
    store.getState().respondToPermission('lost', 'once', { choice: ['Yes'] });
    const sent = lastWs
      .parsedSent()
      .filter((message) => message.type === 'permission_response').length;
    const permissions = [
      question,
      { permId: 'queued', sessionId: 'test-session', toolName: 'Write', toolInput: 'notes' },
    ];
    if (path === 'public')
      store.getState().dispatchMessages({ type: 'PERMISSION_SNAPSHOT', permissions });
    else
      lastWs.simulateMessage({
        type: 'session_reconnect_snapshot',
        sessionId: 'test-session',
        cursor: 0,
        cursorValid: true,
        state: 'idle',
        pendingPermissions: permissions,
      });
    expect(store.getState().messages.permission).toMatchObject({
      ...question,
      responseError: expect.stringContaining('try again'),
    });
    expect(store.getState().messages.permissionQueue?.[0]?.responseError).toBeUndefined();
    expect(
      lastWs.parsedSent().filter((message) => message.type === 'permission_response'),
    ).toHaveLength(sent);
  },
);

describe('history pages', () => {
  const message = (id: string, startedSeq: number) => ({
    messageId: id,
    role: 'assistant' as const,
    startedSeq,
    blocks: [{ blockId: `${id}-b`, blockType: 'text' as const, content: id }],
  });
  type Body = Record<string, unknown> | ((url: string) => Record<string, unknown> | Error);
  function serve(routes: Array<[RegExp, Body]>) {
    const transport = mockTransport();
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => {
      const route = routes.find(([pattern]) => pattern.test(url));
      const body = typeof route?.[1] === 'function' ? route[1](url) : (route?.[1] ?? []);
      if (body instanceof Error) throw body;
      return { ok: true, json: () => Promise.resolve(body), text: () => Promise.resolve('') };
    });
    return transport;
  }
  // Array order matters: the transcript keeps unsequenced rows at their index.
  const ids = (store: StoreApi<MitzoStoreState>) =>
    store.getState().messages.messages.map((m) => m.messageId);
  const hoisted = {
    messageId: 'initial',
    role: 'user' as const,
    blocks: [{ blockId: 'initial-b', blockType: 'text' as const, content: 'first prompt' }],
  };

  it('opens with the newest page and prepends older pages until the history is complete', async () => {
    const transport = serve([
      [/before=10/, { messages: [message('a', 2), message('b', 6)], current: null, cursor: 30 }],
      [
        /transcript=1&limit=40$/,
        {
          messages: [message('c', 10), message('d', 20)],
          current: null,
          cursor: 30,
          olderBefore: 10,
          replySources: [message('origin', 1)],
        },
      ],
    ]);
    const store = createReadyStore(transport);
    await store.getState().switchSession('s');
    expect(ids(store)).toEqual(['c', 'd']);
    expect(store.getState().historyWindow).toEqual({ sessionId: 's', olderBefore: 10 });
    expect(store.getState().historyReplyOriginals.map((m) => m.messageId)).toEqual(['origin']);

    await store.getState().loadOlderMessages();
    expect(transport.fetch).toHaveBeenLastCalledWith(
      '/api/sessions/s/messages?transcript=1&limit=40&before=10',
      expect.anything(),
    );
    expect(ids(store)).toEqual(['a', 'b', 'c', 'd']);
    expect(store.getState().historyWindow).toEqual({ sessionId: 's', olderBefore: null });

    const calls = (transport.fetch as ReturnType<typeof vi.fn>).mock.calls.length;
    await store.getState().loadOlderMessages();
    expect((transport.fetch as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(calls);
  });

  it('keeps the loaded range, hoisted prompt first, when a recovery page is newer', async () => {
    let recovery: Record<string, unknown> = {};
    const transport = serve([
      [
        /before=10/,
        { messages: [hoisted, message('a', 2), message('b', 6)], current: null, cursor: 30 },
      ],
      [/throughSeq=40/, () => recovery],
      [
        /transcript=1&limit=40$/,
        {
          messages: [message('c', 10), message('d', 20)],
          current: null,
          cursor: 30,
          olderBefore: 10,
        },
      ],
    ]);
    const store = createReadyStore(transport);
    await store.getState().switchSession('s');
    await store.getState().loadOlderMessages();
    // The recovery page starts inside the range this view already applied (through 30).
    recovery = {
      messages: [message('d', 20), message('e', 35)],
      current: null,
      cursor: 40,
      olderBefore: 20,
    };
    lastWs.simulateMessage({
      type: 'session_reconnect_snapshot',
      sessionId: 's',
      cursor: 40,
      cursorValid: true,
      state: 'idle',
    });
    await vi.waitFor(() => expect(ids(store)).toContain('e'));
    expect(transport.fetch).toHaveBeenCalledWith(
      '/api/sessions/s/messages?throughSeq=40&limit=40',
      expect.anything(),
    );
    expect(ids(store)).toEqual(['initial', 'a', 'b', 'c', 'd', 'e']);
    expect(store.getState().historyWindow).toEqual({ sessionId: 's', olderBefore: null });
  });

  it.each([
    ['an authoritative replacement', false],
    ['a page starting after the applied cursor', true],
  ])('drops older rows before %s and records its boundary', async (_case, cursorValid) => {
    const transport = serve([
      [
        /throughSeq=40/,
        { messages: [message('e', 35)], current: null, cursor: 40, olderBefore: 35 },
      ],
      [/before=10/, { messages: [hoisted, message('a', 2)], current: null, cursor: 30 }],
      [
        /transcript=1&limit=40$/,
        {
          messages: [message('c', 10), message('d', 20)],
          current: null,
          cursor: 30,
          olderBefore: 10,
        },
      ],
    ]);
    const store = createReadyStore(transport);
    await store.getState().switchSession('s');
    await store.getState().loadOlderMessages();
    expect(ids(store)).toEqual(['initial', 'a', 'c', 'd']);
    lastWs.simulateMessage({
      type: 'session_reconnect_snapshot',
      sessionId: 's',
      cursor: 40,
      cursorValid,
      state: 'idle',
    });
    await vi.waitFor(() => expect(ids(store)).toEqual(['e']));
    expect(store.getState().historyWindow).toEqual({ sessionId: 's', olderBefore: 35 });
  });

  it('reports a failed older page, keeps the view and retries', async () => {
    let fail = true;
    const transport = serve([
      [
        /before=10/,
        () =>
          fail ? new Error('offline') : { messages: [message('a', 2)], current: null, cursor: 30 },
      ],
      [
        /transcript=1&limit=40$/,
        { messages: [message('c', 10)], current: null, cursor: 30, olderBefore: 10 },
      ],
    ]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = createReadyStore(transport);
    await store.getState().switchSession('s');
    await store.getState().loadOlderMessages();
    expect(store.getState().olderHistoryError).toMatch(/earlier messages/);
    expect(store.getState().olderHistoryLoading).toBe(false);
    expect(ids(store)).toEqual(['c']);
    expect(warn).toHaveBeenCalledWith(
      '[mitzo] earlier messages failed to load',
      expect.objectContaining({ code: 'older_history_load_failed' }),
    );
    fail = false;
    await store.getState().loadOlderMessages();
    expect(store.getState().olderHistoryError).toBeNull();
    expect(ids(store)).toEqual(['a', 'c']);
    warn.mockRestore();
  });

  it('discards an older page that resolves after switching chats', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const transport = mockTransport();
    (transport.fetch as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => {
      if (url.includes('before=10')) await gate;
      const body = url.includes('/s/')
        ? url.includes('before=')
          ? { messages: [message('old', 2)], current: null, cursor: 30 }
          : { messages: [message('c', 10)], current: null, cursor: 30, olderBefore: 10 }
        : { messages: [message('other', 5)], current: null, cursor: 5 };
      return { ok: true, json: () => Promise.resolve(body), text: () => Promise.resolve('') };
    });
    const store = createReadyStore(transport);
    await store.getState().switchSession('s');
    const older = store.getState().loadOlderMessages();
    await store.getState().switchSession('t');
    release();
    await older;
    expect(ids(store)).toEqual(['other']);
    expect(store.getState().historyWindow).toEqual({ sessionId: 't', olderBefore: null });
  });
});
