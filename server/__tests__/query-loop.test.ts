import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SessionTransport } from '../../packages/harness/src/session-transport.js';
import { ConnectionRegistry } from '../../packages/harness/src/connection-registry.js';
import {
  runQueryLoop,
  drainQueryLoopFinalization,
  UNCLASSIFIED_TURN_FAILURE,
} from '../query-loop.js';
import { classifyProviderFailure } from '../provider-failure.js';
import * as notificationCenter from '../notification-center.js';
import * as ntfyTransport from '../notify.js';
import * as pushoverTransport from '../pushover.js';
import { registerPermissionNotificationOwner } from '@mitzo/harness';
import { CodexSessionEvents } from '../codex-session-events.js';
import type { SessionRegistry } from '../session-registry.js';
import { EventStore } from '../event-store.js';
import { SessionRuntimeError } from '../session-runtime-error.js';
import { OrdinaryLocalVertexCommandOwner } from '../ordinary-local-vertex-command-owner.js';
import {
  OrdinarySdkTurnEvidence,
  observeOrdinarySdkResult,
  readOrdinarySdkTurnDiagnostic,
} from '../ordinary-sdk-turn-evidence.js';
import { readOwnedVertexRetrySource } from '../ordinary-local-vertex-queue.js';
import { sdkPersistenceFailure } from '../sdk-persistence-diagnostics.js';
import {
  LIMIT_RESETS_AT_SECONDS,
  LIMIT_SESSION,
  limitResult,
  rateLimitEvent,
  syntheticLimitReply,
  toolUseReply,
} from './fixtures/claude-usage-limit.js';
import type { Span as OTelSpan } from '@opentelemetry/api';

const persistenceWarning = vi.hoisted(() => ({ cause: undefined as Error | undefined }));
const queryLoopLogs = vi.hoisted(
  () => [] as { level: string; message: string; context?: Record<string, unknown> }[],
);
const turnUsageLogs = vi.hoisted(
  () => [] as { level: string; message: string; context?: Record<string, unknown> }[],
);
vi.mock('../logger.js', async (original) => {
  const module = await original<typeof import('../logger.js')>();
  return {
    ...module,
    createLogger(name: string) {
      const logger = module.createLogger(name);
      return {
        ...logger,
        info(message: string, context?: Record<string, unknown>) {
          if (name === 'query-loop') queryLoopLogs.push({ level: 'info', message, context });
          if (name === 'turn-usage') turnUsageLogs.push({ level: 'info', message, context });
          logger.info(message, context);
        },
        warn(message: string, context?: Record<string, unknown>) {
          if (name === 'query-loop') queryLoopLogs.push({ level: 'warn', message, context });
          if (name === 'turn-usage') turnUsageLogs.push({ level: 'warn', message, context });
          if (
            name === 'query-loop' &&
            message === 'Claude native persistence was not confirmed' &&
            persistenceWarning.cause
          )
            throw persistenceWarning.cause;
          logger.warn(message, context);
        },
      };
    },
  };
});

/** Lightweight in-memory span for testing OTel instrumentation. */
interface RecordedEvent {
  name: string;
  attributes?: Record<string, unknown>;
}
interface TestSpan {
  name: string;
  attributes: Record<string, unknown>;
  events: RecordedEvent[];
  status: { code: number; message?: string };
  ended: boolean;
  endCount: number;
}

function createTestSpan(name: string): TestSpan & OTelSpan {
  const span: TestSpan = {
    name,
    attributes: {},
    events: [],
    status: { code: 0 },
    ended: false,
    endCount: 0,
  };
  return {
    ...span,
    setAttribute(k: string, v: unknown) {
      span.attributes[k] = v;
      return this;
    },
    setAttributes(attrs: Record<string, unknown>) {
      Object.assign(span.attributes, attrs);
      return this;
    },
    addEvent(eName: string, attrs?: Record<string, unknown>) {
      span.events.push({ name: eName, attributes: attrs });
      return this;
    },
    setStatus(s: { code: number; message?: string }) {
      span.status = s;
      return this;
    },
    end() {
      span.ended = true;
      span.endCount += 1;
    },
    updateName(n: string) {
      span.name = n;
      return this;
    },
    isRecording: () => true,
    recordException: () => {},
    spanContext: () => ({ traceId: 'test', spanId: 'test', traceFlags: 1 }),
    get ended() {
      return span.ended;
    },
    get endCount() {
      return span.endCount;
    },
    get status() {
      return span.status;
    },
    // Expose internals for assertions
    get _events() {
      return span.events;
    },
    get _name() {
      return span.name;
    },
  } as unknown as TestSpan & OTelSpan;
}

/** Collects all spans created by the mocked tracer. */
const recordedSpans: (TestSpan & OTelSpan)[] = [];

vi.mock('../tracing.js', () => ({
  tracer: {
    startSpan(name: string) {
      const s = createTestSpan(name);
      recordedSpans.push(s);
      return s;
    },
  },
}));

/** Create a fake SessionTransport that records sent messages */
function fakeTransport(): SessionTransport & { sent: Record<string, unknown>[] } {
  const sent: Record<string, unknown>[] = [];
  return {
    send: vi.fn((data: Record<string, unknown>) => sent.push(data)),
    isOpen: () => true,
    sent,
  } as unknown as SessionTransport & { sent: Record<string, unknown>[] };
}

/** Create a minimal SessionRegistry stub with currentSnapshot support */
function fakeRegistry(
  transport: SessionTransport,
  opts?: { attached?: boolean; observers?: Set<SessionTransport> },
): SessionRegistry {
  let removed = false;
  let attached = opts?.attached ?? true;
  const session = {
    transport,
    sessionId: undefined as string | undefined,
    currentSnapshot: null as null | { messageId: string; blocks: unknown[] },
    observers: opts?.observers ?? new Set<SessionTransport>(),
    cumulativeSessionTokens: 0,
    cumulativeCostUsd: 0,
  };
  return {
    get: vi.fn(() => (removed ? null : session)),
    findBySessionId: vi.fn(() => undefined),
    setSessionId: vi.fn((_, id: string) => {
      session.sessionId = id;
    }),
    remove: vi.fn(() => {
      removed = true;
    }),
    setMode: vi.fn(),
    isAttached: vi.fn(() => attached),
    isSuspended: vi.fn(() => false),
    bufferEvent: vi.fn(() => false),
    _setAttached: (v: boolean) => {
      attached = v;
    },
    _drop: () => {
      removed = true;
    },
  } as unknown as SessionRegistry;
}

/** Build an async iterable from an array of SDK events */
async function* eventStream(events: Record<string, unknown>[]) {
  for (const e of events) yield e;
}

/** Helper: v2 message matcher (ignores ts) */
function v2msg(type: string, rest: Record<string, unknown> = {}) {
  return expect.objectContaining({ v: 2, type, ...rest });
}

it.each([
  ['session_writes_lost', false],
  ['mirror_error', false],
  ['session_writes_lost', true],
] as const)(
  'retains sanitized %s feedback through live/cold clients when logging fails=%s',
  async (subtype, failLogging) => {
    const { parseServerMessage } = await import('../../packages/client/src/protocol-parser.js');
    const { messagesReducer, INITIAL_MESSAGES_STATE } =
      await import('../../packages/client/src/slices/messages.js');
    const { replayEventsToMessages } = await import('../conversation-transcript.js');
    const transport = fakeTransport();
    const registry = fakeRegistry(transport);
    const sessionId = 'native-persistence';
    registry.setSessionId('client', sessionId);
    const store = new EventStore(':memory:');
    store.upsertSession({ sessionId, cwd: '/offline' });
    store.append(sessionId, 'user_message', {
      v: 2,
      type: 'user_message',
      sessionId,
      messageId: 'retained-input',
      text: 'Retained request',
    });
    const event = {
      type: 'system',
      subtype,
      session_id: sessionId,
      uuid: 'e6bd8754-8fc1-42e3-a580-ad9027af6066',
      error_code: 'ENOSPC',
      lost: ['transcript'],
      transcript_session_ids: [sessionId],
      error: 'PRIVATE_PROVIDER_PAYLOAD',
      key: { projectKey: 'PRIVATE_PROJECT', sessionId },
    };
    persistenceWarning.cause = failLogging ? new Error('PRIVATE_LOGGING_CAUSE') : undefined;
    try {
      await runQueryLoop(
        eventStream([{ type: 'result', session_id: sessionId, is_error: false }, event, event]),
        'client',
        registry,
        new AbortController(),
        store,
      );
      const notices = transport.sent.filter((event) => event.code === `claude_${subtype}`);
      expect(notices).toHaveLength(1);
      const notice = notices[0];
      expect(notice).toMatchObject({
        type: 'error',
        nonfatal: true,
        sessionId,
        correlationId: 'e6bd8754-8fc1-42e3-a580-ad9027af6066',
      });
      expect(notice?.error).toMatch(
        subtype === 'mirror_error' ? /transcript mirror/i : /native transcript/i,
      );
      expect(notice?.error).toMatch(/not.*verified|unverified/i);
      expect(JSON.stringify(notice)).not.toContain('PRIVATE_PROVIDER_PAYLOAD');
      const retained = sdkPersistenceFailure(String(notice.correlationId), sessionId);
      expect(retained?.event).toBe(event);
      expect(retained?.reportingCause).toBe(persistenceWarning.cause);
      expect(sdkPersistenceFailure(String(notice.correlationId), 'foreign')).toBeUndefined();
      const setRunning = vi.fn();
      const parsed = parseServerMessage(
        notice as never,
        { currentSessionId: sessionId },
        {
          onSessionAssigned: vi.fn(),
          onSessionExpired: vi.fn(),
          setWsRunning: setRunning,
        },
        'client',
      );
      const state = parsed.messagesActions.reduce(messagesReducer, {
        ...INITIAL_MESSAGES_STATE,
        running: true,
        current: { messageId: 'queued-successor-output', blocks: new Map(), blockOrder: [] },
      });
      expect(setRunning).not.toHaveBeenCalled();
      expect(state.running).toBe(true);
      expect(state.current?.messageId).toBe('queued-successor-output');
      expect(state.messages.at(-1)?.blocks[0].content).toContain(String(notice?.error));
      const restored = replayEventsToMessages(store.getEventsAfter(sessionId, 0));
      expect(restored.some((message) => message.messageId === 'retained-input')).toBe(true);
      expect(
        restored.some((message) => message.messageId === state.messages.at(-1)?.messageId),
      ).toBe(true);
      expect(JSON.stringify(restored)).not.toContain('PRIVATE_PROVIDER_PAYLOAD');
    } finally {
      persistenceWarning.cause = undefined;
      store.close();
    }
  },
);

it('retains exact finalization after registry removal and refuses unknown owners', async () => {
  const registry = fakeRegistry(fakeTransport());
  const session = registry.get('client')!;
  registry.setSessionId('client', 'session');
  await expect(drainQueryLoopFinalization(session)).rejects.toThrow(/unavailable/i);
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  async function* stream() {
    yield { type: 'result', session_id: 'session' };
    await barrier;
  }
  const running = runQueryLoop(stream(), 'client', registry, new AbortController());
  let drained = false;
  const waiting = drainQueryLoopFinalization(session).then(() => {
    drained = true;
  });
  await Promise.resolve();
  expect(drained).toBe(false);
  release();
  await running;
  await waiting;
  expect(registry.remove).toHaveBeenCalled();
  await drainQueryLoopFinalization(session);
});

it('reports completion only at the provider result, across message gaps and later turns', async () => {
  const transport = fakeTransport();
  const registry = fakeRegistry(transport);
  registry.setSessionId('client', 'session');
  const onTurnStart = vi.fn();
  const onTurnEnd = vi.fn();
  const gaps: unknown[] = [];
  const completions: number[] = [];
  async function* stream() {
    for (let turn = 0; turn < 2; turn++) {
      yield { type: 'provider_turn_start', session_id: 'session', turn_id: `turn-${turn}` };
      for (let message = 0; message < 2; message++) {
        yield {
          type: 'stream_event',
          event: { type: 'message_start', message: { id: `${turn}-${message}` } },
        };
        yield { type: 'assistant', session_id: 'session', message: { content: [] } };
        gaps.push({
          snapshot: registry.get('client')!.currentSnapshot,
          completed: onTurnEnd.mock.calls.length,
        });
      }
      yield { type: 'result', session_id: 'session' };
      completions.push(onTurnEnd.mock.calls.length);
    }
  }
  await runQueryLoop(stream(), 'client', registry, new AbortController(), undefined, undefined, {
    onTurnStart,
    onTurnEnd,
  });
  expect(onTurnStart).toHaveBeenCalledWith('client');
  expect(onTurnEnd).toHaveBeenCalledTimes(2);
  expect(gaps).toEqual([0, 0, 1, 1].map((completed) => ({ snapshot: null, completed })));
  expect(completions).toEqual([1, 2]);
});

it('updates two interleaved message snapshots without searching their block arrays', async () => {
  const run = async (sessionId: string) => {
    const transport = fakeTransport();
    const registry = fakeRegistry(transport);
    registry.setSessionId('client', sessionId);
    let visits = 0;
    let contents: string[] = [];
    let allDone = false;
    let cleared = false;
    async function* stream() {
      yield { type: 'stream_event', event: { type: 'message_start', message: { id: sessionId } } };
      for (let index = 0; index < 100; index++) {
        yield {
          type: 'stream_event',
          event: {
            type: 'content_block_start',
            index,
            content_block: { type: 'text' },
          },
        };
      }
      const snapshot = registry.get('client')!.currentSnapshot!;
      for (const block of snapshot.blocks) {
        const id = block.blockId;
        Object.defineProperty(block, 'blockId', {
          get() {
            visits++;
            return id;
          },
        });
      }
      for (let index = 0; index < 100; index++) {
        yield {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index,
            delta: { type: 'text_delta', text: `${sessionId}-${index}` },
          },
        };
      }
      contents = snapshot.blocks.map((b) => b.content);
      // The completed assistant payload can arrive before block stops. Force
      // completion through result and retain the same reconnect snapshot objects.
      yield { type: 'assistant', session_id: sessionId, message: { content: [] } };
      yield { type: 'result', session_id: sessionId };
      allDone = snapshot.blocks.every((b) => b.done);
      cleared = registry.get('client')!.currentSnapshot === null;
    }
    await runQueryLoop(stream(), 'client', registry, new AbortController());
    expect(contents).toEqual(Array.from({ length: 100 }, (_, index) => `${sessionId}-${index}`));
    expect(allDone).toBe(true);
    expect(cleared).toBe(true);
    expect(transport.sent.filter((e) => e.type === 'block_end')).toHaveLength(100);
    expect(transport.sent.filter((e) => e.type === 'message_end')).toHaveLength(1);
    return visits;
  };
  expect(await Promise.all([run('first'), run('second')])).toEqual([0, 0]);
});

it('does not let duplicate block stops finish another open block', async () => {
  const transport = fakeTransport();
  const registry = fakeRegistry(transport);
  let prematureEnds: number | undefined;
  let activeContent: string | undefined;
  async function* stream() {
    yield { type: 'stream_event', event: { type: 'message_start', message: { id: 'message' } } };
    for (const index of [0, 1]) {
      yield {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index,
          content_block: { type: 'text' },
        },
      };
    }
    yield { type: 'assistant', session_id: 'session', message: { content: [] } };
    for (const index of [0, 0, 99]) {
      yield { type: 'stream_event', event: { type: 'content_block_stop', index } };
    }
    prematureEnds = transport.sent.filter((e) => e.type === 'message_end').length;
    yield {
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'text_delta', text: 'still active' },
      },
    };
    activeContent = registry.get('client')?.currentSnapshot?.blocks[1].content;
    yield { type: 'stream_event', event: { type: 'content_block_stop', index: 1 } };
  }
  await runQueryLoop(stream(), 'client', registry, new AbortController());
  expect(prematureEnds).toBe(0);
  expect(activeContent).toBe('still active');
  expect(transport.sent.filter((e) => e.type === 'block_end')).toHaveLength(2);
  expect(transport.sent.filter((e) => e.type === 'message_end')).toHaveLength(1);
});

