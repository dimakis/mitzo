import { expect, it, vi } from 'vitest';
import { ConnectionRegistry } from '../src/connection-registry.js';
import { AppliedDelivery } from '../../client/src/applied-delivery.js';

function fixture(count = 5) {
  const events = Array.from({ length: count }, (_, index) => ({
    sessionId: 'chat',
    seq: index + 1,
    type: index === 0 ? 'ordinary_reply_source' : 'block_delta',
    payload: index === 0 ? { providerThreadId: 'private' } : { delta: 'text' },
  }));
  const registry = new ConnectionRegistry();
  const store = {
    getEventsAfter: vi.fn((_id: string, after: number, limit = 50) =>
      events.filter((e) => e.seq > after).slice(0, limit),
    ),
    getSessionPredecessorSeq: (_id: string, seq: number) => seq - 1,
  };
  registry.setEventStore(store);
  let cursor = 0;
  const delivered: Record<string, unknown>[] = [];
  const client = new AppliedDelivery({
    getCursor: () => cursor,
    setCursor: (_id, seq) => {
      cursor = seq;
    },
    deliver: (event) => {
      delivered.push(event);
      return true;
    },
    ackEvent: () => {},
    ackSnapshot: () => true,
    resync: vi.fn(),
  });
  const send = vi.fn((event: Record<string, unknown>) => {
    client.receive(event);
  });
  registry.register('phone', { send, isOpen: () => true });
  registry.watch('phone', 'chat');
  registry.enableAppliedCursor('phone', 'chat', 0);
  return { registry, store, delivered, send, client, cursor: () => cursor };
}

it('delivers a missing private predecessor before live text without waiting for periodic retry', () => {
  const f = fixture();
  try {
    f.registry.broadcast('chat', { type: 'block_delta', seq: 4, delta: 'text' });
    expect(f.delivered.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(f.delivered[0]).not.toHaveProperty('providerThreadId');
    expect(f.cursor()).toBe(5);
    expect(f.registry.ackAppliedEvents('phone', 'chat', [1, 2, 3, 4, 5])).toBe(true);
  } finally {
    f.client.clearPending();
    f.registry.dispose();
  }
});

it('does not reread the durable prefix for each delta while HTTP acknowledgements are in flight', () => {
  const f = fixture();
  try {
    f.registry.broadcast('chat', { type: 'block_delta', seq: 4 });
    f.store.getEventsAfter.mockClear();
    f.registry.broadcast('chat', { type: 'block_delta', seq: 5 });
    expect(f.store.getEventsAfter).not.toHaveBeenCalled();
  } finally {
    f.client.clearPending();
    f.registry.dispose();
  }
});

it('keeps live catch-up bounded and continues only after an exact applied batch', () => {
  const f = fixture(110);
  try {
    f.registry.broadcast('chat', { type: 'block_delta', seq: 110 });
    expect(f.send).toHaveBeenCalledTimes(50);
    expect(f.cursor()).toBe(50);
    f.registry.broadcast('chat', { type: 'block_delta', seq: 110 });
    expect(f.send).toHaveBeenCalledTimes(50);
    expect(
      f.registry.ackAppliedEvents(
        'phone',
        'chat',
        Array.from({ length: 50 }, (_, i) => i + 1),
      ),
    ).toBe(true);
    expect(f.cursor()).toBe(100);
    expect(
      f.registry.ackAppliedEvents(
        'phone',
        'chat',
        Array.from({ length: 50 }, (_, i) => i + 51),
      ),
    ).toBe(true);
    expect(f.cursor()).toBe(110);
  } finally {
    f.client.clearPending();
    f.registry.dispose();
  }
});

it('does not confuse a failed write with a forwarded prefix', () => {
  const f = fixture();
  try {
    f.send.mockImplementationOnce(() => {
      throw Error('connection lost');
    });
    f.registry.broadcast('chat', { type: 'block_delta', seq: 4 });
    expect(f.cursor()).toBe(0);
    f.registry.broadcast('chat', { type: 'block_delta', seq: 5 });
    expect(f.cursor()).toBe(5);
    expect(f.delivered.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5]);
  } finally {
    f.client.clearPending();
    f.registry.dispose();
  }
});

/**
 * A connection that has resumed a session (its delivery position is known) but
 * has not yet switched to applied acknowledgements, as happens while a phone
 * selects a chat. Events 1..5 are stored; nothing after 3 has been sent.
 */
