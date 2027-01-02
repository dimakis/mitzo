import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionTransport } from '@mitzo/harness';
import { runQueryLoop } from '../query-loop.js';
import { EventStore } from '../event-store.js';
import { readChatContext } from '../chat-context-reading.js';
import { readCompactionHistory } from '../compaction-history.js';
import { readRuntimeCompactionPoint } from '../runtime-compaction-point.js';
import type { SessionRegistry } from '../session-registry.js';

// Rotation is measured against the point where the chat's own runtime compacts
// (docs/features/worker-rotation.md, "The basis: the runtime's compaction point").
const MODEL = 'claude-opus-5-6';
const CHAT = 'sess-point';
type Msg = Record<string, unknown>;

let transport: SessionTransport & { sent: Msg[] };
let registry: SessionRegistry;
let store: EventStore;

beforeEach(() => {
  const sent: Msg[] = [];
  transport = {
    send: vi.fn((data: Msg) => sent.push(data)),
    isOpen: () => true,
    sent,
  } as unknown as typeof transport;
  const session = {
    transport,
    sessionId: undefined as string | undefined,
    currentSnapshot: null,
    observers: new Set(),
    cumulativeSessionTokens: 0,
    cumulativeCostUsd: 0,
  };
  registry = {
    get: vi.fn(() => session),
    setSessionId: vi.fn((_: string, id: string) => {
      session.sessionId = id;
    }),
    remove: vi.fn(),
    setMode: vi.fn(),
    isAttached: vi.fn(() => true),
    isSuspended: vi.fn(() => false),
    bufferEvent: vi.fn(() => false),
  } as unknown as SessionRegistry;
  store = new EventStore(':memory:');
  return () => store.close();
});

const start = (tokens: number, id = `m-${tokens}`, model = MODEL): Msg => ({
  type: 'stream_event',
  parent_tool_use_id: null,
  event: { type: 'message_start', message: { id, model, usage: { input_tokens: tokens } } },
});
const reply: Msg = { type: 'assistant', message: { content: [] }, session_id: CHAT };
const result = (): Msg => ({
  type: 'result',
  session_id: CHAT,
  usage: { input_tokens: 1, output_tokens: 1 },
  modelUsage: { [MODEL]: { contextWindow: 1_000_000, maxOutputTokens: 64_000 } },
});
const compacting: Msg = {
  type: 'system',
  subtype: 'status',
  status: 'compacting',
  session_id: CHAT,
};
const success: Msg = {
  type: 'system',
  subtype: 'status',
  status: null,
  compact_result: 'success',
  session_id: CHAT,
};
const boundary = (pre = 375_007): Msg => ({
  type: 'system',
  subtype: 'compact_boundary',
  session_id: CHAT,
  compact_metadata: { trigger: 'auto', pre_tokens: pre, post_tokens: 2_683 },
});

/** An SDK query: messages plus the context control the pinned runtime answers. */
function sdkQuery(messages: Msg[], control?: () => Promise<unknown>) {
  const getContextUsage = control && vi.fn(control);
  const query = {
    ...(getContextUsage ? { getContextUsage } : {}),
    async *[Symbol.asyncIterator]() {
      for (const message of messages) {
        yield message;
        // Controls answer between messages, as they do over the CLI's stdio.
        await new Promise((resolve) => setImmediate(resolve));
      }
    },
  };
  return { query, getContextUsage };
}
const reported = (autoCompactThreshold: number | undefined, extra: Msg = {}) => ({
  model: MODEL,
  isAutoCompactEnabled: true,
  ...(autoCompactThreshold ? { autoCompactThreshold } : {}),
  ...extra,
});
const run = (query: AsyncIterable<Msg>) =>
  runQueryLoop(query, 'client', registry, new AbortController(), store, undefined, {
    resolveTokenLimits: async (_provider, model) => ({ model, source: 'unknown', stale: false }),
  });