describe('runQueryLoop', () => {
  let transport: SessionTransport & { sent: Record<string, unknown>[] };
  let registry: SessionRegistry;
  const clientId = 'test-client';
  let abortController: AbortController;

  it('keeps native observed usage through completion and late updates without billing it', async () => {
    const sessionId = 'native-usage';
    registry.get(clientId)!.sessionId = sessionId;
    const store = new EventStore(':memory:');
    store.upsertSession({ sessionId, cwd: '/tmp' });
    await runQueryLoop(
      eventStream([
        { type: 'provider_turn_start', session_id: sessionId, turn_id: 'turn' },
        {
          type: 'provider_usage',
          agentContext: 12300,
          contextCeiling: 128000,
          sessionTotal: 24600,
          sessionTotalStatus: 'observed',
        },
        { type: 'result', session_id: sessionId, is_error: false, usage_status: 'unknown' },
        {
          type: 'provider_usage',
          agentContext: 12400,
          contextCeiling: 128000,
          sessionTotal: 24800,
          sessionTotalStatus: 'observed',
        },
      ]),
      clientId,
      registry,
      abortController,
      store,
    );
    const updates = transport.sent.filter((e) => e.type === 'token_update');
    expect(updates.at(-1)).toMatchObject({
      agentContext: 12400,
      contextCeiling: 128000,
      sessionTotal: 24800,
      sessionTotalStatus: 'observed',
      turnIndex: 1,
    });
    expect(updates.find((e) => e.sessionTotal === 24600)).toBeTruthy();
    expect(updates.every((e) => e.contextCeiling !== 200000)).toBe(true);
    expect(
      store
        .getSessionEvents(sessionId)
        .filter((e) => e.type === 'token_update')
        .at(-1)?.payload,
    ).toMatchObject({ agentContext: 12400, sessionTotal: 24800, sessionTotalStatus: 'observed' });
    expect(store.getSession(sessionId)).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      numTurns: 1,
    });
    store.close();
  });

  it('separates completed account use from selected, synthetic and subagent models', async () => {
    const binding = {
      accountId: 'work',
      accountLabel: 'Work',
      provider: 'anthropic-vertex',
      profileRevision: 'route-1',
      model: 'selected-but-unused',
    };
    registry.get(clientId)!.accountBinding = binding;
    const onSuccessfulAccountUse = vi.fn();
    await runQueryLoop(
      eventStream([
        {
          type: 'stream_event',
          renderer_only: true,
          event: { type: 'message_start', message: { model: 'selected-but-unused', usage: {} } },
        },
        { type: 'result', session_id: 'sess-use', is_error: false },
        {
          type: 'stream_event',
          event: { type: 'message_start', message: { model: 'luna', usage: {} } },
        },
        {
          type: 'stream_event',
          parent_tool_use_id: 'subagent',
          event: { type: 'message_start', message: { model: 'other-model', usage: {} } },
        },
        { type: 'result', session_id: 'sess-use', is_error: false },
        {
          type: 'stream_event',
          event: { type: 'message_start', message: { model: 'failed-model', usage: {} } },
        },
        { type: 'result', session_id: 'sess-use', is_error: true },
        { type: 'result', session_id: 'sess-use', is_error: false },
      ]),
      clientId,
      registry,
      abortController,
      undefined,
      undefined,
      { onSuccessfulAccountUse },
    );
    expect(onSuccessfulAccountUse.mock.calls.map(([use]) => use)).toEqual([
      { ...binding, model: null },
      { ...binding, model: 'luna' },
    ]);
  });

  it.each(['openai', 'openai-codex', 'google-vertex'])(
    'keeps %s adapter model selections separate from provider model observations',
    async (provider) => {
      const binding = {
        accountId: 'work',
        accountLabel: 'Work',
        provider,
        profileRevision: 'route-1',
        model: 'configured-model',
      };
      registry.get(clientId)!.accountBinding = binding;
      const onSuccessfulAccountUse = vi.fn();
      await runQueryLoop(
        eventStream([
          {
            type: 'stream_event',
            event: { type: 'message_start', message: { model: 'configured-model', usage: {} } },
          },
          { type: 'result', session_id: 'sess-use', is_error: false },
          {
            type: 'stream_event',
            event: { type: 'message_start', message: { model: 'configured-model', usage: {} } },
          },
          { type: 'result', session_id: 'sess-use', is_error: false, account_use_cancelled: true },
        ]),
        clientId,
        registry,
        abortController,
        undefined,
        undefined,
        { onSuccessfulAccountUse },
      );
      expect(onSuccessfulAccountUse).toHaveBeenCalledExactlyOnceWith({ ...binding, model: null });
    },
  );

  beforeEach(() => {
    transport = fakeTransport();
    registry = fakeRegistry(transport);
    abortController = new AbortController();
  });

  it.each([
    { attached: true, watching: false, open: true, unattended: false },
    { attached: false, watching: false, open: true, unattended: true },
    { attached: false, watching: true, open: true, unattended: false },
    { attached: false, watching: true, open: false, unattended: true },
  ])(
    'records completion attention state for $attached driver / $watching watcher / $open connection',
    async ({ attached, watching, open, unattended }) => {
      const record = vi
        .spyOn(notificationCenter, 'recordTurnNotification')
        .mockImplementation(() => {});
      try {
        registry = fakeRegistry(transport, { attached });
        const connRegistry = new ConnectionRegistry();
        const observer = fakeTransport();
        observer.isOpen = () => open;
        connRegistry.register('observer', observer);
        if (watching) connRegistry.watch('observer', 'sess-notification');
        await runQueryLoop(
          eventStream([{ type: 'result', session_id: 'sess-notification' }]),
          clientId,
          registry,
          abortController,
          undefined,
          undefined,
          { connRegistry },
        );
        expect(record).toHaveBeenCalledWith(
          'sess-notification',
          expect.any(Number),
          expect.any(String),
          undefined,
          unattended,
        );
      } finally {
        record.mockRestore();
      }
    },
  );

  it.each([true, false])(
    'uses one completion delivery owner for detached SDK turns (central: %s)',
    async (central) => {
      const record = vi
        .spyOn(notificationCenter, 'recordTurnNotification')
        .mockImplementation(() => {});
      const ntfy = vi.spyOn(ntfyTransport, 'sendTurnCompleteNotification').mockResolvedValue();
      const pushover = vi
        .spyOn(pushoverTransport, 'sendTurnCompleteNotification')
        .mockResolvedValue();
      const release = central ? registerPermissionNotificationOwner() : () => {};
      try {
        registry = fakeRegistry(transport, { attached: false });
        await runQueryLoop(
          eventStream([
            {
              type: 'stream_event',
              event: { type: 'message_start', message: { id: 'completion-text' } },
            },
            {
              type: 'stream_event',
              event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
            },
            {
              type: 'stream_event',
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: 'Private completion text' },
              },
            },
            { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
            {
              type: 'assistant',
              message: { content: [{ type: 'text', text: 'Private completion text' }] },
              session_id: 'completion-owner',
            },
            { type: 'result', session_id: 'completion-owner' },
          ]),
          clientId,
          registry,
          abortController,
        );
        expect(record).toHaveBeenCalledExactlyOnceWith(
          'completion-owner',
          expect.any(Number),
          'Private completion text',
          undefined,
          true,
        );
        expect(ntfy).toHaveBeenCalledTimes(central ? 0 : 1);
        expect(pushover).toHaveBeenCalledTimes(central ? 0 : 1);
      } finally {
        release();
        record.mockRestore();
        ntfy.mockRestore();
        pushover.mockRestore();
      }
    },
  );

  it('notifies the final written outcome after message flush and never reuses it for another turn', async () => {
    const record = vi
      .spyOn(notificationCenter, 'recordTurnNotification')
      .mockImplementation(() => {});
    const reply = 'Fixed Watch approvals. 18 tests passed. PR #1207 awaits review.';
    try {
      await runQueryLoop(
        eventStream([
          { type: 'stream_event', event: { type: 'message_start', message: { id: 'final' } } },
          {
            type: 'stream_event',
            event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
          },
          {
            type: 'stream_event',
            event: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: reply },
            },
          },
          { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
          { type: 'assistant', message: { content: [] }, session_id: 'notification-chat' },
          { type: 'result', session_id: 'notification-chat' },
          { type: 'result', session_id: 'notification-chat' },
        ]),
        clientId,
        registry,
        abortController,
      );
      expect(record.mock.calls.map((call) => call[2])).toEqual([reply, '']);
    } finally {
      record.mockRestore();
    }
  });

  it('notifies failure instead of completion when the provider rejects a request without a reply', async () => {
    const completed = vi
      .spyOn(notificationCenter, 'recordTurnNotification')
      .mockImplementation(() => {});
    const failed = vi
      .spyOn(notificationCenter, 'recordTurnFailureNotification')
      .mockImplementation(() => {});
    const failure = classifyProviderFailure(
      { code: 'not_authorized_invalid_project' },
      { correlationId: 'test-failure' },
    );
    try {
      await runQueryLoop(
        eventStream([
          { type: 'result', session_id: 'failed-chat', is_error: true, provider_failure: failure },
        ]),
        clientId,
        registry,
        abortController,
      );
      expect(completed).not.toHaveBeenCalled();
      expect(failed).toHaveBeenCalledWith(
        'failed-chat',
        expect.any(Number),
        failure.message,
        undefined,
        false,
      );
      expect(transport.sent).toContainEqual(
        expect.objectContaining({ type: 'error', error: failure.message }),
      );
      expect(transport.sent).toContainEqual(
        expect.objectContaining({ type: 'session_end', terminalReason: 'failed' }),
      );
    } finally {
      completed.mockRestore();
      failed.mockRestore();
    }
  });

  it('reports a provider failure before its first event exactly once', async () => {
    const failingStream: AsyncIterable<Record<string, unknown>> = {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          throw new Error('provider startup failed');
        },
      }),
    };
    const onFirstEventOutcome = vi.fn();

    await runQueryLoop(failingStream, clientId, registry, abortController, undefined, undefined, {
      onFirstEventOutcome,
    });

    expect(onFirstEventOutcome).toHaveBeenCalledTimes(1);
    expect(onFirstEventOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'provider startup failed' }),
    );
  });

  it('reports an empty provider stream as failed startup', async () => {
    const onFirstEventOutcome = vi.fn();

    await runQueryLoop(eventStream([]), clientId, registry, abortController, undefined, undefined, {
      onFirstEventOutcome,
    });

    expect(onFirstEventOutcome).toHaveBeenCalledTimes(1);
    expect(onFirstEventOutcome.mock.calls[0][0]).toBeInstanceOf(Error);
  });
  it.each([true, false])(
    'classifies a normally closed stream with runtime refusal=%s without misclassifying Stop',
    async (refused) => {
      const failure = new SessionRuntimeError('input_not_dispatched');
      const onTerminalOutcome = vi.fn();
      abortController.abort(refused ? failure : undefined);
      await runQueryLoop(
        eventStream([]),
        clientId,
        registry,
        abortController,
        undefined,
        undefined,
        { onTerminalOutcome },
      );
      const span = recordedSpans.filter((span) => span.name === 'session').at(-1)!;
      expect(span.status.code).toBe(refused ? 2 : 1);
      expect(span.endCount).toBe(1);
      expect(onTerminalOutcome).toHaveBeenCalledWith(refused ? failure : undefined);
      expect(span.attributes['runtime.diagnostic_id']).toBe(
        refused ? failure.diagnosticId : undefined,
      );
    },
  );

  it('retains the refusal outcome when the SDK throws a generic AbortError', async () => {
    const failure = new SessionRuntimeError('input_not_dispatched');
    const onTerminalOutcome = vi.fn();
    const stream: AsyncIterable<Record<string, unknown>> = {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          abortController.abort(failure);
          throw Object.assign(new Error('SDK query aborted'), { name: 'AbortError' });
        },
      }),
    };
    await runQueryLoop(stream, clientId, registry, abortController, undefined, undefined, {
      onTerminalOutcome,
    });
    expect(onTerminalOutcome).toHaveBeenCalledExactlyOnceWith(failure);
    const span = recordedSpans.filter((span) => span.name === 'session').at(-1)!;
    expect(span.status.code).toBe(2);
    expect(span.attributes['runtime.diagnostic_id']).toBe(failure.diagnosticId);
    expect(span.endCount).toBe(1);
  });

  it('admits the first provider event exactly once', async () => {
    const onFirstEventOutcome = vi.fn();

    await runQueryLoop(
      eventStream([{ type: 'result', session_id: 'sess-1' }]),
      clientId,
      registry,
      abortController,
      undefined,
      undefined,
      { onFirstEventOutcome },
    );

    expect(onFirstEventOutcome).toHaveBeenCalledOnce();
    expect(onFirstEventOutcome).toHaveBeenCalledWith(undefined);
  });

  it('rejects an error result as the first event and reports terminal failure', async () => {
    const onFirstEventOutcome = vi.fn();
    const onTerminalOutcome = vi.fn();
    await runQueryLoop(
      eventStream([{ type: 'result', session_id: 'sess-1', is_error: true }]),
      clientId,
      registry,
      abortController,
      undefined,
      undefined,
      { onFirstEventOutcome, onTerminalOutcome },
    );
    expect(onFirstEventOutcome.mock.calls[0][0]).toBeInstanceOf(Error);
    expect(onTerminalOutcome.mock.calls[0][0]).toBeInstanceOf(Error);
  });

  it('reports failure after an initialization event', async () => {
    const failingStream: AsyncIterable<Record<string, unknown>> = {
      [Symbol.asyncIterator]: () => {
        let first = true;
        return {
          next: async () => {
            if (first) {
              first = false;
              return { value: { type: 'system', session_id: 'sess-1' }, done: false };
            }
            throw new Error('provider failed after initialization');
          },
        };
      },
    };
    const onFirstEventOutcome = vi.fn();
    const onTerminalOutcome = vi.fn();
    await runQueryLoop(failingStream, clientId, registry, abortController, undefined, undefined, {
      onFirstEventOutcome,
      onTerminalOutcome,
    });
    expect(onFirstEventOutcome).toHaveBeenCalledWith(undefined);
    expect(onTerminalOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'provider failed after initialization' }),
    );
  });

  it('names an uncertain operation and its original request ID, and the next safe step, on the phone', async () => {
    await runQueryLoop(
      eventStream([
        {
          type: 'result',
          session_id: 'uncertain-chat',
          tool_failure_notice: true,
          tool_failure: {
            code: 'internal_failure',
            phase: 'execution',
            effectStatus: 'unknown',
            recovery: 'inspect_operation',
          },
          uncertain_operations: [
            { tool: 'TelosCreateChild', toolUseId: 'use-1', requestId: 'req-9' },
            { tool: 'Bash', toolUseId: 'use-2' },
          ],
          uncertain_operation_count: 2,
        },
      ]),
      clientId,
      registry,
      abortController,
    );
    const notice = transport.sent.find(
      (event) =>
        event.type === 'error' &&
        typeof event.error === 'string' &&
        event.error.includes('TelosCreateChild'),
    );
    expect(notice).toBeDefined();
    const text = String(notice!.error);
    expect(text).toContain('req-9');
    expect(text).toContain('same request ID');
    expect(text).toContain('Bash');
    expect(text).toMatch(/not replayed|nothing was replayed/i);
    // Never presented as success.
    expect(text).not.toMatch(/succeeded|completed successfully/i);
  });

  it('counts unidentified uncertain operations beside the named ones on the phone', async () => {
    await runQueryLoop(
      eventStream([
        {
          type: 'result',
          session_id: 'mixed-uncertain-chat',
          tool_failure_notice: true,
          tool_failure: {
            code: 'internal_failure',
            phase: 'execution',
            effectStatus: 'unknown',
            recovery: 'inspect_operation',
          },
          uncertain_operations: [{ tool: 'TelosCreateChild', requestId: 'req-9' }],
          uncertain_operation_count: 2,
        },
      ]),
      clientId,
      registry,
      abortController,
    );
    const text = String(
      transport.sent.find(
        (event) => event.type === 'error' && String(event.error).includes('TelosCreateChild'),
      )?.error,
    );
    expect(text).toContain('and 1 other unidentified operation');
  });

  it('keeps the generic notice when a named list arrives without its total', async () => {
    await runQueryLoop(
      eventStream([
        {
          type: 'result',
          session_id: 'uncounted-uncertain-chat',
          tool_failure_notice: true,
          tool_failure: {
            code: 'internal_failure',
            phase: 'execution',
            effectStatus: 'unknown',
            recovery: 'inspect_operation',
          },
          uncertain_operations: [{ tool: 'TelosCreateChild', requestId: 'req-9' }],
        },
      ]),
      clientId,
      registry,
      abortController,
    );
    const errors = transport.sent.filter((event) => event.type === 'error');
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((event) => String(event.error).includes('Outcome unknown for'))).toBe(false);
  });

  it('logs a named diagnostic when the provider stream ends in an abort, instead of ending silently', async () => {
    queryLoopLogs.length = 0;
    const stream: AsyncIterable<Record<string, unknown>> = {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          abortController.abort(new Error('owner closed the chat'));
          throw Object.assign(new Error('SDK query aborted'), { name: 'AbortError' });
        },
      }),
    };
    await runQueryLoop(stream, clientId, registry, abortController);
    const entry = queryLoopLogs.find((log) => log.context?.code === 'query_loop_aborted');
    expect(entry).toBeDefined();
    expect(entry!.level).toBe('info');
    expect(entry!.context).toMatchObject({
      stage: 'provider_stream',
      clientId,
      reason: 'Error',
      correlationId: expect.any(String),
    });
    // The sanitized cause class is named; no message text is copied into the log.
    expect(JSON.stringify(entry!.context)).not.toContain('owner closed the chat');
  });

  it('logs a structured diagnostic for an unexpected provider stream error', async () => {
    queryLoopLogs.length = 0;
    const stream: AsyncIterable<Record<string, unknown>> = {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          throw new TypeError('provider stream broke');
        },
      }),
    };
    await runQueryLoop(stream, clientId, registry, abortController);
    const entry = queryLoopLogs.find((log) => log.context?.code === 'query_loop_stream_failed');
    expect(entry).toBeDefined();
    expect(entry!.level).toBe('warn');
    expect(entry!.context).toMatchObject({
      stage: 'provider_stream',
      clientId,
      errorName: 'TypeError',
      correlationId: expect.any(String),
    });
  });

  it('logs the diagnostic for a runtime failure thrown after an abort removed session ownership', async () => {
    queryLoopLogs.length = 0;
    const stream: AsyncIterable<Record<string, unknown>> = {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          // registry.abort() drops ownership before the SDK rethrows the refusal.
          (registry as unknown as { _drop(): void })._drop();
          abortController.abort(new SessionRuntimeError('input_not_dispatched'));
          throw new SessionRuntimeError('input_not_dispatched');
        },
      }),
    };
    await runQueryLoop(stream, clientId, registry, abortController);
    const entry = queryLoopLogs.find((log) => log.context?.code === 'query_loop_stream_failed');
    expect(entry).toBeDefined();
    expect(entry!.level).toBe('warn');
    expect(entry!.context).toMatchObject({
      stage: 'provider_stream',
      clientId,
      runtimeCode: 'input_not_dispatched',
      correlationId: expect.any(String),
    });
  });

  it('logs a coded first-event timeout diagnostic', async () => {
    queryLoopLogs.length = 0;
    vi.useFakeTimers();
    try {
      const signal = abortController.signal;
      const stalled: AsyncIterable<Record<string, unknown>> = {
        [Symbol.asyncIterator]: () => ({
          next: () =>
            new Promise((_, reject) =>
              signal.addEventListener('abort', () => reject(new Error('aborted'))),
            ),
        }),
      };
      const run = runQueryLoop(stalled, clientId, registry, abortController);
      await vi.advanceTimersByTimeAsync(90_001);
      await run;
    } finally {
      vi.useRealTimers();
    }
    const entry = queryLoopLogs.find(
      (log) => log.context?.code === 'query_loop_first_event_timeout',
    );
    expect(entry).toBeDefined();
    expect(entry!.level).toBe('warn');
    expect(entry!.context).toMatchObject({
      stage: 'provider_first_event',
      clientId,
      seconds: expect.any(Number),
      correlationId: expect.any(String),
    });
    expect(queryLoopLogs.some((log) => log.context?.code === 'query_loop_aborted')).toBe(false);
  });

  it('reports an error result before the provider stream closes', async () => {
    let releaseStream!: () => void;
    const hangingStream = async function* () {
      yield { type: 'system', session_id: 'sess-1' };
      yield { type: 'result', session_id: 'sess-1', is_error: true };
      await new Promise<void>((resolve) => {
        releaseStream = resolve;
      });
    };
    const onFirstEventOutcome = vi.fn();
    const onTerminalOutcome = vi.fn();
    const loop = runQueryLoop(
      hangingStream(),
      clientId,
      registry,
      abortController,
      undefined,
      undefined,
      { onFirstEventOutcome, onTerminalOutcome },
    );

    await vi.waitFor(() => expect(onTerminalOutcome).toHaveBeenCalledOnce());
    expect(onFirstEventOutcome).toHaveBeenCalledWith(undefined);
    expect(onTerminalOutcome.mock.calls[0][0]).toBeInstanceOf(Error);
    releaseStream();
    await loop;
    expect(onTerminalOutcome).toHaveBeenCalledOnce();
  });

  it('observes live normalized text once while pre-session buffering is backfilled for viewers', async () => {
    const store = new EventStore(':memory:');
    const observed: Readonly<Record<string, unknown>>[] = [];
    const events = [
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'reply' } } },
      {
        type: 'stream_event',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Once only.' },
        },
      },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      { type: 'assistant', message: { content: [] }, session_id: 'resolved-child' },
      { type: 'result', session_id: 'resolved-child' },
    ];
    try {
      await runQueryLoop(
        eventStream(events),
        clientId,
        registry,
        abortController,
        store,
        undefined,
        { onEvent: (event) => observed.push(event) },
      );
      expect(observed.filter((event) => event.type === 'block_delta')).toHaveLength(1);
      expect(
        store.getSessionEvents('resolved-child').filter((event) => event.type === 'block_delta'),
      ).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it('emits message_start, block_start, block_delta, block_end, message_end, session_end for a text turn', async () => {
    const events: Record<string, unknown>[] = [
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-abc' } } },
      {
        type: 'stream_event',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Hello' },
        },
      },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      { type: 'assistant', message: { content: [] }, session_id: 'sess-1' },
      { type: 'result', session_id: 'sess-1' },
    ];

    await runQueryLoop(eventStream(events), clientId, registry, abortController);

    const sent = transport.sent;
    expect(sent).toEqual(
      expect.arrayContaining([
        v2msg('message_start', { messageId: 'msg-abc' }),
        v2msg('block_start', { messageId: 'msg-abc', blockType: 'text' }),
        v2msg('block_delta', { blockType: 'text', delta: 'Hello' }),
        v2msg('block_end', { blockType: 'text' }),
        v2msg('message_end', { messageId: 'msg-abc' }),
        v2msg('session_end', { sessionId: 'sess-1' }),
      ]),
    );
  });

  it.each([
    'finish closeout',
    [
      { type: 'text', text: 'finish closeout' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } },
    ],
  ])('correlates a parent text/image input UUID with its final result: %j', async (content) => {
    const received: string[] = [];
    await runQueryLoop(
      eventStream([
        {
          type: 'user',
          uuid: 'closeout-input-uuid',
          parent_tool_use_id: null,
          message: { role: 'user', content },
        },
        {
          type: 'stream_event',
          event: { type: 'message_start', message: { id: 'closeout-turn' } },
        },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-closeout' },
        { type: 'result', session_id: 'sess-closeout', is_error: false },
      ]),
      clientId,
      registry,
      abortController,
      undefined,
      undefined,
      {
        onUserInput: (_clientId, uuid) => received.push(`input:${uuid}`),
        onResult: (_clientId, result, inputUuid) => {
          received.push(
            `result:${result.is_error === true ? 'failed' : 'completed'}:${inputUuid ?? 'none'}`,
          );
        },
      },
    );

    expect(received).toEqual(['input:closeout-input-uuid', 'result:completed:closeout-input-uuid']);
  });

  it('leaves a queued input uncorrelated when it echoes during an earlier active turn', async () => {
    const resultInputs: Array<string | undefined> = [];
    await runQueryLoop(
      eventStream([
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'earlier-turn' } } },
        {
          type: 'user',
          uuid: 'closeout-input-uuid',
          parent_tool_use_id: null,
          message: { role: 'user', content: 'finish closeout' },
        },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-closeout' },
        { type: 'result', session_id: 'sess-closeout', is_error: false },
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'later-turn' } } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-closeout' },
        { type: 'result', session_id: 'sess-closeout', is_error: false },
      ]),
      clientId,
      registry,
      abortController,
      undefined,
      undefined,
      {
        onResult: (_clientId, _result, inputUuid) => {
          resultInputs.push(inputUuid);
        },
      },
    );

    expect(resultInputs).toEqual([undefined, undefined]);
  });

  it.each([
    { uuid: 'background-notification', isSynthetic: true },
    { uuid: 'original-input', isReplay: true },
  ])('keeps the original result correlation after SDK input $uuid', async (extra) => {
    const onUserInput = vi.fn();
    const onResult = vi.fn();
    await runQueryLoop(
      eventStream([
        {
          type: 'user',
          uuid: 'original-input',
          parent_tool_use_id: null,
          message: { role: 'user', content: 'do the work' },
        },
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'reply' } } },
        {
          type: 'user',
          ...extra,
          parent_tool_use_id: null,
          message: { role: 'user', content: 'background task finished' },
        },
        { type: 'result', session_id: 'sess-1', is_error: false },
      ]),
      clientId,
      registry,
      abortController,
      undefined,
      undefined,
      { onUserInput, onResult },
    );
    expect(onUserInput).toHaveBeenCalledExactlyOnceWith(clientId, 'original-input');
    expect(onResult).toHaveBeenCalledWith(
      clientId,
      expect.objectContaining({ is_error: false }),
      'original-input',
      { toolsStarted: false },
    );
  });

  it.each([false, true])(
    'preserves confirmed completion when successor preparation fails: %s',
    async (successorFails) => {
      const store = new EventStore(':memory:');
      const sessionId = 'personal-claude';
      const binding = {
        version: 2 as const,
        account: {
          accountId: 'personal',
          provider: 'anthropic-claude' as const,
          profileRevision: 'profile',
        },
        harness: { implementation: 'claude-sdk' as const },
        execution: { location: 'local' as const, targetId: 'mac', targetRevision: 'target' },
      };
      const meta = {
        sessionId,
        repositoryWorkspaceId: 'workspace',
        cwd: '/fixture',
        accountBinding: { ...binding.account, accountLabel: 'Personal Claude', model: 'offline' },
      };
      const command = (id: string) => ({
        clientMsgId: id,
        requestFingerprint: `fingerprint-${id}`,
        payload: { text: id },
        selection: {
          version: 1 as const,
          agent: { profileId: 'published', revision: 1 },
          context: { source: 'none' as const, revision: null },
          permission: { mode: 'ask' as const, revision: 0 },
          model: 'offline',
          thinking: null,
        },
      });
      const query = {
        setModel: vi.fn(async () => {}),
        setMaxThinkingTokens: vi.fn(async () => {}),
        push: vi.fn(async (_id: string) => {}),
        abort: vi.fn(),
      };
      const owner = new OrdinaryLocalVertexCommandOwner({
        store,
        sessionId,
        assertCurrent: async () => {},
        query,
        settings: () => ({ model: 'offline', thinkingTokens: null }),
        turnEvidence: new OrdinarySdkTurnEvidence(store, sessionId, sessionId),
      });
      try {
        store.admitOrdinaryLocalVertexCommand(meta, binding, command('first'));
        store.append(sessionId, 'user_message', { messageId: 'first', text: 'first' });
        await owner.enqueue('first');
        store.admitOrdinaryLocalVertexContinuation(meta, binding, command('second'));
        await owner.enqueue('second');
        if (successorFails)
          query.setModel.mockRejectedValueOnce(Error('private successor preparation detail'));
        registry.setSessionId(clientId, sessionId);
        await runQueryLoop(
          eventStream([
            {
              type: 'user',
              uuid: 'first-input',
              parent_tool_use_id: null,
              message: { role: 'user', content: 'first' },
            },
            { type: 'stream_event', event: { type: 'message_start', message: { id: 'reply' } } },
            {
              type: 'user',
              uuid: 'notification',
              isSynthetic: true,
              parent_tool_use_id: null,
              message: { role: 'user', content: 'background task finished' },
            },
            {
              type: 'result',
              session_id: sessionId,
              is_error: false,
              usage: { input_tokens: 7, output_tokens: 3 },
              total_cost_usd: 0.01,
            },
          ]),
          clientId,
          registry,
          abortController,
          store,
          undefined,
          {
            initialClientMsgId: 'first',
            onUserInput: (_clientId, id) => owner.inputObserved(id),
            onResult: (_clientId, result, id) =>
              owner.resultObserved(id, result.is_error === true, { dispatchSuccessor: false }),
            onResultDelivered: async () => {
              try {
                await owner.dispatchQueued();
              } catch (cause) {
                const failure = new SessionRuntimeError('runtime_unavailable', { cause });
                abortController.abort(failure);
                throw failure;
              }
            },
          },
        );
        expect(query.abort).toHaveBeenCalledTimes(successorFails ? 1 : 0);
        expect(store.getOrdinaryProviderTurnTerminal(sessionId, 'first')).toBe('completed');
        expect(store.getOrdinaryProviderTurnTerminal(sessionId, 'second')).toBeUndefined();
        expect(query.push.mock.calls.map((args) => args[0])).toEqual(
          successorFails ? ['first'] : ['first', 'second'],
        );
        expect(store.getSession(sessionId)).toMatchObject({
          inputTokens: 7,
          outputTokens: 3,
          totalCostUsd: 0.01,
        });
        const ends = transport.sent.filter((msg) => msg.type === 'session_end');
        expect(ends).toHaveLength(1);
        expect(ends[0]).not.toHaveProperty('terminalReason');
        expect(ends[0]).toMatchObject({ usage: { inputTokens: 7, outputTokens: 3 } });
        expect(transport.sent.filter((msg) => msg.type === 'error')).toHaveLength(
          successorFails ? 1 : 0,
        );
        if (successorFails) {
          expect(store.getLatestEvent(sessionId, 'error')?.payload).toHaveProperty(
            'runtimeFailure',
          );
          expect(JSON.stringify(transport.sent)).not.toContain(
            'private successor preparation detail',
          );
        }
      } finally {
        store.close();
      }
    },
  );

  it('awaits result settlement before publishing completion', async () => {
    let release!: () => void;
    const settled = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = vi.fn();
    const running = runQueryLoop(
      eventStream([{ type: 'result', session_id: 'sess-1' }]),
      clientId,
      registry,
      abortController,
      undefined,
      undefined,
      {
        onResult: async () => {
          started();
          await settled;
        },
      },
    );
    try {
      await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
      expect(transport.sent.filter((msg) => msg.type === 'session_end')).toEqual([]);
    } finally {
      release();
      await running;
    }
    expect(transport.sent.filter((msg) => msg.type === 'session_end')).toHaveLength(1);
  });

  it('reports result settlement failure even when its owner aborts the query', async () => {
    const store = new EventStore(':memory:');
    registry.setSessionId(clientId, 'sess-1');
    store.upsertSession({ sessionId: 'sess-1', cwd: '/fixture' });
    store.append('sess-1', 'user_message', { messageId: 'original-command', text: 'do the work' });
    const failure = new SessionRuntimeError('runtime_unavailable', {
      cause: new Error('private result identity detail'),
    });
    try {
      await runQueryLoop(
        eventStream([{ type: 'result', session_id: 'sess-1' }]),
        clientId,
        registry,
        abortController,
        store,
        undefined,
        {
          initialClientMsgId: 'original-command',
          onResult: () => {
            abortController.abort(failure);
            throw failure;
          },
        },
      );
      expect(transport.sent).toContainEqual(
        expect.objectContaining({
          type: 'error',
          error: failure.publicMessage(),
        }),
      );
      expect(transport.sent).toContainEqual(
        expect.objectContaining({
          type: 'session_end',
          terminalReason: 'failed',
        }),
      );
      expect(JSON.stringify(transport.sent)).not.toContain('private result identity detail');
      expect(store.getLatestEvent('sess-1', 'error')?.payload).toMatchObject({
        error: failure.publicMessage(),
        runtimeFailure: failure.telemetry(),
      });
      expect(store.getLatestEvent('sess-1', 'session_end')?.payload).toMatchObject({
        terminalReason: 'failed',
      });
    } finally {
      store.close();
    }
  });

  it('emits block_start+block_delta+block_end for thinking blocks', async () => {
    const events: Record<string, unknown>[] = [
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-th' } } },
      {
        type: 'stream_event',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'Let me think...' },
        },
      },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      {
        type: 'stream_event',
        event: { type: 'content_block_start', index: 1, content_block: { type: 'text' } },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'text_delta', text: 'The answer is 42' },
        },
      },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 1 } },
      { type: 'assistant', message: { content: [] }, session_id: 'sess-th' },
      { type: 'result', session_id: 'sess-th' },
    ];

    await runQueryLoop(eventStream(events), clientId, registry, abortController);

    const sent = transport.sent;
    expect(sent).toEqual(
      expect.arrayContaining([
        v2msg('block_start', { blockType: 'thinking' }),
        v2msg('block_delta', { blockType: 'thinking', delta: 'Let me think...' }),
        v2msg('block_end', { blockType: 'thinking' }),
        v2msg('block_start', { blockType: 'text' }),
        v2msg('block_delta', { blockType: 'text', delta: 'The answer is 42' }),
        v2msg('block_end', { blockType: 'text' }),
      ]),
    );

    // No old-style events
    expect(sent.some((m: Record<string, unknown>) => m.type === 'thinking_start')).toBe(false);
    expect(sent.some((m: Record<string, unknown>) => m.type === 'thinking_delta')).toBe(false);
    expect(sent.some((m: Record<string, unknown>) => m.type === 'text_delta')).toBe(false);
  });

  it('updates the token-bar compaction count from an explicit provider lifecycle event', async () => {
    await runQueryLoop(
      eventStream([
        {
          type: 'system',
          subtype: 'status',
          session_id: 'sess-compact',
          status: 'Context compacted',
          compact_result: 'success',
        },
        { type: 'result', session_id: 'sess-compact' },
      ]),
      clientId,
      registry,
      abortController,
    );

    expect(transport.sent).toContainEqual(
      expect.objectContaining({ type: 'token_update', numCompactions: 1 }),
    );
  });

  it('emits block_end with toolName/toolId/input for tool_use blocks', async () => {
    const events: Record<string, unknown>[] = [
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-tool' } } },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', name: 'Bash', id: 'tool-1' },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"command":"echo hi"}' },
        },
      },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      { type: 'assistant', message: { content: [] }, session_id: 'sess-tool' },
      {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'hi\n' }] },
      },
      { type: 'result', session_id: 'sess-tool' },
    ];

    await runQueryLoop(eventStream(events), clientId, registry, abortController);

    const sent = transport.sent;

    const blockStart = sent.find(
      (m: Record<string, unknown>) => m.type === 'block_start' && m.blockType === 'tool_use',
    );
    expect(blockStart).toBeDefined();
    expect(blockStart).toMatchObject({ toolName: 'Bash' });

    const blockEnd = sent.find(
      (m: Record<string, unknown>) => m.type === 'block_end' && m.blockType === 'tool_use',
    );
    expect(blockEnd).toBeDefined();
    expect(blockEnd).toMatchObject({ toolName: 'Bash', toolId: 'tool-1' });

    const toolResult = sent.find((m: Record<string, unknown>) => m.type === 'tool_result');
    expect(toolResult).toBeDefined();
    expect(toolResult).toMatchObject({ toolId: 'tool-1', result: 'hi\n', isError: false });

    // No old-style tool_call event
    expect(sent.some((m: Record<string, unknown>) => m.type === 'tool_call')).toBe(false);
  });

  it('records a reply delivered only through the CLI non-streaming fallback', async () => {
    await runQueryLoop(
      eventStream([
        // A stalled streamed message, then the CLI's non-streamed retry.
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'stalled' } } },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '' },
          },
        },
        {
          type: 'assistant',
          parent_tool_use_id: null,
          session_id: 'sess-tool',
          message: {
            id: 'fallback',
            content: [
              { type: 'text', text: 'Checking the log.' },
              { type: 'tool_use', id: 'toolu_fallback', name: 'Bash', input: { command: 'ls' } },
            ],
          },
        },
        {
          type: 'user',
          message: {
            content: [{ type: 'tool_result', tool_use_id: 'toolu_fallback', content: 'out' }],
          },
        },
        { type: 'result', session_id: 'sess-tool' },
      ]),
      clientId,
      registry,
      abortController,
    );
    const sent = transport.sent;
    expect(sent).toContainEqual(
      expect.objectContaining({ type: 'message_start', messageId: 'fallback' }),
    );
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: 'block_delta',
        messageId: 'fallback',
        delta: 'Checking the log.',
      }),
    );
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: 'block_end',
        messageId: 'fallback',
        blockType: 'tool_use',
        toolName: 'Bash',
        toolId: 'toolu_fallback',
      }),
    );
    // The result now has a recorded call in the message it is attributed to.
    expect(sent).toContainEqual(
      v2msg('tool_result', { messageId: 'fallback', toolId: 'toolu_fallback', result: 'out' }),
    );
  });

  it('attributes a delayed tool result to its call after a newer thinking message starts', async () => {
    await runQueryLoop(
      eventStream([
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'call' } } },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', name: 'ConnectionRequest', id: 'request' },
          },
        },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-tool' },
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'thinking' } } },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'thinking', thinking: '' },
          },
        },
        {
          type: 'user',
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 'request', content: 'response' },
              { type: 'tool_result', tool_use_id: 'unobserved', content: 'legacy result' },
            ],
          },
        },
        { type: 'result', session_id: 'sess-tool' },
      ]),
      clientId,
      registry,
      abortController,
    );
    expect(transport.sent).toContainEqual(
      v2msg('tool_result', { messageId: 'call', toolId: 'request', result: 'response' }),
    );
    // Preserve the existing attribution contract for calls absent from this loop.
    expect(transport.sent).toContainEqual(
      v2msg('tool_result', { messageId: 'thinking', toolId: 'unobserved' }),
    );
  });

  it('emits tool_result with isError=true when is_error flag set', async () => {
    const events: Record<string, unknown>[] = [
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-err' } } },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', name: 'Bash', id: 'tool-err' },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{}' },
        },
      },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      { type: 'assistant', message: { content: [] }, session_id: 'sess-err' },
      {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tool-err',
              content: 'Error: not found',
              is_error: true,
            },
          ],
        },
      },
      { type: 'result', session_id: 'sess-err' },
    ];

    await runQueryLoop(eventStream(events), clientId, registry, abortController);

    const toolResult = transport.sent.find(
      (m: Record<string, unknown>) => m.type === 'tool_result',
    );
    expect(toolResult).toMatchObject({ toolId: 'tool-err', isError: true });
  });

  it.each([true, false])(
    'preserves initial command correlation through actual auto-watch startup fanout (%s)',
    async (correlated) => {
      const store = new EventStore(':memory:');
      const connections = new ConnectionRegistry();
      const phone = fakeTransport();
      const sendToPhone = phone.send;
      phone.send = vi.fn((event) => {
        if (event.type === 'session_id' || event.type === 'user_message')
          expect(connections.get('watch-phone')?.activeSession).toBe('watch-child');
        sendToPhone(event);
      });
      connections.register('watch-phone', phone);
      const initialClientMsgId = correlated ? 'watch-initial-command' : undefined;
      // This wrapper represents handleSendV2's startupTransport. The real
      // auto-watch callback makes sendOrBuffer bypass it in favor of fanout.
      const wrappedDriver: SessionTransport = {
        isOpen: () => true,
        send: vi.fn((event) =>
          transport.send({
            ...event,
            ...(event.type === 'session_id' && initialClientMsgId
              ? { clientMsgId: initialClientMsgId }
              : {}),
          }),
        ),
      };
      registry = fakeRegistry(wrappedDriver);
      const onSessionResolved = vi.fn((sid: string) => {
        connections.watch('watch-phone', sid);
        connections.setActive('watch-phone', sid);
      });
      try {
        await runQueryLoop(
          eventStream([
            { type: 'assistant', message: { content: [] }, session_id: 'watch-child' },
            { type: 'stream_event', event: { type: 'message_start', message: { id: 'reply' } } },
            {
              type: 'stream_event',
              event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
            },
            {
              type: 'stream_event',
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: 'Reply' },
              },
            },
            { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
            { type: 'assistant', message: { content: [] }, session_id: 'watch-child' },
            { type: 'result', session_id: 'watch-child' },
          ]),
          clientId,
          registry,
          abortController,
          store,
          'Initial Watch input',
          {
            connRegistry: connections,
            onSessionResolved,
            initialClientMsgId,
            initialImages: ['retained-preview'],
            initialContextBlocks: ['retained-context'],
          },
        );
        expect(onSessionResolved).toHaveBeenCalledExactlyOnceWith('watch-child');
        expect(wrappedDriver.send).not.toHaveBeenCalled();
        const assignments = phone.sent.filter((event) => event.type === 'session_id');
        expect(assignments).toHaveLength(1);
        expect(assignments[0]).toMatchObject({ sessionId: 'watch-child' });
        if (correlated) expect(assignments[0].clientMsgId).toBe(initialClientMsgId);
        else expect(assignments[0]).not.toHaveProperty('clientMsgId');
        const echoes = phone.sent.filter((event) => event.type === 'user_message');
        expect(echoes).toHaveLength(1);
        expect(echoes[0]).toMatchObject({
          sessionId: 'watch-child',
          text: 'Initial Watch input',
          images: ['retained-preview'],
          contextBlocks: ['retained-context'],
        });
        if (correlated) expect(echoes[0].messageId).toBe(initialClientMsgId);
        expect(phone.sent.indexOf(assignments[0])).toBeLessThan(phone.sent.indexOf(echoes[0]));
        expect(
          store.getSessionEvents('watch-child').filter((event) => event.type === 'user_message'),
        ).toHaveLength(1);
        expect(
          phone.sent.some((event) => event.type === 'block_delta' && event.delta === 'Reply'),
        ).toBe(true);
        expect(connections.get('watch-phone')?.activeSession).toBeNull();
      } finally {
        store.close();
      }
    },
  );

  it('calls setSessionId and sends session_id on first assistant event', async () => {
    const events: Record<string, unknown>[] = [
      { type: 'assistant', message: { content: [] }, session_id: 'sess-new' },
      { type: 'result', session_id: 'sess-new' },
    ];

    await runQueryLoop(eventStream(events), clientId, registry, abortController);

    expect(registry.setSessionId).toHaveBeenCalledWith(clientId, 'sess-new');
    const sessionIdMsgs = transport.sent.filter(
      (m: Record<string, unknown>) => m.type === 'session_id',
    );
    expect(sessionIdMsgs.length).toBeGreaterThanOrEqual(1);
  });

  it('emits session_end exactly once on clean finish', async () => {
    const events: Record<string, unknown>[] = [
      { type: 'assistant', message: { content: [] }, session_id: 'sess-x' },
      { type: 'result', session_id: 'sess-x' },
    ];

    await runQueryLoop(eventStream(events), clientId, registry, abortController);

    const sessionEnds = transport.sent.filter(
      (m: Record<string, unknown>) => m.type === 'session_end',
    );
    expect(sessionEnds).toHaveLength(1);
  });

  it('emits session_end when a resumed turn ends before a result', async () => {
    const events: Record<string, unknown>[] = [
      { type: 'assistant', message: { content: [] }, session_id: 'sess-resumed-abort' },
      { type: 'result', session_id: 'sess-resumed-abort' },
      {
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'msg-resumed-abort' } },
      },
    ];

    await runQueryLoop(eventStream(events), clientId, registry, abortController);

    const sessionEnds = transport.sent.filter(
      (m: Record<string, unknown>) => m.type === 'session_end',
    );
    expect(sessionEnds).toHaveLength(2);
  });

  it('defers message_end until all blocks are closed', async () => {
    const events: Record<string, unknown>[] = [
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-defer' } } },
      {
        type: 'stream_event',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'hi' },
        },
      },
      // assistant fires BEFORE content_block_stop
      { type: 'assistant', message: { content: [] }, session_id: 'sess-defer' },
      // block_stop arrives after assistant
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      { type: 'result', session_id: 'sess-defer' },
    ];

    await runQueryLoop(eventStream(events), clientId, registry, abortController);

    const sent = transport.sent;
    const blockEndIdx = sent.findIndex(
      (m: Record<string, unknown>) => m.type === 'block_end' && m.blockType === 'text',
    );
    const messageEndIdx = sent.findIndex((m: Record<string, unknown>) => m.type === 'message_end');
    expect(blockEndIdx).toBeGreaterThan(-1);
    expect(messageEndIdx).toBeGreaterThan(-1);
    expect(blockEndIdx).toBeLessThan(messageEndIdx);
  });

  it('flushes pending message_end when new message_start arrives (multi-turn race)', async () => {
    const events: Record<string, unknown>[] = [
      // Turn 1: thinking block, assistant fires before block_stop
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-t1' } } },
      {
        type: 'stream_event',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'hmm' },
        },
      },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      {
        type: 'stream_event',
        event: { type: 'content_block_start', index: 1, content_block: { type: 'text' } },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'text_delta', text: 'Turn 1 response' },
        },
      },
      // assistant fires BEFORE content_block_stop for the text block
      { type: 'assistant', message: { content: [] }, session_id: 'sess-mt' },
      // Turn 2 starts before Turn 1's text block_stop arrives
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-t2' } } },
      // Turn 1's block_stop is now orphaned — server should have force-flushed
      {
        type: 'stream_event',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Turn 2 response' },
        },
      },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      { type: 'assistant', message: { content: [] }, session_id: 'sess-mt' },
      { type: 'result', session_id: 'sess-mt' },
    ];

    await runQueryLoop(eventStream(events), clientId, registry, abortController);

    const sent = transport.sent;

    // Turn 1 message_end must exist and come before Turn 2 message_start
    const t1MsgEnd = sent.findIndex(
      (m: Record<string, unknown>) => m.type === 'message_end' && m.messageId === 'msg-t1',
    );
    const t2MsgStart = sent.findIndex(
      (m: Record<string, unknown>) => m.type === 'message_start' && m.messageId === 'msg-t2',
    );
    expect(t1MsgEnd).toBeGreaterThan(-1);
    expect(t2MsgStart).toBeGreaterThan(-1);
    expect(t1MsgEnd).toBeLessThan(t2MsgStart);

    // Turn 2 message_end must also exist
    const t2MsgEnd = sent.findIndex(
      (m: Record<string, unknown>) => m.type === 'message_end' && m.messageId === 'msg-t2',
    );
    expect(t2MsgEnd).toBeGreaterThan(t2MsgStart);
  });

  it('drops messages when session is detached (recovery via event store)', async () => {
    // Start attached, then detach mid-stream
    registry = fakeRegistry(transport);
    const reg = registry as unknown as {
      _setAttached: (v: boolean) => void;
    };

    const events: Record<string, unknown>[] = [
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-detach' } } },
      {
        type: 'stream_event',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'before detach' },
        },
      },
    ];

    const detachedEvents: Record<string, unknown>[] = [
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: ' after detach' },
        },
      },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      { type: 'assistant', message: { content: [] }, session_id: 'sess-detach' },
      { type: 'result', session_id: 'sess-detach' },
    ];

    async function* detachingStream() {
      for (const e of events) yield e;
      reg._setAttached(false);
      for (const e of detachedEvents) yield e;
    }

    await runQueryLoop(detachingStream(), clientId, registry, abortController);

    // Messages sent while attached should be on the transport
    expect(transport.sent.some((m: Record<string, unknown>) => m.type === 'message_start')).toBe(
      true,
    );
    const attachedDeltas = transport.sent.filter(
      (m: Record<string, unknown>) => m.type === 'block_delta' && m.delta === 'before detach',
    );
    expect(attachedDeltas).toHaveLength(1);

    // Messages sent while detached should NOT be on the transport
    const detachedDeltas = transport.sent.filter(
      (m: Record<string, unknown>) => m.type === 'block_delta' && m.delta === ' after detach',
    );
    expect(detachedDeltas).toHaveLength(0);
  });

  it('buffers events to registry when session is suspended', async () => {
    let suspended = false;
    const buffered: Record<string, unknown>[] = [];
    registry = {
      ...registry,
      isSuspended: vi.fn(() => suspended),
      bufferEvent: vi.fn((_cid: string, event: Record<string, unknown>) => {
        buffered.push(event);
        return true;
      }),
    } as unknown as typeof registry;

    const events: Record<string, unknown>[] = [
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-sus' } } },
      {
        type: 'stream_event',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'before suspend' },
        },
      },
    ];

    const suspendedEvents: Record<string, unknown>[] = [
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'while suspended' },
        },
      },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      { type: 'result', session_id: 'sess-sus' },
    ];

    async function* suspendingStream() {
      for (const e of events) yield e;
      suspended = true;
      for (const e of suspendedEvents) yield e;
    }

    await runQueryLoop(suspendingStream(), clientId, registry, abortController);

    expect(transport.sent.some((m: Record<string, unknown>) => m.delta === 'before suspend')).toBe(
      true,
    );
    expect(transport.sent.some((m: Record<string, unknown>) => m.delta === 'while suspended')).toBe(
      false,
    );
    expect(buffered.length).toBeGreaterThan(0);
    expect(buffered.some((e) => e.type === 'block_delta')).toBe(true);
  });

  it('does not emit old-style text or text_delta events', async () => {
    const events: Record<string, unknown>[] = [
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-nodupe' } } },
      {
        type: 'stream_event',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Hello world' },
        },
      },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Hello world' }] },
        session_id: 'sess-1',
      },
      { type: 'result', session_id: 'sess-1' },
    ];

    await runQueryLoop(eventStream(events), clientId, registry, abortController);

    expect(transport.sent.some((m: Record<string, unknown>) => m.type === 'text')).toBe(false);
    expect(transport.sent.some((m: Record<string, unknown>) => m.type === 'text_delta')).toBe(
      false,
    );
    expect(transport.sent.some((m: Record<string, unknown>) => m.type === 'done')).toBe(false);

    // v2 equivalents ARE present
    expect(transport.sent.some((m: Record<string, unknown>) => m.type === 'block_delta')).toBe(
      true,
    );
    expect(transport.sent.some((m: Record<string, unknown>) => m.type === 'session_end')).toBe(
      true,
    );
  });

  it('does not emit user_message for SDK user events with string content', async () => {
    // SDK user events are internal API conversation turns (agent sub-prompts,
    // multi-turn machinery). Only entry points (startChat, sendToChat,
    // interruptChat) should persist user_message events.
    const events: Record<string, unknown>[] = [
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-a1' } } },
      {
        type: 'stream_event',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Response' },
        },
      },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      { type: 'assistant', message: { content: [] }, session_id: 'sess-um' },
      { type: 'user', message: { role: 'user', content: 'Follow-up question' } },
      { type: 'result', session_id: 'sess-um' },
    ];

    await runQueryLoop(eventStream(events), clientId, registry, abortController);

    const userMsg = transport.sent.find((m: Record<string, unknown>) => m.type === 'user_message');
    expect(userMsg).toBeUndefined();
  });

  it('does not emit user_message for SDK user events with text content blocks', async () => {
    const events: Record<string, unknown>[] = [
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-a2' } } },
      {
        type: 'stream_event',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Response' },
        },
      },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      { type: 'assistant', message: { content: [] }, session_id: 'sess-um2' },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'Another question' }],
        },
      },
      { type: 'result', session_id: 'sess-um2' },
    ];

    await runQueryLoop(eventStream(events), clientId, registry, abortController);

    const userMsg = transport.sent.find((m: Record<string, unknown>) => m.type === 'user_message');
    expect(userMsg).toBeUndefined();
  });

  it('emits only tool_result (not user_message) for mixed content blocks', async () => {
    const events: Record<string, unknown>[] = [
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-mix' } } },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', name: 'Bash', id: 'tool-mix' },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{}' },
        },
      },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      { type: 'assistant', message: { content: [] }, session_id: 'sess-mix' },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'Here is context' },
            { type: 'tool_result', tool_use_id: 'tool-mix', content: 'output' },
          ],
        },
      },
      { type: 'result', session_id: 'sess-mix' },
    ];

    await runQueryLoop(eventStream(events), clientId, registry, abortController);

    // Text content from SDK user events must NOT produce user_message
    const userMsg = transport.sent.find((m: Record<string, unknown>) => m.type === 'user_message');
    expect(userMsg).toBeUndefined();

    // tool_result extraction should still work
    const toolResult = transport.sent.find(
      (m: Record<string, unknown>) => m.type === 'tool_result',
    );
    expect(toolResult).toBeDefined();
    expect(toolResult).toMatchObject({ toolId: 'tool-mix' });
  });

  it('does not emit user_message for SDK user events with multiple text blocks', async () => {
    const events: Record<string, unknown>[] = [
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-cat' } } },
      {
        type: 'stream_event',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Response' },
        },
      },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      { type: 'assistant', message: { content: [] }, session_id: 'sess-cat' },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'Part one' },
            { type: 'text', text: 'Part two' },
          ],
        },
      },
      { type: 'result', session_id: 'sess-cat' },
    ];

    await runQueryLoop(eventStream(events), clientId, registry, abortController);

    const userMsgs = transport.sent.filter(
      (m: Record<string, unknown>) => m.type === 'user_message',
    );
    expect(userMsgs).toHaveLength(0);
  });

  it('does not emit user_message for user messages with only tool_result blocks', async () => {
    const events: Record<string, unknown>[] = [
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-tr' } } },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', name: 'Bash', id: 'tool-only' },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{}' },
        },
      },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      { type: 'assistant', message: { content: [] }, session_id: 'sess-tr' },
      {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'tool-only', content: 'result' }],
        },
      },
      { type: 'result', session_id: 'sess-tr' },
    ];

    await runQueryLoop(eventStream(events), clientId, registry, abortController);

    const userMsg = transport.sent.find((m: Record<string, unknown>) => m.type === 'user_message');
    expect(userMsg).toBeUndefined();
  });

  describe('EventStore integration', () => {
    let store: EventStore;

    beforeEach(() => {
      store = new EventStore(':memory:');
    });

    afterEach(() => {
      store.close();
    });

    it('appends v2 events to the store when store is provided', async () => {
      // Set sessionId on the registry session so append knows the session
      const session = registry.get(clientId)!;
      session.sessionId = 'sess-store';

      const events: Record<string, unknown>[] = [
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-s1' } } },
        {
          type: 'stream_event',
          event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'Hello' },
          },
        },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-store' },
        { type: 'result', session_id: 'sess-store' },
      ];

      await runQueryLoop(eventStream(events), clientId, registry, abortController, store);

      const stored = store.getSessionEvents('sess-store');
      expect(stored.length).toBeGreaterThan(0);
      expect(stored.some((e) => e.type === 'message_start')).toBe(true);
      expect(stored.some((e) => e.type === 'block_delta')).toBe(true);
      expect(stored.some((e) => e.type === 'message_end')).toBe(true);
      expect(stored.some((e) => e.type === 'session_end')).toBe(true);
    });

    it('persists a provider failure before its failed terminal event', async () => {
      const session = registry.get(clientId)!;
      session.sessionId = 'sess-provider-failure';
      const failure = classifyProviderFailure(
        {
          codex_error_info: 'server_overloaded',
          message: 'Selected model is at capacity. Please try a different model. Bearer sk-private',
        },
        { correlationId: 'turn-overloaded' },
      );
      expect(failure).toMatchObject({ category: 'overloaded', code: 'server_overloaded' });

      await runQueryLoop(
        eventStream([
          {
            type: 'result',
            session_id: 'sess-provider-failure',
            is_error: true,
            provider_failure: failure,
          },
        ]),
        clientId,
        registry,
        abortController,
        store,
      );

      const stored = store.getSessionEvents('sess-provider-failure');
      const failureEvent = stored.find((event) => event.type === 'error');
      const terminalEvent = stored.find((event) => event.type === 'session_end');
      expect(failureEvent?.payload).toMatchObject({
        error: failure.message,
        providerFailure: failure,
      });
      expect(terminalEvent?.payload).toMatchObject({
        terminalReason: 'failed',
        providerFailure: failure,
      });
      expect(failureEvent!.seq).toBeLessThan(terminalEvent!.seq);
      expect(JSON.stringify(stored)).not.toContain('sk-private');
      expect(transport.sent).toContainEqual(
        expect.objectContaining({ type: 'error', providerFailure: failure }),
      );
      expect(stored.filter((event) => event.type === 'error')).toHaveLength(1);
    });

    it('persists a named error before the failed terminal event of an unclassified error result', async () => {
      const session = registry.get(clientId)!;
      session.sessionId = 'sess-unclassified-failure';

      await runQueryLoop(
        eventStream([
          {
            type: 'result',
            subtype: 'success',
            session_id: 'sess-unclassified-failure',
            is_error: true,
            result: 'API Error: 400 Bearer sk-private',
          },
        ]),
        clientId,
        registry,
        abortController,
        store,
      );

      const stored = store.getSessionEvents('sess-unclassified-failure');
      const failures = stored.filter((event) => event.type === 'error');
      const terminalEvent = stored.find((event) => event.type === 'session_end');
      expect(failures).toHaveLength(1);
      expect(failures[0].payload).toMatchObject({
        sessionId: 'sess-unclassified-failure',
        code: 'provider_turn_failed',
        stage: 'provider_result',
        correlationId: expect.any(String),
        error: UNCLASSIFIED_TURN_FAILURE,
      });
      expect(failures[0].payload).not.toHaveProperty('nonfatal');
      expect(terminalEvent?.payload).toMatchObject({ terminalReason: 'failed' });
      expect(failures[0].seq).toBeLessThan(terminalEvent!.seq);
      // The provider's raw result text is never published.
      expect(JSON.stringify(stored)).not.toContain('sk-private');
      expect(transport.sent).toContainEqual(
        expect.objectContaining({ type: 'error', error: UNCLASSIFIED_TURN_FAILURE }),
      );
    });

    describe('Claude usage-limit refusal', () => {
      const personal = {
        accountId: 'personal',
        accountLabel: 'Personal Max',
        provider: 'anthropic-claude',
        profileRevision: 'route-1',
        model: 'claude-opus-5-5',
      };
      // The fixture reset is in the future relative to the run.
      const resetsAt = Math.max(LIMIT_RESETS_AT_SECONDS, Math.ceil(Date.now() / 1000) + 3600);

      it('replaces the unclassified error with a named usage limit for the account', async () => {
        const session = registry.get(clientId)!;
        session.sessionId = LIMIT_SESSION;
        session.accountBinding = personal;
        const onResult = vi.fn();
        await runQueryLoop(
          eventStream([
            rateLimitEvent('rejected', { resetsAt }),
            syntheticLimitReply(),
            limitResult(),
          ]),
          clientId,
          registry,
          abortController,
          store,
          undefined,
          { onResult },
        );

        const stored = store.getSessionEvents(LIMIT_SESSION);
        const failures = stored.filter((event) => event.type === 'error');
        expect(failures).toHaveLength(1);
        expect(failures[0].payload).toMatchObject({
          error: expect.stringMatching(/^Usage limit reached on Personal Max\. Resets .+\./),
          providerFailure: {
            category: 'usage_exhausted',
            code: 'claude_usage_limit',
            retryable: false,
            ambiguous: false,
            resetsAt: resetsAt * 1000,
            limitType: 'five_hour',
            accountLabel: 'Personal Max',
          },
        });
        expect(failures[0].payload).not.toHaveProperty('code', 'provider_turn_failed');
        expect(stored.find((event) => event.type === 'session_end')?.payload).toMatchObject({
          terminalReason: 'failed',
        });
        expect(onResult).toHaveBeenCalledWith(
          clientId,
          expect.objectContaining({
            is_error: true,
            provider_failure: expect.objectContaining({ category: 'usage_exhausted' }),
          }),
          undefined,
          { toolsStarted: false },
        );
        // The CLI's own limit text is never published or persisted.
        expect(JSON.stringify(stored)).not.toContain('PRIVATE');
        expect(JSON.stringify(transport.sent)).not.toContain('PRIVATE');
      });

      it('reports tools that already ran before the refusal', async () => {
        const session = registry.get(clientId)!;
        session.sessionId = LIMIT_SESSION;
        session.accountBinding = personal;
        const onResult = vi.fn();
        await runQueryLoop(
          eventStream([
            toolUseReply(),
            rateLimitEvent('rejected', { resetsAt }),
            syntheticLimitReply(),
            limitResult(),
          ]),
          clientId,
          registry,
          abortController,
          store,
          undefined,
          { onResult },
        );
        expect(onResult).toHaveBeenCalledWith(
          clientId,
          expect.objectContaining({ is_error: true }),
          undefined,
          { toolsStarted: true },
        );
      });

      it.each([
        { name: 'a usage refusal after tools ran', tools: true, usage: true, failed: true },
        { name: 'a usage refusal before any tool', tools: false, usage: true, failed: true },
        { name: 'a non-usage failure', tools: false, usage: false, failed: true },
        { name: 'a successful result', tools: true, usage: false, failed: false },
      ])(
        'carries $name from the query loop to the owner’s settled evidence',
        async ({ tools, usage, failed }) => {
          const binding = {
            version: 2 as const,
            account: {
              accountId: personal.accountId,
              provider: 'anthropic-claude' as const,
              profileRevision: personal.profileRevision,
            },
            harness: { implementation: 'claude-sdk' as const },
            execution: { location: 'local' as const, targetId: 'mac', targetRevision: 'target' },
          };
          store.admitOrdinaryLocalVertexCommand(
            {
              sessionId: LIMIT_SESSION,
              repositoryWorkspaceId: 'workspace',
              cwd: '/fixture',
              accountBinding: {
                ...binding.account,
                accountLabel: personal.accountLabel,
                model: 'offline',
              },
            },
            binding,
            {
              clientMsgId: 'first',
              requestFingerprint: 'fingerprint-first',
              payload: { text: 'first' },
              selection: {
                version: 1 as const,
                agent: { profileId: 'published', revision: 1 },
                context: { source: 'none' as const, revision: null },
                permission: { mode: 'ask' as const, revision: 0 },
                model: 'offline',
                thinking: null,
              },
            },
          );
          const owner = new OrdinaryLocalVertexCommandOwner({
            store,
            sessionId: LIMIT_SESSION,
            assertCurrent: async () => {},
            query: {
              setModel: vi.fn(async () => {}),
              setMaxThinkingTokens: vi.fn(async () => {}),
              push: vi.fn(async () => {}),
              abort: vi.fn(),
            },
            settings: () => ({ model: 'offline', thinkingTokens: null }),
            turnEvidence: new OrdinarySdkTurnEvidence(store, LIMIT_SESSION, LIMIT_SESSION),
          });
          await owner.enqueue('first');
          registry.setSessionId(clientId, LIMIT_SESSION);
          registry.get(clientId)!.accountBinding = personal;
          await runQueryLoop(
            eventStream([
              {
                type: 'user',
                uuid: 'first-input',
                parent_tool_use_id: null,
                message: { role: 'user', content: 'first' },
              },
              ...(tools ? [toolUseReply()] : []),
              ...(usage ? [rateLimitEvent('rejected', { resetsAt })] : []),
              ...(failed
                ? [syntheticLimitReply(usage ? 'rate_limit' : 'overloaded'), limitResult()]
                : [{ type: 'result', session_id: LIMIT_SESSION, is_error: false }]),
            ]),
            clientId,
            registry,
            abortController,
            store,
            undefined,
            {
              initialClientMsgId: 'first',
              onUserInput: (_clientId, id) => owner.inputObserved(id),
              onResult: (_clientId, result, id, evidence) =>
                observeOrdinarySdkResult(owner, id, result, evidence),
            },
          );
          const diagnostic = readOrdinarySdkTurnDiagnostic(store, LIMIT_SESSION, 'first');
          expect(diagnostic.sdkOutcome).toBe(failed ? 'failed' : 'completed');
          if (usage)
            expect(diagnostic.refusal).toEqual({
              category: 'usage_exhausted',
              toolsStarted: tools,
              resetsAt: resetsAt * 1000,
            });
          else expect(diagnostic).not.toHaveProperty('refusal');
          expect(store.getOrdinarySdkTurnRefusals(LIMIT_SESSION, 'first')).toHaveLength(
            usage ? 1 : 0,
          );
          if (failed)
            expect(readOwnedVertexRetrySource(store, LIMIT_SESSION)).toMatchObject({
              settledFailure: true,
              // Only a refusal before any tool call skips the repeat warning.
              requiresConfirmation: !usage || tools,
            });
        },
      );

      it('never relabels a user Stop as a usage limit', async () => {
        const session = registry.get(clientId)!;
        session.sessionId = LIMIT_SESSION;
        session.accountBinding = personal;
        session.userInterruptRequested = true;
        await runQueryLoop(
          eventStream([rateLimitEvent('rejected', { resetsAt }), limitResult()]),
          clientId,
          registry,
          abortController,
          store,
        );
        const stored = store.getSessionEvents(LIMIT_SESSION);
        expect(JSON.stringify(stored)).not.toContain('usage_exhausted');
      });

      it('logs the sanitized cause of a still-unclassified Claude error result', async () => {
        const session = registry.get(clientId)!;
        session.sessionId = LIMIT_SESSION;
        session.accountBinding = { ...personal, provider: 'anthropic-vertex' };
        await runQueryLoop(
          eventStream([syntheticLimitReply('max_output_tokens'), limitResult()]),
          clientId,
          registry,
          abortController,
          store,
        );
        const failure = store
          .getSessionEvents(LIMIT_SESSION)
          .find((event) => event.type === 'error');
        expect(failure?.payload).toMatchObject({ code: 'provider_turn_failed' });
        const cause = queryLoopLogs.filter(
          (entry) =>
            entry.message === 'provider result failed' &&
            entry.context?.correlationId === failure?.payload.correlationId,
        );
        expect(cause).toEqual([
          expect.objectContaining({
            level: 'warn',
            context: expect.objectContaining({
              code: 'provider_result_failed',
              stage: 'provider_result',
              provider: 'anthropic-vertex',
              assistantError: 'max_output_tokens',
              resultSubtype: 'success',
              toolsStarted: false,
            }),
          }),
        ]);
        expect(JSON.stringify(queryLoopLogs)).not.toContain('PRIVATE');
      });
    });

    it('does not add a second error when a tool failure notice already explains the failed turn', async () => {
      const session = registry.get(clientId)!;
      session.sessionId = 'sess-tool-notice';

      await runQueryLoop(
        eventStream([
          {
            type: 'result',
            session_id: 'sess-tool-notice',
            is_error: true,
            tool_failure_notice: true,
          },
        ]),
        clientId,
        registry,
        abortController,
        store,
      );

      const failures = store
        .getSessionEvents('sess-tool-notice')
        .filter((event) => event.type === 'error');
      expect(failures).toHaveLength(1);
      expect(failures[0].payload.error).not.toBe(UNCLASSIFIED_TURN_FAILURE);
    });

    it('does not report a stopped turn as a failure', async () => {
      const session = registry.get(clientId)!;
      session.sessionId = 'sess-stopped';
      const stopped = async function* () {
        yield { type: 'system', session_id: 'sess-stopped' };
        abortController.abort();
        yield { type: 'result', session_id: 'sess-stopped', is_error: true };
      };

      await runQueryLoop(stopped(), clientId, registry, abortController, store);

      expect(store.getSessionEvents('sess-stopped').some((event) => event.type === 'error')).toBe(
        false,
      );
    });

    it('does not report a turn the user stopped or steered without aborting the loop', async () => {
      const session = registry.get(clientId)!;
      session.sessionId = 'sess-steered';
      // Stop and steer interrupt the runtime; the CLI then ends the running turn
      // with an error result while the query loop keeps running.
      const steered = async function* () {
        yield { type: 'system', session_id: 'sess-steered' };
        session.userInterruptRequested = true;
        yield {
          type: 'result',
          subtype: 'error_during_execution',
          session_id: 'sess-steered',
          is_error: true,
        };
        // The marker is consumed: a later turn's real failure is still shown.
        yield { type: 'result', session_id: 'sess-steered', is_error: true };
      };

      await runQueryLoop(steered(), clientId, registry, abortController, store);

      expect(
        store
          .getSessionEvents('sess-steered')
          .filter((event) => event.type === 'error')
          .map((event) => event.payload.code),
      ).toEqual(['provider_turn_failed']);
      expect(session.userInterruptRequested).toBe(false);
    });

    it('clears a user interrupt mark when the loop ends without a result', async () => {
      const session = registry.get(clientId)!;
      session.sessionId = 'sess-interrupt-no-result';
      const interrupted = async function* () {
        yield { type: 'system', session_id: 'sess-interrupt-no-result' };
        session.userInterruptRequested = true;
      };

      await runQueryLoop(interrupted(), clientId, registry, abortController, store);

      expect(session.userInterruptRequested).toBe(false);
    });

    it('does not report a sub-agent error result as the turn failing', async () => {
      const session = registry.get(clientId)!;
      session.sessionId = 'sess-child-error';

      await runQueryLoop(
        eventStream([
          {
            type: 'result',
            session_id: 'sess-child-error',
            parent_tool_use_id: 'agent-tool',
            is_error: true,
          },
        ]),
        clientId,
        registry,
        abortController,
        store,
      );

      expect(
        store.getSessionEvents('sess-child-error').some((event) => event.type === 'error'),
      ).toBe(false);
    });

    it('names a missing agent conversation, ends the session first and records its reset', async () => {
      const session = registry.get(clientId)!;
      session.sessionId = 'sess-missing-conversation';
      const input = { push: vi.fn(), close: vi.fn() };
      session.inputQueue = input;
      store.upsertSession({ sessionId: 'sess-missing-conversation' });
      store.setSessionState('sess-missing-conversation', 'ACTIVE', { force: true });
      // Claude Code's own error result when --resume finds no saved conversation.
      await runQueryLoop(
        eventStream([
          {
            type: 'result',
            subtype: 'error_during_execution',
            session_id: 'sess-missing-conversation',
            is_error: true,
            errors: ['No conversation found with session ID: sess-missing-conversation'],
          },
        ]),
        clientId,
        registry,
        abortController,
        store,
      );

      const stored = store.getSessionEvents('sess-missing-conversation');
      const notice = stored.find((event) => event.type === 'error');
      const terminal = stored.find((event) => event.type === 'session_end');
      expect(notice?.payload).toMatchObject({
        code: 'agent_conversation_missing',
        sessionId: 'sess-missing-conversation',
        error: expect.stringMatching(/Send it again to continue in a fresh Claude conversation/),
      });
      expect(notice!.seq).toBeLessThan(terminal!.seq);
      // The named notice is the turn's only error, not followed by a generic one.
      expect(stored.filter((event) => event.type === 'error')).toHaveLength(1);
      expect(transport.sent).toContainEqual(
        expect.objectContaining({ type: 'error', code: 'agent_conversation_missing' }),
      );
      // The next message starts fresh; nothing more is pushed into the exited CLI.
      expect(store.hasPendingAgentConversationReset('sess-missing-conversation')).toBe(true);
      expect(input.close).toHaveBeenCalled();
      expect(store.getSession('sess-missing-conversation')?.state).toBe('ENDED');
    });

    it('does not treat other error results as a missing conversation', async () => {
      const session = registry.get(clientId)!;
      session.sessionId = 'sess-other-error';
      await runQueryLoop(
        eventStream([
          {
            type: 'result',
            subtype: 'error_during_execution',
            session_id: 'sess-other-error',
            is_error: true,
            errors: ['Something else failed'],
          },
        ]),
        clientId,
        registry,
        abortController,
        store,
      );
      expect(
        store
          .getSessionEvents('sess-other-error')
          .some((event) => event.payload.code === 'agent_conversation_missing'),
      ).toBe(false);
      expect(store.hasPendingAgentConversationReset('sess-other-error')).toBe(false);
      // It still ends with a named, user-visible error.
      expect(
        store
          .getSessionEvents('sess-other-error')
          .filter((event) => event.type === 'error')
          .map((event) => event.payload.code),
      ).toEqual(['provider_turn_failed']);
    });

    it('injects seq into sent transport messages when store is provided', async () => {
      const session = registry.get(clientId)!;
      session.sessionId = 'sess-seq';

      const events: Record<string, unknown>[] = [
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-seq' } } },
        {
          type: 'stream_event',
          event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'Hi' },
          },
        },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-seq' },
        { type: 'result', session_id: 'sess-seq' },
      ];

      await runQueryLoop(eventStream(events), clientId, registry, abortController, store);

      // All v2 messages should have a seq field
      const v2Messages = transport.sent.filter((m: Record<string, unknown>) => m.v === 2);
      expect(v2Messages.length).toBeGreaterThan(0);
      for (const msg of v2Messages) {
        expect(msg.seq).toEqual(expect.any(Number));
      }

      // Seq numbers should be monotonically increasing
      const seqs = v2Messages.map((m: Record<string, unknown>) => m.seq as number);
      for (let i = 1; i < seqs.length; i++) {
        expect(seqs[i]).toBeGreaterThan(seqs[i - 1]);
      }
    });

    it('persists events even when session is detached', async () => {
      registry = fakeRegistry(transport);
      const reg = registry as unknown as { _setAttached: (v: boolean) => void };
      const session = registry.get(clientId)!;
      session.sessionId = 'sess-detach-store';

      async function* detachingStream() {
        yield {
          type: 'stream_event',
          event: { type: 'message_start', message: { id: 'msg-ds' } },
        };
        // Detach after message_start
        reg._setAttached(false);
        yield {
          type: 'stream_event',
          event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        };
        yield {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'while detached' },
          },
        };
        yield { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } };
        yield { type: 'assistant', message: { content: [] }, session_id: 'sess-detach-store' };
        yield { type: 'result', session_id: 'sess-detach-store' };
      }

      await runQueryLoop(detachingStream(), clientId, registry, abortController, store);

      // Events should be in the store regardless of attachment state
      const stored = store.getSessionEvents('sess-detach-store');
      expect(stored.length).toBeGreaterThan(0);
      expect(stored.some((e) => e.type === 'block_delta')).toBe(true);
      expect(stored.some((e) => e.type === 'session_end')).toBe(true);
    });

    it('preserves a controller-accepted first prompt without echoing its internal SDK envelope', async () => {
      const sessionId = 'owned-vertex';
      registry.get(clientId)!.sessionId = sessionId;
      store.upsertSession({ sessionId, cwd: '/tmp', initialPrompt: 'Read the budget' });
      store.append(sessionId, 'user_message', {
        v: 2,
        type: 'user_message',
        messageId: 'accepted',
        text: 'Read the budget',
      });
      await runQueryLoop(
        eventStream([
          { type: 'assistant', message: { content: [] }, session_id: sessionId },
          { type: 'result', session_id: sessionId },
        ]),
        clientId,
        registry,
        abortController,
        store,
        'Mitzo repository workspace offline: local/primary. Setup instructions.\n\nRead the budget',
        { initialClientMsgId: 'accepted' },
      );
      expect(
        store.getSessionEvents(sessionId).filter((event) => event.type === 'user_message'),
      ).toHaveLength(1);
      expect(store.getSession(sessionId)?.initialPrompt).toBe('Read the budget');
    });

    it('persists initial prompt on session metadata when sessionId resolves', async () => {
      const events: Record<string, unknown>[] = [
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-ip' } } },
        {
          type: 'stream_event',
          event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'Response' },
          },
        },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-ip' },
        { type: 'result', session_id: 'sess-ip' },
      ];

      await runQueryLoop(
        eventStream(events),
        clientId,
        registry,
        abortController,
        store,
        'Hello, this is my first message',
        {
          initialImages: ['data:image/png;base64,cHJldmlldw=='],
          initialContextBlocks: ['constitution'],
        },
      );

      // Initial prompt is stored on session metadata
      const session = store.getSession('sess-ip');
      expect(session).toBeTruthy();
      expect(session!.initialPrompt).toBe('Hello, this is my first message');

      // Initial prompt is also stored as a user_message event for auto-rename
      const stored = store.getSessionEvents('sess-ip');
      const userMsgEvents = stored.filter((e) => e.type === 'user_message');
      expect(userMsgEvents).toHaveLength(1);
      expect(transport.sent).toContainEqual(
        expect.objectContaining({
          type: 'user_message',
          messageId: userMsgEvents[0].payload.messageId,
          sessionId: 'sess-ip',
          seq: userMsgEvents[0].seq,
        }),
      );
      expect(userMsgEvents[0].payload).toMatchObject({
        text: 'Hello, this is my first message',
        images: ['data:image/png;base64,cHJldmlldw=='],
        contextBlocks: ['constitution'],
      });
      // The writer of the first user_message records its durable identity.
      expect(session!.initialMessageId).toBe(userMsgEvents[0].payload.messageId);
      expect(store.getInitialCommand('sess-ip')).toEqual({
        messageId: userMsgEvents[0].payload.messageId,
        text: 'Hello, this is my first message',
      });
    });

    it('calls onInitialPrompt callback when initial prompt is registered', async () => {
      const events: Record<string, unknown>[] = [
        { type: 'assistant', message: { content: [] }, session_id: 'sess-cb' },
        { type: 'result', session_id: 'sess-cb' },
      ];

      const onInitialPrompt = vi.fn();

      await runQueryLoop(
        eventStream(events),
        clientId,
        registry,
        abortController,
        store,
        'trigger callback please',
        { onInitialPrompt },
      );

      expect(onInitialPrompt).toHaveBeenCalledWith('sess-cb');
      expect(onInitialPrompt).toHaveBeenCalledTimes(1);
    });

    it('does not call onInitialPrompt when there is no initial prompt', async () => {
      const session = registry.get(clientId)!;
      session.sessionId = 'sess-no-ip';

      const events: Record<string, unknown>[] = [
        { type: 'assistant', message: { content: [] }, session_id: 'sess-no-ip' },
        { type: 'result', session_id: 'sess-no-ip' },
      ];

      const onInitialPrompt = vi.fn();

      await runQueryLoop(
        eventStream(events),
        clientId,
        registry,
        abortController,
        store,
        undefined,
        { onInitialPrompt },
      );

      expect(onInitialPrompt).not.toHaveBeenCalled();
    });

    it('persists follow-up user_message from sendToChat in the event store', async () => {
      const session = registry.get(clientId)!;
      session.sessionId = 'sess-followup';

      const events: Record<string, unknown>[] = [
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-fu' } } },
        {
          type: 'stream_event',
          event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'First response' },
          },
        },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-followup' },
        { type: 'result', session_id: 'sess-followup' },
      ];

      await runQueryLoop(eventStream(events), clientId, registry, abortController, store);

      // Simulate what sendToChat would do — persist directly to store
      store.append('sess-followup', 'user_message', {
        v: 2,
        type: 'user_message',
        ts: Date.now(),
        messageId: 'umsg-test',
        text: 'Follow-up question',
      });

      const stored = store.getSessionEvents('sess-followup');
      const userMsgs = stored.filter((e) => e.type === 'user_message');
      expect(userMsgs).toHaveLength(1);
      expect(userMsgs[0].payload).toMatchObject({ text: 'Follow-up question' });
    });

    it('flushes pre-sessionId events to store when sessionId resolves (new session)', async () => {
      // Simulate a brand-new session: no sessionId pre-set on the registry.
      // Events emitted before the `assistant` completion should be buffered
      // and retroactively persisted once the sessionId is known.
      const events: Record<string, unknown>[] = [
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-flush' } } },
        {
          type: 'stream_event',
          event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'buffered content' },
          },
        },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-flush' },
        { type: 'result', session_id: 'sess-flush' },
      ];

      await runQueryLoop(eventStream(events), clientId, registry, abortController, store);

      const stored = store.getSessionEvents('sess-flush');
      // All event types should be present — including those emitted before sessionId
      expect(stored.some((e) => e.type === 'message_start')).toBe(true);
      expect(stored.some((e) => e.type === 'block_start')).toBe(true);
      expect(stored.some((e) => e.type === 'block_delta')).toBe(true);
      expect(stored.some((e) => e.type === 'block_end')).toBe(true);
      expect(stored.some((e) => e.type === 'message_end')).toBe(true);
    });

    it('persists events immediately when sessionId is pre-set (resumed session)', async () => {
      // Simulate a resumed session: sessionId is known before the query loop
      // starts (set by startChat passing options.resume to registry.register).
      const session = registry.get(clientId)!;
      session.sessionId = 'sess-resume-persist';

      const events: Record<string, unknown>[] = [
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-rp' } } },
        {
          type: 'stream_event',
          event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'resumed content' },
          },
        },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-resume-persist' },
        { type: 'result', session_id: 'sess-resume-persist' },
      ];

      await runQueryLoop(eventStream(events), clientId, registry, abortController, store);

      const stored = store.getSessionEvents('sess-resume-persist');
      expect(stored.some((e) => e.type === 'message_start')).toBe(true);
      expect(stored.some((e) => e.type === 'block_delta')).toBe(true);
      expect(stored.some((e) => e.type === 'message_end')).toBe(true);

      // All v2 events should have the sessionId tag
      for (const e of stored) {
        expect(e.payload.sessionId).toBe('sess-resume-persist');
      }
    });

    it('works without a store (backward compatible)', async () => {
      const events: Record<string, unknown>[] = [
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-nostore' } } },
        {
          type: 'stream_event',
          event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'no store' },
          },
        },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-ns' },
        { type: 'result', session_id: 'sess-ns' },
      ];

      // No store argument — should work exactly as before
      await runQueryLoop(eventStream(events), clientId, registry, abortController);

      expect(transport.sent.some((m: Record<string, unknown>) => m.type === 'message_start')).toBe(
        true,
      );
      // v2 messages should NOT have seq when no store
      const v2Messages = transport.sent.filter((m: Record<string, unknown>) => m.v === 2);
      for (const msg of v2Messages) {
        expect(msg.seq).toBeUndefined();
      }
    });
  });

  describe('usage data extraction', () => {
    let store: EventStore;

    beforeEach(() => {
      store = new EventStore(':memory:');
    });

    afterEach(() => {
      store.close();
    });

    it('extracts usage data from SDK result event and persists to store', async () => {
      const events: Record<string, unknown>[] = [
        { type: 'assistant', message: { content: [] }, session_id: 'sess-usage' },
        {
          type: 'result',
          session_id: 'sess-usage',
          usage: {
            input_tokens: 1500,
            output_tokens: 800,
            cache_read_input_tokens: 200,
            cache_creation_input_tokens: 50,
          },
          total_cost_usd: 0.0042,
          num_turns: 3,
          duration_ms: 12000,
          duration_api_ms: 8000,
        },
      ];

      await runQueryLoop(eventStream(events), clientId, registry, abortController, store);

      const session = store.getSession('sess-usage');
      expect(session).not.toBeNull();
      expect(session!.inputTokens).toBe(1500);
      expect(session!.outputTokens).toBe(800);
      expect(session!.cacheReadTokens).toBe(200);
      expect(session!.cacheCreationTokens).toBe(50);
      expect(session!.totalCostUsd).toBeCloseTo(0.0042);
      expect(session!.numTurns).toBe(3);
      expect(session!.durationMs).toBe(12000);
      expect(session!.durationApiMs).toBe(8000);
    });

    it('includes usage data in session_end message', async () => {
      const events: Record<string, unknown>[] = [
        { type: 'assistant', message: { content: [] }, session_id: 'sess-usage-msg' },
        {
          type: 'result',
          session_id: 'sess-usage-msg',
          usage: {
            input_tokens: 2000,
            output_tokens: 1000,
            cache_read_input_tokens: 100,
            cache_creation_input_tokens: 25,
          },
          total_cost_usd: 0.005,
          num_turns: 2,
          duration_ms: 8000,
          duration_api_ms: 5000,
        },
      ];

      await runQueryLoop(eventStream(events), clientId, registry, abortController, store);

      const sessionEnd = transport.sent.find(
        (m: Record<string, unknown>) => m.type === 'session_end',
      );
      expect(sessionEnd).toBeDefined();
      expect(sessionEnd!.usage).toBeDefined();
      expect(sessionEnd!.usage).toMatchObject({
        inputTokens: 2000,
        outputTokens: 1000,
        cacheReadTokens: 100,
        cacheCreationTokens: 25,
        totalCostUsd: 0.005,
        numTurns: 2,
        durationMs: 8000,
        durationApiMs: 5000,
      });
    });

    it('handles missing usage fields gracefully (defaults to 0)', async () => {
      const events: Record<string, unknown>[] = [
        { type: 'assistant', message: { content: [] }, session_id: 'sess-no-usage' },
        {
          type: 'result',
          session_id: 'sess-no-usage',
          // No usage data provided
        },
      ];

      await runQueryLoop(eventStream(events), clientId, registry, abortController, store);

      const sessionEnd = transport.sent.find(
        (m: Record<string, unknown>) => m.type === 'session_end',
      );
      expect(sessionEnd).toBeDefined();
      expect(sessionEnd!.usage).toMatchObject({
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalCostUsd: 0,
        numTurns: 0,
        durationMs: 0,
        durationApiMs: 0,
      });

      const session = store.getSession('sess-no-usage');
      expect(session!.inputTokens).toBe(0);
      expect(session!.outputTokens).toBe(0);
    });

    it('handles partial usage data (some fields present)', async () => {
      const events: Record<string, unknown>[] = [
        { type: 'assistant', message: { content: [] }, session_id: 'sess-partial' },
        {
          type: 'result',
          session_id: 'sess-partial',
          usage: {
            input_tokens: 500,
            output_tokens: 300,
            // cache fields missing
          },
          total_cost_usd: 0.002,
          // num_turns, duration_ms, duration_api_ms missing
        },
      ];

      await runQueryLoop(eventStream(events), clientId, registry, abortController, store);

      const session = store.getSession('sess-partial');
      expect(session!.inputTokens).toBe(500);
      expect(session!.outputTokens).toBe(300);
      expect(session!.cacheReadTokens).toBe(0);
      expect(session!.cacheCreationTokens).toBe(0);
      expect(session!.totalCostUsd).toBeCloseTo(0.002);
      expect(session!.numTurns).toBe(0);
      expect(session!.durationMs).toBe(0);
      expect(session!.durationApiMs).toBe(0);
    });
  });

  describe('observer broadcast', () => {
    it('sends events to observer transports alongside the driver', async () => {
      const observerTransport = fakeTransport();
      const observers = new Set<SessionTransport>([observerTransport]);
      registry = fakeRegistry(transport, { observers });

      const events: Record<string, unknown>[] = [
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-obs' } } },
        {
          type: 'stream_event',
          event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'Hello observer' },
          },
        },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-obs' },
        { type: 'result', session_id: 'sess-obs' },
      ];

      await runQueryLoop(eventStream(events), clientId, registry, abortController);

      // Observer should receive the same v2 events as the driver
      expect(
        observerTransport.sent.some((m: Record<string, unknown>) => m.type === 'message_start'),
      ).toBe(true);
      expect(
        observerTransport.sent.some((m: Record<string, unknown>) => m.type === 'block_delta'),
      ).toBe(true);
      expect(
        observerTransport.sent.some((m: Record<string, unknown>) => m.type === 'session_end'),
      ).toBe(true);
    });

    it('does not fail when observer transport is closed', async () => {
      const closedTransport = fakeTransport();
      (closedTransport as unknown as { isOpen: () => boolean }).isOpen = () => false;
      const observers = new Set<SessionTransport>([closedTransport]);
      registry = fakeRegistry(transport, { observers });

      const events: Record<string, unknown>[] = [
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-cobs' } } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-cobs' },
        { type: 'result', session_id: 'sess-cobs' },
      ];

      await expect(
        runQueryLoop(eventStream(events), clientId, registry, abortController),
      ).resolves.toBeUndefined();

      // Closed observer should not receive any messages
      expect(closedTransport.sent).toHaveLength(0);
    });
  });

  describe('v2 ConnectionRegistry delivery', () => {
    it('routes events through connRegistry.broadcast when clientId is a v2 connection', async () => {
      const connRegistry = new ConnectionRegistry();
      const v2Transport = fakeTransport();
      connRegistry.register(clientId, v2Transport);
      connRegistry.watch(clientId, 'sess-v2');
      connRegistry.setActive(clientId, 'sess-v2');

      // Pre-set sessionId so broadcast has a target from the start
      const session = registry.get(clientId)!;
      session.sessionId = 'sess-v2';

      const events: Record<string, unknown>[] = [
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-v2' } } },
        {
          type: 'stream_event',
          event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'v2 hello' },
          },
        },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-v2' },
        { type: 'result', session_id: 'sess-v2' },
      ];

      await runQueryLoop(
        eventStream(events),
        clientId,
        registry,
        abortController,
        undefined,
        undefined,
        { connRegistry },
      );

      // v2Transport should receive events via connRegistry.broadcast
      expect(v2Transport.sent.some((m) => m.type === 'message_start')).toBe(true);
      expect(v2Transport.sent.some((m) => m.type === 'block_delta')).toBe(true);
      expect(v2Transport.sent.some((m) => m.type === 'session_end')).toBe(true);
    });

    it('falls back to v1 path when clientId is NOT in connRegistry', async () => {
      const connRegistry = new ConnectionRegistry();
      // Do NOT register clientId in connRegistry — it's a v1 connection

      const events: Record<string, unknown>[] = [
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-v1' } } },
        {
          type: 'stream_event',
          event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'v1 hello' },
          },
        },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-v1' },
        { type: 'result', session_id: 'sess-v1' },
      ];

      await runQueryLoop(
        eventStream(events),
        clientId,
        registry,
        abortController,
        undefined,
        undefined,
        { connRegistry },
      );

      // Driver transport should still receive events (v1 path)
      expect(transport.sent.some((m) => m.type === 'message_start')).toBe(true);
      expect(transport.sent.some((m) => m.type === 'block_delta')).toBe(true);
      expect(transport.sent.some((m) => m.type === 'session_end')).toBe(true);
    });

    it('falls back to direct driver send before sessionId is resolved', async () => {
      const connRegistry = new ConnectionRegistry();
      const v2Transport = fakeTransport();
      connRegistry.register(clientId, v2Transport);

      // sessionId not pre-set — will be resolved on first assistant event
      // Provide onSessionResolved to auto-watch (mirrors handleSendV2 behavior)
      const onSessionResolved = (sessionId: string) => {
        connRegistry.watch(clientId, sessionId);
        connRegistry.setActive(clientId, sessionId);
      };

      const events: Record<string, unknown>[] = [
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-pre' } } },
        {
          type: 'stream_event',
          event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'before sessionId' },
          },
        },
        // assistant resolves sessionId
        { type: 'assistant', message: { content: [] }, session_id: 'sess-late' },
        // After sessionId resolved, events should go through connRegistry
        {
          type: 'stream_event',
          event: { type: 'message_start', message: { id: 'msg-post' } },
        },
        {
          type: 'stream_event',
          event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'after sessionId' },
          },
        },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-late' },
        { type: 'result', session_id: 'sess-late' },
      ];

      await runQueryLoop(
        eventStream(events),
        clientId,
        registry,
        abortController,
        undefined,
        undefined,
        { connRegistry, onSessionResolved },
      );

      // Pre-sessionId events should still reach the driver transport (v1 fallback)
      expect(transport.sent.some((m) => m.type === 'message_start')).toBe(true);

      // Post-sessionId events should reach v2Transport via broadcast
      expect(v2Transport.sent.some((m) => m.type === 'session_end')).toBe(true);
    });

    it('sends session_end via connRegistry.broadcast in finally block for v2 connections', async () => {
      const connRegistry = new ConnectionRegistry();
      const v2Transport = fakeTransport();
      connRegistry.register(clientId, v2Transport);
      connRegistry.watch(clientId, 'sess-abort');
      connRegistry.setActive(clientId, 'sess-abort');

      const session = registry.get(clientId)!;
      session.sessionId = 'sess-abort';

      // Stream that errors before result (simulates abort)
      async function* errorStream() {
        yield {
          type: 'stream_event',
          event: { type: 'message_start', message: { id: 'msg-abort' } },
        };
        throw new Error('connection lost');
      }

      await runQueryLoop(errorStream(), clientId, registry, abortController, undefined, undefined, {
        connRegistry,
      });

      // session_end should reach v2Transport via connRegistry in the finally block
      expect(v2Transport.sent.some((m) => m.type === 'session_end')).toBe(true);
    });

    it('persists error-path session_end to EventStore via sendOrBuffer', async () => {
      const store = new EventStore(':memory:');
      const connRegistry = new ConnectionRegistry();
      const v2Transport = fakeTransport();
      connRegistry.register(clientId, v2Transport);
      connRegistry.watch(clientId, 'sess-err');
      connRegistry.setActive(clientId, 'sess-err');

      const session = registry.get(clientId)!;
      session.sessionId = 'sess-err';

      async function* errorStream() {
        yield {
          type: 'stream_event',
          event: { type: 'message_start', message: { id: 'msg-err' } },
        };
        throw new Error('simulated failure');
      }

      await runQueryLoop(errorStream(), clientId, registry, abortController, store, 'sess-err', {
        connRegistry,
      });

      // session_end must be persisted to EventStore for reconnect replay
      const events = store.getEventsAfter('sess-err', 0);
      expect(events.some((e) => e.type === 'session_end')).toBe(true);
    });

    it('records fallback usage for sessions that abort without SDK result', async () => {
      const store = new EventStore(':memory:');
      const connRegistry = new ConnectionRegistry();
      const v2Transport = fakeTransport();
      connRegistry.register(clientId, v2Transport);
      connRegistry.watch(clientId, 'sess-usage-fallback');
      connRegistry.setActive(clientId, 'sess-usage-fallback');

      const session = registry.get(clientId)!;
      session.sessionId = 'sess-usage-fallback';

      // Seed the session row so recordUsage UPDATE has a target
      store.upsertSession({ sessionId: 'sess-usage-fallback', cwd: '/tmp' });

      // Stream that yields an assistant event (resolves sessionId) then errors
      // before an SDK result event arrives — simulates WS disconnect mid-session.
      async function* abortStream() {
        yield {
          type: 'assistant',
          session_id: 'sess-usage-fallback',
          message: { id: 'msg-1', role: 'assistant' },
        };
        throw new Error('connection lost');
      }

      await runQueryLoop(abortStream(), clientId, registry, abortController, store, undefined, {
        connRegistry,
      });

      // Fallback usage should be recorded with best-effort data
      const sessionMeta = store.getSession('sess-usage-fallback');
      expect(sessionMeta).toBeDefined();
      // durationMs may be 0 in fast tests — verify it was written (not default -1)
      expect(sessionMeta!.durationMs).toBeGreaterThanOrEqual(0);
      // Session should be marked ENDED with error reason (abort path)
      expect(sessionMeta!.state).toBe('ENDED');
      // Fallback records zeros for partial sessions (no token events in stream)
      expect(sessionMeta!.outputTokens).toBe(0);
      expect(sessionMeta!.numTurns).toBe(0);
      expect(sessionMeta!.totalCostUsd).toBe(0);
    });

    it('persists completion usage when the stream ends before the SDK result', async () => {
      const store = new EventStore(':memory:');
      const sessionId = 'sess-completion-without-result';
      registry.get(clientId)!.sessionId = sessionId;
      store.upsertSession({ sessionId, cwd: '/tmp' });

      await runQueryLoop(
        eventStream([
          {
            type: 'stream_event',
            parent_tool_use_id: null,
            event: {
              type: 'message_start',
              message: { id: 'msg-completion', usage: { input_tokens: 0, output_tokens: 0 } },
            },
          },
          {
            type: 'stream_event',
            parent_tool_use_id: null,
            event: {
              type: 'message_delta',
              usage: {
                input_tokens: 1200,
                output_tokens: 300,
                cache_read_input_tokens: 400,
                cache_creation_input_tokens: 100,
              },
            },
          },
        ]),
        clientId,
        registry,
        abortController,
        store,
      );

      expect(store.getSession(sessionId)).toMatchObject({
        inputTokens: 1200,
        outputTokens: 300,
        cacheReadTokens: 400,
        cacheCreationTokens: 100,
        numTurns: 1,
        state: 'ENDED',
      });
    });

    it('retains actionable feedback when Codex ends after an unexplained tool failure', async () => {
      const store = new EventStore(':memory:');
      const sessionId = 'sess-tool-feedback';
      registry.get(clientId)!.sessionId = sessionId;
      store.upsertSession({ sessionId, cwd: '/tmp' });
      const events: Record<string, unknown>[] = [];
      const mapper = new CodexSessionEvents(sessionId, 'thread', 'model', (event) =>
        events.push(event),
      );
      mapper.notification('turn/started', { threadId: 'thread', turn: { id: 'turn' } });
      mapper.toolResult(
        mapper.toolStart('call', 'Bash', { command: 'offline-check' }),
        'declined',
        true,
      );
      mapper.notification('turn/completed', {
        threadId: 'thread',
        turn: { id: 'turn', status: 'completed' },
      });
      await runQueryLoop(eventStream(events), clientId, registry, abortController, store);
      const saved = store.getEventsAfter(sessionId, 0);
      const feedback = saved.filter((event) => event.type === 'error');
      expect(feedback).toHaveLength(1);
      expect(feedback[0].payload.error).toMatch(/Inspect the original operation receipt/);
      expect(feedback[0].payload.error).toMatch(/do not repeat an uncertain effect/);
      expect(saved.some((event) => event.type === 'session_end')).toBe(true);
      expect(
        transport.sent.some(
          (event) => event.type === 'error' && event.error === feedback[0].payload.error,
        ),
      ).toBe(true);
      store.close();
    });

    it('persists one Codex turn when several renderer blocks end without a result', async () => {
      const store = new EventStore(':memory:');
      const sessionId = 'sess-codex-fallback';
      registry.get(clientId)!.sessionId = sessionId;
      store.upsertSession({ sessionId, cwd: '/tmp' });
      const events: Record<string, unknown>[] = [];
      const mapper = new CodexSessionEvents(sessionId, 'thread-codex', 'model', (event) =>
        events.push(event),
      );
      mapper.notification('turn/started', {
        threadId: 'thread-codex',
        turn: { id: 'turn-1' },
      });
      mapper.notification('item/reasoning/summaryTextDelta', {
        threadId: 'thread-codex',
        itemId: 'reasoning-1',
        summaryIndex: 0,
        delta: 'Thinking',
      });
      mapper.notification('item/agentMessage/delta', {
        threadId: 'thread-codex',
        itemId: 'message-1',
        delta: 'Answer',
      });
      mapper.toolStart('provider-tool-1', 'Read', { file_path: 'README.md' });

      await runQueryLoop(eventStream(events), clientId, registry, abortController, store);

      expect(store.getSession(sessionId)).toMatchObject({ numTurns: 1, state: 'ENDED' });
    });

    it('records fallback usage on external abort', async () => {
      const store = new EventStore(':memory:');
      const connRegistry = new ConnectionRegistry();
      const v2Transport = fakeTransport();
      connRegistry.register(clientId, v2Transport);
      connRegistry.watch(clientId, 'sess-usage-abort');
      connRegistry.setActive(clientId, 'sess-usage-abort');

      const session = registry.get(clientId)!;
      session.sessionId = 'sess-usage-abort';

      store.upsertSession({ sessionId: 'sess-usage-abort', cwd: '/tmp' });

      // Stream that yields an assistant event then hangs — abort controller
      // cancels the session externally (no error thrown).
      async function* hangingStream() {
        yield {
          type: 'assistant',
          session_id: 'sess-usage-abort',
          message: { id: 'msg-1', role: 'assistant' },
        };
        // Simulate a hanging stream that gets cancelled
        await new Promise((_, reject) => {
          abortController.signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }

      // Abort after a tick to let the first event process
      setTimeout(() => abortController.abort(), 10);

      await runQueryLoop(hangingStream(), clientId, registry, abortController, store, undefined, {
        connRegistry,
      });

      const sessionMeta = store.getSession('sess-usage-abort');
      expect(sessionMeta).toBeDefined();
      expect(sessionMeta!.state).toBe('ENDED');
      expect(sessionMeta!.durationMs).toBeGreaterThanOrEqual(0);
      expect(sessionMeta!.outputTokens).toBe(0);
      expect(sessionMeta!.numTurns).toBe(0);
      expect(sessionMeta!.totalCostUsd).toBe(0);
    });

    it('persists and delivers session_end after registry abort removes the session', async () => {
      const store = new EventStore(':memory:');
      const connRegistry = new ConnectionRegistry();
      const v2Transport = fakeTransport();
      connRegistry.register(clientId, v2Transport);
      connRegistry.watch(clientId, 'sess-registry-abort');
      connRegistry.setActive(clientId, 'sess-registry-abort');

      const session = registry.get(clientId)!;
      session.sessionId = 'sess-registry-abort';
      store.upsertSession({ sessionId: 'sess-registry-abort', cwd: '/tmp' });

      async function* stoppedStream() {
        yield {
          type: 'stream_event',
          event: { type: 'message_start', message: { id: 'msg-registry-abort' } },
        };
        (registry as unknown as { _drop: () => void })._drop();
        abortController.abort();
      }

      await runQueryLoop(stoppedStream(), clientId, registry, abortController, store, undefined, {
        connRegistry,
      });

      expect(v2Transport.sent.some((event) => event.type === 'session_end')).toBe(true);
      expect(
        store.getEventsAfter('sess-registry-abort', 0).some((e) => e.type === 'session_end'),
      ).toBe(true);
    });

    it('delivers events to a NEW connection after WS reconnect (old connection gone)', async () => {
      const connRegistry = new ConnectionRegistry();
      const oldTransport = fakeTransport();
      const newTransport = fakeTransport();

      // Simulate initial v2 connection
      connRegistry.register(clientId, oldTransport);
      connRegistry.watch(clientId, 'sess-recon');
      connRegistry.setActive(clientId, 'sess-recon');

      // Pre-set sessionId (session already resolved from previous turn)
      const session = registry.get(clientId)!;
      session.sessionId = 'sess-recon';

      // Simulate WS disconnect: old connection removed from connRegistry
      connRegistry.remove(clientId);

      // Simulate WS reconnect: new connection with different ID watches the session
      const newConnId = 'conn-new-after-reconnect';
      connRegistry.register(newConnId, newTransport);
      connRegistry.watch(newConnId, 'sess-recon');
      connRegistry.setActive(newConnId, 'sess-recon');

      // Query loop still uses the OLD clientId (closed over at start)
      const events: Record<string, unknown>[] = [
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-recon' } } },
        {
          type: 'stream_event',
          event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'hello after reconnect' },
          },
        },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-recon' },
        { type: 'result', session_id: 'sess-recon' },
      ];

      await runQueryLoop(
        eventStream(events),
        clientId, // OLD clientId — no longer in connRegistry
        registry,
        abortController,
        undefined,
        undefined,
        { connRegistry },
      );

      // The NEW transport should receive events via broadcast
      // (even though the query loop's clientId is no longer in connRegistry)
      expect(newTransport.sent.some((m) => m.type === 'message_start')).toBe(true);
      expect(newTransport.sent.some((m) => m.type === 'block_delta')).toBe(true);
      expect(newTransport.sent.some((m) => m.type === 'session_end')).toBe(true);

      // Old transport should NOT receive anything (it was removed)
      expect(oldTransport.sent).toHaveLength(0);
    });
  });

  describe('onSessionResolved callback', () => {
    it('invokes the callback with sessionId when first resolved', async () => {
      const onResolved = vi.fn();

      const events: Record<string, unknown>[] = [
        { type: 'assistant', message: { content: [] }, session_id: 'sess-cb' },
        { type: 'result', session_id: 'sess-cb' },
      ];

      await runQueryLoop(
        eventStream(events),
        clientId,
        registry,
        abortController,
        undefined,
        undefined,
        { onSessionResolved: onResolved },
      );

      expect(onResolved).toHaveBeenCalledTimes(1);
      expect(onResolved).toHaveBeenCalledWith('sess-cb');
    });

    it('does not invoke the callback on subsequent assistant events', async () => {
      const onResolved = vi.fn();

      const events: Record<string, unknown>[] = [
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-t1' } } },
        {
          type: 'stream_event',
          event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'Turn 1' },
          },
        },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-multi' },
        // Second assistant event (multi-turn)
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-t2' } } },
        {
          type: 'stream_event',
          event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'Turn 2' },
          },
        },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-multi' },
        { type: 'result', session_id: 'sess-multi' },
      ];

      await runQueryLoop(
        eventStream(events),
        clientId,
        registry,
        abortController,
        undefined,
        undefined,
        { onSessionResolved: onResolved },
      );

      expect(onResolved).toHaveBeenCalledTimes(1);
    });

    it('is not invoked when session already has sessionId (resume case)', async () => {
      const onResolved = vi.fn();
      const session = registry.get(clientId)!;
      session.sessionId = 'sess-resume';

      const events: Record<string, unknown>[] = [
        { type: 'assistant', message: { content: [] }, session_id: 'sess-resume' },
        { type: 'result', session_id: 'sess-resume' },
      ];

      await runQueryLoop(
        eventStream(events),
        clientId,
        registry,
        abortController,
        undefined,
        undefined,
        { onSessionResolved: onResolved },
      );

      // Callback should not fire because sessionId was already set
      expect(onResolved).not.toHaveBeenCalled();
    });
  });

  describe('session_end cleanup via ConnectionRegistry', () => {
    it('clears activeSession on the v2 connection when session ends normally', async () => {
      const connRegistry = new ConnectionRegistry();
      const v2Transport = fakeTransport();
      connRegistry.register(clientId, v2Transport);
      connRegistry.watch(clientId, 'sess-cleanup');
      connRegistry.setActive(clientId, 'sess-cleanup');

      const session = registry.get(clientId)!;
      session.sessionId = 'sess-cleanup';

      const events: Record<string, unknown>[] = [
        { type: 'assistant', message: { content: [] }, session_id: 'sess-cleanup' },
        { type: 'result', session_id: 'sess-cleanup' },
      ];

      await runQueryLoop(
        eventStream(events),
        clientId,
        registry,
        abortController,
        undefined,
        undefined,
        { connRegistry },
      );

      const conn = connRegistry.get(clientId);
      expect(conn).toBeDefined();
      expect(conn!.activeSession).toBeNull();
      // Session should remain in watchedSessions
      expect(conn!.watchedSessions.has('sess-cleanup')).toBe(true);
    });

    it('clears activeSession in finally block when session ends abnormally', async () => {
      const connRegistry = new ConnectionRegistry();
      const v2Transport = fakeTransport();
      connRegistry.register(clientId, v2Transport);
      connRegistry.watch(clientId, 'sess-err-cleanup');
      connRegistry.setActive(clientId, 'sess-err-cleanup');

      const session = registry.get(clientId)!;
      session.sessionId = 'sess-err-cleanup';

      async function* errorStream() {
        yield {
          type: 'stream_event',
          event: { type: 'message_start', message: { id: 'msg-err' } },
        };
        throw new Error('unexpected');
      }

      await runQueryLoop(errorStream(), clientId, registry, abortController, undefined, undefined, {
        connRegistry,
      });

      const conn = connRegistry.get(clientId);
      expect(conn).toBeDefined();
      expect(conn!.activeSession).toBeNull();
      expect(conn!.watchedSessions.has('sess-err-cleanup')).toBe(true);
    });
  });

  describe('first-event timeout', () => {
    it('sends an error and exits when the SDK yields no events within the timeout window', async () => {
      vi.useFakeTimers();

      // An async iterable that blocks forever on a promise that only resolves
      // when the abortController aborts — this mirrors the Agent SDK behaviour
      // of waiting on an inbound stream that never arrives (e.g. the Claude
      // Code subprocess is unreachable because the selected model is not
      // available on the configured provider).
      async function* stalled(signal: AbortSignal): AsyncIterable<Record<string, unknown>> {
        await new Promise<void>((_, reject) => {
          if (signal.aborted) {
            reject(new Error('aborted'));
            return;
          }
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
        yield {} as Record<string, unknown>;
      }

      const runPromise = runQueryLoop(
        stalled(abortController.signal),
        clientId,
        registry,
        abortController,
      );

      // Advance past the first-event timeout
      await vi.advanceTimersByTimeAsync(90_001);

      await expect(runPromise).resolves.toBeUndefined();

      expect(transport.sent).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'error',
            error: expect.stringMatching(/did not respond|unavailable/i),
          }),
        ]),
      );

      vi.useRealTimers();
    });

    it('does not fire the timeout once the first SDK event has arrived', async () => {
      vi.useFakeTimers();

      const events: Record<string, unknown>[] = [
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-ok' } } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-ok' },
        { type: 'result', session_id: 'sess-ok' },
      ];

      const runPromise = runQueryLoop(eventStream(events), clientId, registry, abortController);

      // Flush the initial microtasks so the iterator produces its first event
      await vi.advanceTimersByTimeAsync(0);
      // Then blow past the timeout — nothing should happen because firstEventReceived is true
      await vi.advanceTimersByTimeAsync(120_000);

      await runPromise;

      // No error — just the normal happy-path events
      expect(transport.sent).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ type: 'error' })]),
      );

      vi.useRealTimers();
    });
  });

  describe('observability — span events for agent output', () => {
    beforeEach(() => {
      recordedSpans.length = 0;
    });

    it.each([false, true])(
      'keeps tool span open until matching result (error=%s)',
      async (isError) => {
        const observations: boolean[] = [];
        async function* stream() {
          yield {
            type: 'stream_event',
            event: { type: 'message_start', message: { id: 'trace-tool' } },
          };
          yield {
            type: 'stream_event',
            event: {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'tool_use', name: 'Read', id: 'trace-call' },
            },
          };
          yield { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } };
          const tool = recordedSpans.find((s) => s.name === 'tool.Read')!;
          observations.push(tool.ended);
          yield {
            type: 'user',
            message: {
              content: [{ type: 'tool_result', tool_use_id: 'unrelated', content: 'ignored' }],
            },
          };
          observations.push(tool.ended);
          yield {
            type: 'user',
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'trace-call',
                  content: 'done',
                  is_error: isError,
                },
              ],
            },
          };
          observations.push(tool.ended);
          yield {
            type: 'user',
            message: {
              content: [{ type: 'tool_result', tool_use_id: 'trace-call', content: 'duplicate' }],
            },
          };
        }
        await runQueryLoop(stream(), clientId, registry, abortController);
        expect(observations).toEqual([false, false, true]);
        const tool = recordedSpans.find((s) => s.name === 'tool.Read')!;
        expect(tool.status.code).toBe(isError ? 2 : 1);
        expect(tool.events.find((e) => e.name === 'tool.result')).toBeDefined();
        expect(tool.endCount).toBe(1);
      },
    );

    it('keeps subagent execution open through its assistant envelope until result', async () => {
      const observations: boolean[] = [];
      async function* stream() {
        yield { type: 'stream_event', event: { type: 'message_start', message: { id: 'parent' } } };
        yield {
          type: 'stream_event',
          event: {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', name: 'Agent', id: 'agent-call' },
          },
        };
        yield {
          type: 'stream_event',
          parent_tool_use_id: 'agent-call',
          event: { type: 'message_start', message: { id: 'child' } },
        };
        yield {
          type: 'stream_event',
          parent_tool_use_id: 'agent-call',
          event: {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', name: 'Read', id: 'child-call' },
          },
        };
        yield {
          type: 'stream_event',
          parent_tool_use_id: 'agent-call',
          event: { type: 'content_block_stop', index: 0 },
        };
        const tool = recordedSpans.find((s) => s.name === 'subagent.tool.Read')!;
        observations.push(tool.ended);
        yield { type: 'assistant', parent_tool_use_id: 'agent-call', message: { content: [] } };
        observations.push(tool.ended);
        yield {
          type: 'user',
          parent_tool_use_id: 'agent-call',
          message: {
            content: [{ type: 'tool_result', tool_use_id: 'child-call', content: 'done' }],
          },
        };
        observations.push(tool.ended);
      }
      await runQueryLoop(stream(), clientId, registry, abortController);
      expect(observations).toEqual([false, false, true]);
      expect(recordedSpans.find((s) => s.name === 'subagent.tool.Read')!.endCount).toBe(1);
    });

    it('marks an unfinished tool span as incomplete on session cleanup', async () => {
      await runQueryLoop(
        eventStream([
          { type: 'stream_event', event: { type: 'message_start', message: { id: 'incomplete' } } },
          {
            type: 'stream_event',
            event: {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'tool_use', name: 'Read', id: 'unfinished' },
            },
          },
        ]),
        clientId,
        registry,
        abortController,
      );
      const tool = recordedSpans.find((s) => s.name === 'tool.Read')!;
      expect(tool.status.code).toBe(2);
      expect(tool.attributes['tool.completion']).toBe('session_ended');
      expect(tool.endCount).toBe(1);
    });

    it('records block.text span event on turn span for text blocks', async () => {
      const events: Record<string, unknown>[] = [
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-t1' } } },
        {
          type: 'stream_event',
          event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'Hello world' },
          },
        },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-text' },
        { type: 'result', session_id: 'sess-text' },
      ];

      await runQueryLoop(eventStream(events), clientId, registry, abortController);

      const turnSpan = recordedSpans.find((s) => s.name === 'turn');
      expect(turnSpan).toBeDefined();
      const textEvent = turnSpan!.events.find((e) => e.name === 'block.text');
      expect(textEvent).toBeDefined();
      expect(textEvent!.attributes!['block.content']).toBe('Hello world');
      expect(textEvent!.attributes!['block.truncated']).toBeUndefined();
    });

    it('records block.thinking span event on turn span for thinking blocks', async () => {
      const events: Record<string, unknown>[] = [
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-th' } } },
        {
          type: 'stream_event',
          event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } },
        },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'thinking_delta', thinking: 'Let me reason...' },
          },
        },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-think' },
        { type: 'result', session_id: 'sess-think' },
      ];

      await runQueryLoop(eventStream(events), clientId, registry, abortController);

      const turnSpan = recordedSpans.find((s) => s.name === 'turn');
      expect(turnSpan).toBeDefined();
      const thinkEvent = turnSpan!.events.find((e) => e.name === 'block.thinking');
      expect(thinkEvent).toBeDefined();
      expect(thinkEvent!.attributes!['block.content']).toBe('Let me reason...');
    });

    it('records tool.input span event on tool span', async () => {
      const events: Record<string, unknown>[] = [
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-ti' } } },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', name: 'Read', id: 'tool-1' },
          },
        },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: '{"file_path":"/tmp/test.ts"}' },
          },
        },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-tool' },
        { type: 'result', session_id: 'sess-tool' },
      ];

      await runQueryLoop(eventStream(events), clientId, registry, abortController);

      const toolSpan = recordedSpans.find((s) => s.name === 'tool.Read');
      expect(toolSpan).toBeDefined();
      const inputEvent = toolSpan!.events.find((e) => e.name === 'tool.input');
      expect(inputEvent).toBeDefined();
      expect(inputEvent!.attributes!['tool.name']).toBe('Read');
      expect(inputEvent!.attributes!['tool.input']).toBe('{"file_path":"/tmp/test.ts"}');
    });

    it('records tool.result span event on session span', async () => {
      const events: Record<string, unknown>[] = [
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-tr' } } },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', name: 'Read', id: 'tool-2' },
          },
        },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: '{}' },
          },
        },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-tr' },
        {
          type: 'user',
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tool-2',
                content: 'file contents here',
                is_error: false,
              },
            ],
          },
        },
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-tr2' } } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-tr' },
        { type: 'result', session_id: 'sess-tr' },
      ];

      await runQueryLoop(eventStream(events), clientId, registry, abortController);

      const sessionSpan = recordedSpans.find((s) => s.name === 'session');
      expect(sessionSpan).toBeDefined();
      const resultEvent = sessionSpan!.events.find((e) => e.name === 'tool.result');
      expect(resultEvent).toBeDefined();
      expect(resultEvent!.attributes!['tool.id']).toBe('tool-2');
      expect(resultEvent!.attributes!['tool.result']).toBe('file contents here');
      expect(resultEvent!.attributes!['tool.is_error']).toBe(false);
    });
  });

  describe('model turn usage telemetry', () => {
    beforeEach(() => {
      recordedSpans.length = 0;
      turnUsageLogs.length = 0;
    });

    it('records provider-reported usage on the turn span and one log line', async () => {
      registry.setSessionId(clientId, 'sess-usage-1');
      await runQueryLoop(
        eventStream([
          {
            type: 'stream_event',
            event: {
              type: 'message_start',
              message: {
                id: 'usage-turn',
                usage: {
                  input_tokens: 90,
                  cache_read_input_tokens: 10,
                  cache_creation_input_tokens: 5,
                  output_tokens: 2,
                },
              },
            },
          },
          {
            type: 'stream_event',
            event: { type: 'message_delta', usage: { output_tokens: 40 } },
          },
          { type: 'result', session_id: 'sess-usage-1', is_error: false },
        ]),
        clientId,
        registry,
        abortController,
        undefined,
        undefined,
        { usageRuntime: 'claude-sdk' },
      );
      const turn = recordedSpans.find((s) => s.name === 'turn')!;
      expect(turn.attributes).toMatchObject({
        'mitzo.usage.status': 'reported',
        'gen_ai.usage.input_tokens': 105,
        'gen_ai.usage.output_tokens': 40,
        'gen_ai.usage.cache_read_tokens': 10,
        'gen_ai.usage.cache_creation_tokens': 5,
        'session.id': 'sess-usage-1',
      });
      expect(turn.ended).toBe(true);
      const lines = turnUsageLogs.filter((l) => l.context?.event === 'model_turn_usage');
      expect(lines).toHaveLength(1);
      expect(lines[0].context).toMatchObject({
        runtime: 'claude-sdk',
        sessionId: 'sess-usage-1',
        usageStatus: 'reported',
        inputTokens: 105,
        outputTokens: 40,
        turnIndex: 0,
        // No attribution at all is not proof of an operator turn.
        triggerKind: 'unknown',
      });
      expect(turnUsageLogs.some((l) => l.level === 'warn')).toBe(false);
    });

    it('binds each assistant message to its turn trace for operator reactions', async () => {
      const { tracer } = await import('../tracing.js');
      const { setMessageTurnSink } = await import('../message-turn-binding.js');
      const traceId = 'ab'.repeat(16);
      const start = vi.spyOn(tracer, 'startSpan').mockImplementation(((name: string) => {
        const s = createTestSpan(name);
        s.spanContext = () => ({ traceId, spanId: 'cd'.repeat(8), traceFlags: 1 });
        recordedSpans.push(s);
        return s;
      }) as never);
      const sink = vi.fn();
      setMessageTurnSink(sink);
      try {
        registry.setSessionId(clientId, 'sess-bind-1');
        await runQueryLoop(
          eventStream([
            {
              type: 'stream_event',
              event: { type: 'message_start', message: { id: 'bind-turn' } },
            },
            { type: 'result', session_id: 'sess-bind-1', is_error: false },
          ]),
          clientId,
          registry,
          abortController,
          undefined,
          undefined,
          {
            turnTraceAttributes: () => ({
              'gen_ai.request.model': 'claude-opus-5-5',
              'mitzo.account.id': 'acct-1',
            }),
          },
        );
        expect(sink).toHaveBeenCalledTimes(1);
        expect(sink).toHaveBeenCalledWith(
          expect.objectContaining({
            conversationId: 'sess-bind-1',
            messageId: 'bind-turn',
            traceId,
            model: 'claude-opus-5-5',
            accountId: 'acct-1',
          }),
        );
      } finally {
        setMessageTurnSink(undefined);
        start.mockRestore();
      }
    });

    it('ends the turn span at message_delta for harness streams without message_stop', async () => {
      // Harness-backed runtimes (Responses, Gemini, adviser replay) never emit
      // message_stop; their parent message_delta is terminal and must close
      // the span promptly with the completion usage, not at the next command.
      registry.setSessionId(clientId, 'sess-usage-harness');
      let spanEndedBeforeResult = false;
      async function* harnessStream() {
        yield {
          type: 'stream_event',
          event: {
            type: 'message_start',
            message: { id: 'harness-turn', usage: { input_tokens: 50, output_tokens: 1 } },
          },
        };
        yield {
          type: 'stream_event',
          event: { type: 'message_delta', usage: { output_tokens: 20 } },
        };
        spanEndedBeforeResult = recordedSpans.find((s) => s.name === 'turn')?.ended === true;
        yield { type: 'result', session_id: 'sess-usage-harness', is_error: false };
      }
      await runQueryLoop(
        harnessStream(),
        clientId,
        registry,
        abortController,
        undefined,
        undefined,
        { usageRuntime: 'openai-responses' },
      );
      expect(spanEndedBeforeResult).toBe(true);
      const turn = recordedSpans.find((s) => s.name === 'turn')!;
      expect(turn.attributes).toMatchObject({
        'mitzo.usage.status': 'reported',
        'gen_ai.usage.input_tokens': 50,
        'gen_ai.usage.output_tokens': 20,
      });
      const line = turnUsageLogs.find((l) => l.context?.event === 'model_turn_usage')!;
      // The runtime label comes from the call site, not a claude-sdk default.
      expect(line.context).toMatchObject({
        runtime: 'openai-responses',
        usageStatus: 'reported',
        inputTokens: 50,
        outputTokens: 20,
      });
    });

    it('keeps the turn span open past the per-block assistant envelope until the completion delta', async () => {
      // Real SDK 0.3.322 order: the normalized assistant envelope arrives per
      // content block, before the final message_delta. The span must not end
      // at the rendering flush or the completion usage is lost; it ends at the
      // parent message_delta, with message_stop as an idempotent backstop.
      registry.setSessionId(clientId, 'sess-usage-order');
      await runQueryLoop(
        eventStream([
          {
            type: 'stream_event',
            event: {
              type: 'message_start',
              message: {
                id: 'order-turn',
                usage: {
                  input_tokens: 90,
                  cache_read_input_tokens: 10,
                  cache_creation_input_tokens: 5,
                  output_tokens: 2,
                },
              },
            },
          },
          {
            type: 'stream_event',
            event: {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'text', text: '' },
            },
          },
          {
            type: 'stream_event',
            event: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'Done.' },
            },
          },
          { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
          {
            type: 'assistant',
            session_id: 'sess-usage-order',
            message: {
              id: 'order-turn',
              content: [{ type: 'text', text: 'Done.' }],
            },
          },
          {
            type: 'stream_event',
            event: { type: 'message_delta', usage: { output_tokens: 40 } },
          },
          { type: 'stream_event', event: { type: 'message_stop' } },
          { type: 'result', session_id: 'sess-usage-order', is_error: false },
        ]),
        clientId,
        registry,
        abortController,
      );
      const turn = recordedSpans.find((s) => s.name === 'turn')!;
      expect(turn.attributes).toMatchObject({
        'mitzo.usage.status': 'reported',
        'gen_ai.usage.input_tokens': 105,
        'gen_ai.usage.output_tokens': 40,
      });
      const lines = turnUsageLogs.filter((l) => l.context?.event === 'model_turn_usage');
      expect(lines).toHaveLength(1);
      expect(lines[0].context).toMatchObject({
        usageStatus: 'reported',
        inputTokens: 105,
        outputTokens: 40,
      });
    });

    it('classifies what woke the turn from its command id', async () => {
      await runQueryLoop(
        eventStream([
          {
            type: 'stream_event',
            event: {
              type: 'message_start',
              message: { id: 'trigger-turn', usage: { input_tokens: 10, output_tokens: 1 } },
            },
          },
          { type: 'result', session_id: 'sess-trigger', is_error: false },
        ]),
        clientId,
        registry,
        abortController,
        undefined,
        undefined,
        {
          turnTraceAttributes: () => ({ 'mitzo.command.id': 'session-prompt:t1' }),
          turnTriggerLookups: {
            deliveryKind: (id) => (id === 'session-prompt:t1' ? ('timer' as const) : undefined),
            agentCommunicationCommand: (id) => id === 'peer-1',
          },
        },
      );
      const line = turnUsageLogs.find((l) => l.context?.event === 'model_turn_usage')!;
      expect(line.context).toMatchObject({
        commandId: 'session-prompt:t1',
        triggerKind: 'timer',
      });
    });

    it('reports unknown for an owned session whose command was not selected', async () => {
      await runQueryLoop(
        eventStream([
          {
            type: 'stream_event',
            event: {
              type: 'message_start',
              message: { id: 'owned-unknown', usage: { input_tokens: 10, output_tokens: 1 } },
            },
          },
          { type: 'result', session_id: 'sess-owned-unknown', is_error: false },
        ]),
        clientId,
        registry,
        abortController,
        undefined,
        undefined,
        {
          turnTraceAttributes: () => ({ 'mitzo.command.id': 'unknown' }),
          turnTriggerLookups: {
            deliveryKind: () => undefined,
            agentCommunicationCommand: () => false,
          },
        },
      );
      const line = turnUsageLogs.find((l) => l.context?.event === 'model_turn_usage')!;
      // An unselected command id is not proof of an operator turn.
      expect(line.context).toMatchObject({
        triggerKind: 'unknown',
      });
      expect(line.context).not.toHaveProperty('commandId');
    });

    it('classifies an operator-typed owned turn as a user message', async () => {
      await runQueryLoop(
        eventStream([
          {
            type: 'stream_event',
            event: {
              type: 'message_start',
              message: { id: 'owned-cmd', usage: { input_tokens: 10, output_tokens: 1 } },
            },
          },
          { type: 'result', session_id: 'sess-owned-cmd', is_error: false },
        ]),
        clientId,
        registry,
        abortController,
        undefined,
        undefined,
        {
          turnTraceAttributes: () => ({ 'mitzo.command.id': 'cmd-42' }),
          turnTriggerLookups: {
            deliveryKind: () => undefined,
            agentCommunicationCommand: () => false,
          },
        },
      );
      const line = turnUsageLogs.find((l) => l.context?.event === 'model_turn_usage')!;
      expect(line.context).toMatchObject({
        commandId: 'cmd-42',
        triggerKind: 'user_message',
      });
    });

    it('marks a turn that fails before completion as partial', async () => {
      registry.setSessionId(clientId, 'sess-usage-2');
      async function* failingStream() {
        yield {
          type: 'stream_event',
          event: {
            type: 'message_start',
            message: { id: 'partial-turn', usage: { input_tokens: 80, output_tokens: 1 } },
          },
        };
        throw Error('offline-provider-failure');
      }
      await runQueryLoop(failingStream(), clientId, registry, abortController);
      const turn = recordedSpans.find((s) => s.name === 'turn')!;
      expect(turn.attributes).toMatchObject({
        'mitzo.usage.status': 'partial',
        'gen_ai.usage.input_tokens': 80,
      });
      expect(turn.attributes['gen_ai.usage.output_tokens']).toBeUndefined();
      const lines = turnUsageLogs.filter((l) => l.context?.event === 'model_turn_usage');
      expect(lines).toHaveLength(1);
      expect(lines[0].context).toMatchObject({ usageStatus: 'partial', inputTokens: 80 });
    });

    it('warns about absent usage once per session across turns without usage', async () => {
      registry.setSessionId(clientId, 'sess-usage-3');
      await runQueryLoop(
        eventStream([
          { type: 'stream_event', event: { type: 'message_start', message: { id: 'no-usage-a' } } },
          { type: 'result', session_id: 'sess-usage-3', is_error: false },
          { type: 'stream_event', event: { type: 'message_start', message: { id: 'no-usage-b' } } },
          { type: 'result', session_id: 'sess-usage-3', is_error: false },
        ]),
        clientId,
        registry,
        abortController,
        undefined,
        undefined,
        { usageRuntime: 'claude-sdk' },
      );
      const turns = recordedSpans.filter((s) => s.name === 'turn');
      expect(turns).toHaveLength(2);
      for (const turn of turns) {
        expect(turn.attributes['mitzo.usage.status']).toBe('absent');
        expect(turn.attributes['gen_ai.usage.input_tokens']).toBeUndefined();
      }
      const lines = turnUsageLogs.filter((l) => l.context?.event === 'model_turn_usage');
      expect(lines).toHaveLength(2);
      const warns = turnUsageLogs.filter((l) => l.level === 'warn');
      expect(warns).toHaveLength(1);
      expect(warns[0].context).toMatchObject({
        code: 'provider_turn_usage_absent',
        stage: 'turn_usage',
        runtime: 'claude-sdk',
        sessionId: 'sess-usage-3',
      });
    });

    it('records nothing for renderer-only synthetic turns', async () => {
      await runQueryLoop(
        eventStream([
          {
            type: 'stream_event',
            renderer_only: true,
            event: {
              type: 'message_start',
              message: { id: 'synthetic', usage: { input_tokens: 0, output_tokens: 0 } },
            },
          },
          { type: 'result', session_id: 'sess-usage-4', is_error: false },
        ]),
        clientId,
        registry,
        abortController,
      );
      const turn = recordedSpans.find((s) => s.name === 'turn')!;
      expect(turn.attributes['mitzo.usage.status']).toBeUndefined();
      expect(turn.attributes['gen_ai.usage.input_tokens']).toBeUndefined();
      expect(turnUsageLogs).toHaveLength(0);
    });

    it('records subagent turn usage with the subagent model on the subagent turn span', async () => {
      registry.setSessionId(clientId, 'sess-usage-5');
      await runQueryLoop(
        eventStream([
          {
            type: 'stream_event',
            event: {
              type: 'message_start',
              message: { id: 'parent', model: 'claude-opus-5' },
            },
          },
          {
            type: 'stream_event',
            event: {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'tool_use', name: 'Agent', id: 'agent-call' },
            },
          },
          {
            type: 'stream_event',
            parent_tool_use_id: 'agent-call',
            event: {
              type: 'message_start',
              message: {
                id: 'child',
                model: 'claude-haiku-5',
                usage: { input_tokens: 20, output_tokens: 1 },
              },
            },
          },
          {
            type: 'stream_event',
            parent_tool_use_id: 'agent-call',
            event: { type: 'message_delta', usage: { output_tokens: 5 } },
          },
          { type: 'result', session_id: 'sess-usage-5', is_error: false },
        ]),
        clientId,
        registry,
        abortController,
        undefined,
        undefined,
        { usageRuntime: 'claude-sdk' },
      );
      const subagentTurn = recordedSpans.find((s) => s.name === 'subagent.turn')!;
      expect(subagentTurn.attributes).toMatchObject({
        'mitzo.usage.status': 'reported',
        'gen_ai.usage.input_tokens': 20,
        'gen_ai.usage.output_tokens': 5,
      });
      const parentTurn = recordedSpans.find((s) => s.name === 'turn')!;
      expect(parentTurn.attributes['mitzo.usage.status']).toBe('absent');
      expect(parentTurn.attributes['gen_ai.usage.input_tokens']).toBeUndefined();
      const line = turnUsageLogs.find(
        (l) =>
          l.context?.event === 'model_turn_usage' &&
          (l.context as Record<string, unknown>).subagent === true,
      );
      // The subagent's own model, never the parent's.
      expect(line?.context).toMatchObject({
        runtime: 'claude-sdk',
        usageStatus: 'reported',
        model: 'claude-haiku-5',
        inputTokens: 20,
        outputTokens: 5,
        turnIndex: 0,
      });
    });
  });

  describe('subagent block type tracking', () => {
    it('emits correct blockType for thinking blocks in subagent_block_end', async () => {
      const events: Record<string, unknown>[] = [
        { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-sa1' } } },
        // Parent tool_use block (Agent tool)
        {
          type: 'stream_event',
          event: {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', name: 'Agent', id: 'agent-tool-1' },
          },
        },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: '{"prompt":"test"}' },
          },
        },
        // Subagent message_start
        {
          type: 'stream_event',
          parent_tool_use_id: 'agent-tool-1',
          event: { type: 'message_start', message: { id: 'sub-msg-1' } },
        },
        // Subagent thinking block start
        {
          type: 'stream_event',
          parent_tool_use_id: 'agent-tool-1',
          event: {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'thinking' },
          },
        },
        // Subagent thinking delta
        {
          type: 'stream_event',
          parent_tool_use_id: 'agent-tool-1',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'thinking_delta', thinking: 'Let me think...' },
          },
        },
        // Subagent thinking block stop — should produce blockType: 'thinking', not 'text'
        {
          type: 'stream_event',
          parent_tool_use_id: 'agent-tool-1',
          event: { type: 'content_block_stop', index: 0 },
        },
        // Subagent text block start
        {
          type: 'stream_event',
          parent_tool_use_id: 'agent-tool-1',
          event: {
            type: 'content_block_start',
            index: 1,
            content_block: { type: 'text' },
          },
        },
        // Subagent text delta
        {
          type: 'stream_event',
          parent_tool_use_id: 'agent-tool-1',
          event: {
            type: 'content_block_delta',
            index: 1,
            delta: { type: 'text_delta', text: 'Response' },
          },
        },
        // Subagent text block stop — should produce blockType: 'text'
        {
          type: 'stream_event',
          parent_tool_use_id: 'agent-tool-1',
          event: { type: 'content_block_stop', index: 1 },
        },
        // End parent tool_use block
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'assistant', message: { content: [] }, session_id: 'sess-sa' },
        { type: 'result', session_id: 'sess-sa' },
      ];

      await runQueryLoop(eventStream(events), clientId, registry, abortController);

      const sent = transport.sent;

      // Find the subagent_block_end events
      const subagentBlockEnds = sent.filter((m) => m.type === 'subagent_block_end');
      expect(subagentBlockEnds.length).toBeGreaterThanOrEqual(2);

      // First subagent_block_end should be thinking (index 0 was a thinking block)
      const thinkingEnd = subagentBlockEnds.find((m) => m.blockType === 'thinking');
      expect(thinkingEnd).toBeDefined();

      // Second subagent_block_end should be text (index 1 was a text block)
      const textEnd = subagentBlockEnds.find((m) => m.blockType === 'text');
      expect(textEnd).toBeDefined();
    });
  });
});

it('continues tool events through the new owner after the same session is rekeyed', async () => {
  const oldTransport = fakeTransport();
  const newTransport = fakeTransport();
  const registry = fakeRegistry(oldTransport);
  const session = registry.get('old')!;
  session.sessionId = 'saved';
  let owner = 'old';
  vi.mocked(registry.get).mockImplementation((id) => (id === owner ? session : undefined));
  registry.findBySessionId = vi.fn((id) => (id === 'saved' ? { clientId: owner, session } : null));
  async function* stream() {
    yield { type: 'system', subtype: 'init', session_id: 'saved' };
    owner = 'new';
    session.transport = newTransport;
    yield {
      type: 'stream_event',
      event: { type: 'message_start', message: { id: 'tool-message' } },
    };
    yield {
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'read-1', name: 'Read', input: {} },
      },
    };
    yield { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } };
    yield {
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'read-1', content: '# Test workspace' }],
      },
    };
    yield { type: 'result', session_id: 'saved' };
  }
  await runQueryLoop(stream(), 'old', registry, new AbortController());
  expect(newTransport.sent).toContainEqual(
    expect.objectContaining({ type: 'tool_result', toolId: 'read-1' }),
  );
  expect(registry.remove).toHaveBeenCalledWith('new');
});
