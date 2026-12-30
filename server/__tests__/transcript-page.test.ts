import { describe, expect, it, vi } from 'vitest';
import { parseTranscriptPage, selectTranscriptPage } from '../transcript-page.js';
import { createSessionEventCache } from '../session-event-cache.js';
import type { StoredEvent } from '../event-store.js';

const row = (messageId: string, startedSeq?: number, extra: Record<string, unknown> = {}) => ({
  messageId,
  ...(startedSeq === undefined ? {} : { startedSeq }),
  ...extra,
});
const ids = (page: { messages: Array<{ messageId: string }> }) =>
  page.messages.map((m) => m.messageId);

describe('selectTranscriptPage', () => {
  const messages = [row('initial'), row('a', 2), row('b', 5), row('c', 9), row('d', 12)];

  it('returns everything without an older boundary when the limit covers it', () => {
    const page = selectTranscriptPage(messages, { limit: 50 });
    expect(ids(page)).toEqual(['initial', 'a', 'b', 'c', 'd']);
    expect(page).not.toHaveProperty('olderBefore');
  });

  it('pages back by start sequence until the unsequenced initial prompt', () => {
    const tail = selectTranscriptPage(messages, { limit: 2 });
    expect(ids(tail)).toEqual(['c', 'd']);
    expect(tail.olderBefore).toBe(9);
    const next = selectTranscriptPage(messages, { limit: 2, before: tail.olderBefore });
    expect(ids(next)).toEqual(['a', 'b']);
    expect(next.olderBefore).toBe(2);
    const last = selectTranscriptPage(messages, { limit: 2, before: next.olderBefore });
    expect(ids(last)).toEqual(['initial']);
    expect(last).not.toHaveProperty('olderBefore');
    // A page boundary never lands on an unsequenced row: it absorbs them.
    const unsequenced = [row('x'), row('y'), row('z', 3)];
    expect(selectTranscriptPage(unsequenced, { limit: 2 })).toEqual({ messages: unsequenced });
  });

  it('never splits rows that share the boundary sequence', () => {
    const tied = [row('a', 1), row('b', 4), row('c', 4), row('d', 7)];
    const page = selectTranscriptPage(tied, { limit: 2 });
    expect(ids(page)).toEqual(['b', 'c', 'd']);
    expect(page.olderBefore).toBe(4);
    expect(ids(selectTranscriptPage(tied, { limit: 2, before: 4 }))).toEqual(['a']);
  });

  it('returns only unsequenced rows before the first sequence and handles empty history', () => {
    expect(selectTranscriptPage(messages, { limit: 5, before: 1 }).messages).toEqual([messages[0]]);
    expect(selectTranscriptPage([], { limit: 5 })).toEqual({ messages: [] });
  });

  it('reaches back to an operator prompt that is still waiting, within the page cap', () => {
    const waiting = { role: 'user', commandState: 'queued', queuedBehindTurn: true };
    const long = (length: number) => [
      row('first', 1),
      row('waiting', 2, waiting),
      ...Array.from({ length }, (_, index) => row(`m${index}`, index + 10)),
    ];
    const page = selectTranscriptPage(long(60), { limit: 40 });
    expect(ids(page)[0]).toBe('waiting');
    expect(page.messages).toHaveLength(61);
    expect(page.olderBefore).toBe(2);
    // Older pages keep their size, and a stale row cannot load the whole history.
    expect(selectTranscriptPage(long(60), { limit: 5, before: 40 }).messages).toHaveLength(5);
    expect(selectTranscriptPage(long(600), { limit: 40 }).messages).toHaveLength(40);
  });

  it('reaches back only to prompts the server still holds', () => {
    const waiting = { role: 'user', commandState: 'queued', queuedBehindTurn: true };
    const messages = [
      row('stale', 1, waiting),
      row('m', 2),
      row('held', 3, waiting),
      ...Array.from({ length: 60 }, (_, index) => row(`m${index}`, index + 10)),
    ];
    const read = (held?: string[]) =>
      selectTranscriptPage(messages, { limit: 40 }, () => held && new Set(held));
    expect(ids(read(['held']))[0]).toBe('held');
    expect(read([]).messages).toHaveLength(40);
    // An unreadable queue falls back to the stored state.
    expect(ids(read(undefined))[0]).toBe('stale');
    // The queue is not read when no waiting prompt lies before the page.
    const held = vi.fn(() => new Set<string>());
    selectTranscriptPage(messages.slice(3), { limit: 40 }, held);
    expect(held).not.toHaveBeenCalled();
  });

  it('returns reply originals outside the page without duplicating included ones', () => {
    const replies = [
      row('u1', 1),
      row('agent-row', 2, { agentMessage: { message: { commandId: 'cmd-1' } } }),
      row('seat', 3, { symposiumProvenance: { seatId: 's' } }),
      row('u2', 4),
      row('r1', 5, { replyToMessageId: 'u1' }),
      row('r2', 6, { replyToMessageId: 'cmd-1' }),
      row('r3', 7, { replyToMessageId: 'u2' }),
      row('r4', 8, { replyToMessageId: 'seat', symposiumProvenance: { seatId: 's' } }),
    ];
    const page = selectTranscriptPage(replies, { limit: 5 });
    expect(ids(page)).toEqual(['u2', 'r1', 'r2', 'r3', 'r4']);
    expect(page.replySources?.map((m) => m.messageId)).toEqual(['u1', 'agent-row']);
  });
});