function resumedFixture(options: { active?: boolean } = {}) {
  // The server appends an event to the log, then broadcasts it; `append`
  // stands in for that so the log never runs ahead of the broadcast.
  const events = Array.from({ length: 5 }, (_, index) => ({
    sessionId: 'chat',
    seq: index + 1,
    // Seq 4 is a durable event the server never broadcasts live, such as a
    // session_state_changed written by setSessionState.
    type: index === 3 ? 'session_state_changed' : 'block_delta',
    payload: {},
  }));
  const registry = new ConnectionRegistry();
  registry.setEventStore({
    getEventsAfter: (_id: string, after: number, limit = 50) =>
      events.filter((e) => e.seq > after).slice(0, limit),
    getSessionPredecessorSeq: (_id: string, seq: number) => seq - 1,
    isSessionActive: () => options.active ?? true,
  });
  const sent: Array<Record<string, unknown>> = [];
  registry.register('phone', { send: (event) => void sent.push(event), isOpen: () => true });
  registry.watch('phone', 'chat');
  registry.resetCursor('phone', 'chat', 3);
  const append = (seq: number) =>
    events.push({ sessionId: 'chat', seq, type: 'block_delta', payload: {} });
  return { registry, sent, append, seqs: () => sent.map((event) => event.seq) };
}

it('forwards an unsent durable predecessor first to a resumed connection before applied mode', () => {
  const f = resumedFixture();
  try {
    f.registry.broadcast('chat', { type: 'block_delta', sessionId: 'chat', seq: 5 });
    expect(f.seqs()).toEqual([4, 5]);
    expect(f.sent[0]).toMatchObject({ type: 'session_state_changed', seq: 4 });
    // Switching to applied acknowledgements afterwards neither reorders nor
    // re-sends what was already forwarded in order.
    f.registry.enableAppliedCursor('phone', 'chat', 5);
    f.append(6);
    f.registry.broadcast('chat', { type: 'block_delta', sessionId: 'chat', seq: 6 });
    expect(f.seqs()).toEqual([4, 5, 6]);
  } finally {
    f.registry.dispose();
  }
});

it('still delivers a live event when the durable prefix cannot be forwarded', () => {
  // retryDelivery skips inactive sessions for connections outside applied mode.
  const f = resumedFixture({ active: false });
  try {
    f.registry.broadcast('chat', { type: 'block_delta', sessionId: 'chat', seq: 5 });
    expect(f.seqs()).toEqual([5]);
  } finally {
    f.registry.dispose();
  }
});

it('sends directly to a connection with no known delivery position, as before', () => {
  const f = resumedFixture();
  try {
    const tablet: Array<Record<string, unknown>> = [];
    f.registry.register('tablet', { send: (event) => void tablet.push(event), isOpen: () => true });
    f.registry.watch('tablet', 'chat');
    f.registry.broadcast('chat', { type: 'block_delta', sessionId: 'chat', seq: 5 });
    expect(tablet.map((event) => event.seq)).toEqual([5]);
  } finally {
    f.registry.dispose();
  }
});

it('forwards an unsent durable event to a connection positioned only by an earlier live send', () => {
  const f = resumedFixture();
  try {
    // A plain watcher: no reset, no applied mode. Its first event goes direct
    // and gives it a delivery position.
    const tablet: Array<Record<string, unknown>> = [];
    f.registry.register('tablet', { send: (event) => void tablet.push(event), isOpen: () => true });
    f.registry.watch('tablet', 'chat');
    f.registry.broadcast('chat', { type: 'block_delta', sessionId: 'chat', seq: 5 });
    // Seq 6 is internal and never broadcast; seq 7 is the next live event.
    f.append(6);
    f.append(7);
    f.registry.broadcast('chat', { type: 'block_delta', sessionId: 'chat', seq: 7 });
    expect(tablet.map((event) => event.seq)).toEqual([5, 6, 7]);
  } finally {
    f.registry.dispose();
  }
});

it('keeps contiguous live deltas streaming while a catch-up batch awaits HTTP acknowledgement', () => {
  const f = fixture(51);
  try {
    f.registry.broadcast('chat', { type: 'block_delta', sessionId: 'chat', seq: 50 });
    expect(f.cursor()).toBe(50);
    f.registry.broadcast('chat', { type: 'block_delta', sessionId: 'chat', seq: 51 });
    expect(f.cursor()).toBe(51);
  } finally {
    f.client.clearPending();
    f.registry.dispose();
  }
});