const reading = () =>
  readChatContext(
    {
      getSession: (id) => store.getSession(id),
      getLatestEvent: (id, type) => store.getLatestEvent(id, type),
      getEventsOfType: (id, type, limit) => store.getEventsOfType(id, type, limit),
      getSessionRuntimeBinding: () => ({ harness: { implementation: 'claude-sdk' } }) as never,
    },
    CHAT,
  )!;

describe('context use against the runtime compaction point', () => {
  it('reads 65% before the runtime compacts, not 24% of the full model window', async () => {
    const { query } = sdkQuery([reply, start(240_000), reply, result()], async () =>
      reported(367_000),
    );
    await run(query);
    // 240k of the 1M window is 24%, so a 65% rule never fired; the runtime compacts at 367k.
    expect(reading().fraction).toBeCloseTo(240_000 / 367_000, 5);
    expect(reading().percent).toBe(65);
    // The model's own window is kept beside it.
    expect(store.getLatestEvent(CHAT, 'token_update')!.payload.tokenLimits).toMatchObject({
      source: 'runtime',
      contextWindow: 1_000_000,
      autoCompactThreshold: 367_000,
    });
  });

  it.each([
    ['the runtime has no context control', undefined],
    ['the runtime reports no threshold', async () => reported(undefined)],
    ['auto-compaction is off', async () => reported(367_000, { isAutoCompactEnabled: false })],
    ['the answer is invalid', async () => reported(undefined, { autoCompactThreshold: -5 })],
    ['the answer is for another model', async () => reported(9, { model: 'claude-haiku-5-5' })],
    [
      'the control fails',
      async () => {
        throw new Error('private payload');
      },
    ],
  ])('falls back to the full window when %s', async (_name, control) => {
    const { query } = sdkQuery([reply, start(240_000), reply, result()], control);
    await run(query);
    expect(reading().fraction).toBeCloseTo(0.24, 5);
  });

  it('never delays the turn for an answer that does not come', async () => {
    const { query } = sdkQuery(
      [reply, start(240_000), reply, result()],
      () => new Promise<unknown>(() => {}),
    );
    await run(query);
    expect(reading().fraction).toBeCloseTo(0.24, 5);
  });

  it('asks once per turn, and again after a compaction because the point can move', async () => {
    const points = [367_000, 899_994, 899_994];
    const { query, getContextUsage } = sdkQuery(
      [
        reply,
        start(300_000, 'a'),
        start(375_000, 'b'),
        compacting,
        success,
        boundary(),
        start(450_000, 'c'),
        start(460_000, 'd'),
        reply,
        result(),
        start(470_000, 'e'),
        reply,
        result(),
      ],
      async () => reported(points.shift()),
    );
    await run(query);
    expect(getContextUsage).toHaveBeenCalledTimes(3);
    expect(getContextUsage).toHaveBeenCalledWith({ detail: 'summary' });
    expect(reading().fraction).toBeCloseTo(470_000 / 899_994, 5);
  });

  it('ignores aliases of the same model but bounds a hanging control', async () => {
    const alias = { getContextUsage: async () => reported(367_000, { model: `${MODEL}[1m]` }) };
    expect(await readRuntimeCompactionPoint(alias, `${MODEL}@20261201`)).toEqual({
      state: 'reported',
      tokens: 367_000,
    });
    const hanging = { getContextUsage: () => new Promise(() => {}) };
    expect(await readRuntimeCompactionPoint(hanging, MODEL, 5)).toEqual({
      state: 'unavailable',
      code: 'timed_out',
    });
  });
});