describe('parseTranscriptPage', () => {
  it.each([
    [{}, undefined],
    [{ limit: '40' }, { limit: 40 }],
    [
      { limit: '40', before: '17' },
      { limit: 40, before: 17 },
    ],
    [{ limit: '0' }, 'invalid'],
    [{ limit: '501' }, 'invalid'],
    [{ limit: '01' }, 'invalid'],
    [{ limit: ['1', '2'] }, 'invalid'],
    [{ before: '17' }, 'invalid'],
    [{ limit: '5', before: '0' }, 'invalid'],
    [{ limit: '5', before: '-3' }, 'invalid'],
  ])('%j -> %j', (query, expected) => {
    expect(parseTranscriptPage(query)).toEqual(expected);
  });
});

describe('createSessionEventCache', () => {
  function source(count: number) {
    const events: StoredEvent[] = Array.from({ length: count }, (_, i) => ({
      seq: (i + 1) * 2,
      sessionId: 's',
      type: 'block_delta',
      payload: {},
      createdAt: 0,
    }));
    return {
      events,
      getSessionEventCursor: vi.fn(() => events.at(-1)?.seq ?? 0),
      getSessionEventsInRange: vi.fn((_id: string, after: number, through: number, limit: number) =>
        events.filter((e) => e.seq > after && e.seq <= through).slice(0, limit),
      ),
    };
  }

  it('reads in chunks, yielding between them, and extends with only new rows', async () => {
    const store = source(10);
    const yieldTurn = vi.fn(async () => {});
    const cache = createSessionEventCache(store, { chunk: 4, yieldTurn });
    expect((await cache.read('s')).length).toBe(10);
    expect(store.getSessionEventsInRange).toHaveBeenCalledTimes(3);
    expect(yieldTurn).toHaveBeenCalledTimes(2);
    store.events.push({ ...store.events[0], seq: 100 });
    expect((await cache.read('s')).map((e) => e.seq).at(-1)).toBe(100);
    expect(store.getSessionEventsInRange).toHaveBeenLastCalledWith('s', 20, 100, 4);
    expect((await cache.read('s', 7)).map((e) => e.seq)).toEqual([2, 4, 6]);
  });

  it('drops memoized projections when the prefix grows and coalesces concurrent reads', async () => {
    const store = source(3);
    const cache = createSessionEventCache(store);
    await Promise.all([cache.read('s'), cache.read('s')]);
    expect(store.getSessionEventsInRange).toHaveBeenCalledTimes(1);
    const compute = vi.fn(() => ({}));
    const value = cache.memo('s', 6, 'k', compute);
    expect(cache.memo('s', 6, 'k', compute)).toBe(value);
    store.events.push({ ...store.events[0], seq: 8 });
    await cache.read('s');
    expect(cache.memo('s', 8, 'k', compute)).not.toBe(value);
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it('rereads from scratch when the durable history shrinks', async () => {
    const store = source(5);
    const cache = createSessionEventCache(store);
    await cache.read('s');
    store.events.splice(2);
    expect((await cache.read('s')).map((e) => e.seq)).toEqual([2, 4]);
    expect(store.getSessionEventsInRange).toHaveBeenLastCalledWith('s', 0, 4, 4000);
  });

  it('never answers a cursor read from an in-flight read that started at an older head', async () => {
    const store = source(6);
    let release!: () => void;
    let gated = true;
    const yieldTurn = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          if (!gated) return resolve();
          release = resolve;
        }),
    );
    const cache = createSessionEventCache(store, { chunk: 2, yieldTurn });
    const opening = cache.read('s');
    await vi.waitFor(() => expect(yieldTurn).toHaveBeenCalled());
    // Live events land while the opening read is mid-extend at head 12.
    store.events.push({ ...store.events[0], seq: 14 }, { ...store.events[0], seq: 16 });
    const reconnect = cache.read('s', 16);
    gated = false;
    release();
    expect((await opening).at(-1)?.seq).toBe(12);
    expect((await reconnect).map((event) => event.seq)).toEqual([2, 4, 6, 8, 10, 12, 14, 16]);
    // A cursor beyond the durable head returns what exists, without looping.
    expect((await cache.read('s', 99)).at(-1)?.seq).toBe(16);
  });

  it('releases sessions that have not been read within the idle window', async () => {
    let clock = 0;
    const store = source(3);
    const cache = createSessionEventCache(store, { idleMs: 1000, now: () => clock });
    await cache.read('a');
    clock = 600;
    await cache.read('b');
    clock = 1200;
    cache.expireIdle();
    expect(cache.retainedSessions).toBe(1);
    await cache.read('b');
    expect(store.getSessionEventsInRange).toHaveBeenCalledTimes(2);
    clock = 5000;
    cache.expireIdle();
    expect(cache.retainedSessions).toBe(0);
  });

  it('keeps at most two memoized projections per session', async () => {
    const store = source(3);
    const cache = createSessionEventCache(store);
    await cache.read('s');
    const compute = vi.fn(() => ({}));
    for (const through of [2, 4, 6]) cache.memo('s', through, 'k', compute);
    cache.memo('s', 6, 'k', compute);
    cache.memo('s', 2, 'k', compute);
    expect(compute).toHaveBeenCalledTimes(4);
  });

  it('evicts least recently read sessions and never retains an oversized one', async () => {
    const store = source(5);
    const cache = createSessionEventCache(store, { maxEvents: 8, maxSessions: 2 });
    await cache.read('a');
    await cache.read('b');
    await cache.read('a');
    expect(store.getSessionEventsInRange).toHaveBeenCalledTimes(3);
    const big = createSessionEventCache(source(20), { maxEvents: 8 });
    const memo = vi.fn(() => ({}));
    await big.read('s');
    big.memo('s', 40, 'k', memo);
    big.memo('s', 40, 'k', memo);
    expect(memo).toHaveBeenCalledTimes(2);
  });
});