describe('the compaction point is not a usage reading', () => {
  it('never dates or supplies the usage shown around a compaction', async () => {
    const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
    let answer!: (point: unknown) => void;
    const query = {
      getContextUsage: () => new Promise((resolve) => (answer = resolve)),
      async *[Symbol.asyncIterator]() {
        yield reply;
        yield start(300_000, 'a');
        answer(reported(367_000));
        await pause();
        yield start(375_000, 'b');
        await pause();
        yield compacting;
        yield success; // no token counts, so the history relies on usage readings
        yield start(3_000, 'c');
        yield compacting;
        yield success;
        await pause();
        // Asked before the second compaction, answered after it, and it moved.
        answer(reported(899_994));
        await pause();
        yield reply;
      },
    };
    await run(query);
    const { records } = readCompactionHistory(store, CHAT);
    expect(records).toHaveLength(2);
    const latest = store
      .getEventsOfType(CHAT, 'token_update', 100)
      .filter((event) => event.payload.agentContext === 375_000)
      .map((event) => event.createdAt);
    // "Last observed before" is when that reading arrived, not when the point was read.
    expect(records[0].usageBefore!.tokens).toBe(375_000);
    expect(latest).toContain(records[0].usageBefore!.observedAt);
    // The late point repeats the old context; it is not "First observed after".
    expect(records[1].usageAfter).toBeNull();
    expect(store.getLatestEvent(CHAT, 'token_update')!.payload.tokenLimits).toMatchObject({
      autoCompactThreshold: 899_994,
    });
  });
});

describe('one compaction is counted once', () => {
  it.each([
    ['success before the boundary (the pinned runtime)', [compacting, success, boundary()]],
    ['the boundary before success', [compacting, boundary(), success]],
    ['only the boundary', [compacting, boundary()]],
  ])('with %s', async (_name, order) => {
    const { query } = sdkQuery([reply, start(375_000), ...order, start(2_683), reply, result()]);
    await run(query);
    expect(reading().compactions).toBe(1);
    expect(store.getLatestEvent(CHAT, 'token_update')!.payload).toMatchObject({
      numCompactions: 1,
    });
    const { records } = readCompactionHistory(store, CHAT);
    expect(records).toHaveLength(1);
    // The boundary's own token counts are kept whichever came first.
    expect(records[0]).toMatchObject({
      phase: 'completed',
      beforeTokens: 375_007,
      afterTokens: 2_683,
    });
  });

  it('counts two compactions in one turn as two', async () => {
    const once = [compacting, success, boundary()];
    const { query } = sdkQuery([
      reply,
      start(375_000),
      ...once,
      start(376_000),
      ...once,
      start(3_000),
      reply,
      result(),
    ]);
    await run(query);
    expect(reading().compactions).toBe(2);
    expect(readCompactionHistory(store, CHAT).records).toHaveLength(2);
  });

  it('does not merge a later boundary-only compaction into an earlier success', async () => {
    const { query } = sdkQuery([
      reply,
      start(375_000),
      compacting,
      success,
      start(3_000),
      boundary(376_000),
      start(3_100),
      reply,
      result(),
    ]);
    await run(query);
    expect(store.getLatestEvent(CHAT, 'token_update')!.payload).toMatchObject({
      numCompactions: 2,
    });
  });

  it('joins pairs already stored with two ids, in the count and the history', () => {
    store.upsertSession({ sessionId: CHAT });
    const add = (payload: Msg) => store.append(CHAT, 'context_compaction', payload);
    for (let i = 0; i < 10; i++) {
      add({ id: `start-${i}`, phase: 'compacting', turnIndex: i });
      add({ id: `start-${i}`, phase: 'completed', turnIndex: i });
      add({ id: `extra-${i}`, phase: 'completed', beforeTokens: 375_007, afterTokens: 2_683 });
    }
    expect(reading().compactions).toBe(10);
    const { records } = readCompactionHistory(store, CHAT);
    expect(records.map((record) => record.id)).toEqual(
      Array.from({ length: 10 }, (_, i) => `start-${i}`),
    );
    expect(records[0]).toMatchObject({ beforeTokens: 375_007, afterTokens: 2_683 });
  });

  it('keeps stored compactions that only look alike', () => {
    store.upsertSession({ sessionId: CHAT });
    const add = (payload: Msg) => store.append(CHAT, 'context_compaction', payload);
    // Boundary-first runtimes: each has its own counts. Codex: no counts at all.
    add({ id: 'a', phase: 'completed', beforeTokens: 5 });
    add({ id: 'b', phase: 'completed', beforeTokens: 6 });
    add({ id: 'c', phase: 'completed' });
    add({ id: 'd', phase: 'completed' });
    expect(reading().compactions).toBe(4);
  });
});
