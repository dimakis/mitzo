import { afterEach, describe, expect, it } from 'vitest';
import { EventStore } from '../event-store.js';
import { readChatContext } from '../chat-context-reading.js';

const stores: EventStore[] = [];
afterEach(() => stores.splice(0).forEach((store) => store.close()));

function chat(implementation: 'claude-sdk' | 'codex' | null = 'claude-sdk') {
  const events = new EventStore(':memory:');
  stores.push(events);
  events.upsertSession({ sessionId: 'chat' });
  return {
    events,
    // Only the harness matters to the reading; the rest of the binding is never read.
    reader: {
      getSession: (id: string) => events.getSession(id),
      getLatestEvent: (id: string, type: string) => events.getLatestEvent(id, type),
      getEventsOfType: (id: string, type: string, limit: number) =>
        events.getEventsOfType(id, type, limit),
      getSessionRuntimeBinding: () =>
        implementation ? ({ harness: { implementation } } as never) : null,
    },
  };
}

const usage = (agentContext: number) => ({
  agentContext,
  tokenLimits: {
    model: 'claude-opus-5-5',
    source: 'runtime',
    stale: false,
    contextWindow: 200_000,
    checkedAt: 1,
  },
});

describe('readChatContext', () => {
  it('returns null for an unknown chat', () => {
    const { reader } = chat();
    expect(readChatContext(reader, 'missing')).toBeNull();
  });

  it('reads context use the way the meters do, from the latest token update', () => {
    const { events, reader } = chat();
    events.append('chat', 'token_update', usage(50_000));
    events.append('chat', 'token_update', usage(137_000));
    expect(readChatContext(reader, 'chat')).toMatchObject({
      percent: 69,
      fraction: 0.685,
      compactions: 0,
      compactionsTruncated: false,
      lastCompactedAt: null,
    });
  });

  it('counts each completed compaction once, ignoring failed and in-progress ones', () => {
    const { events, reader } = chat();
    events.append('chat', 'context_compaction', { id: 'a', phase: 'compacting' });
    events.append('chat', 'context_compaction', { id: 'a', phase: 'completed' });
    events.append('chat', 'context_compaction', { id: 'b', phase: 'failed' });
    // Events recorded before lifecycle phases existed are completed compactions.
    events.append('chat', 'context_compaction', { id: 'c' });
    events.append('chat', 'context_compaction', { id: 'd', phase: 'compacting' });
    const reading = readChatContext(reader, 'chat')!;
    expect(reading.compactions).toBe(2);
    const completed = events
      .getEventsOfType('chat', 'context_compaction', 10)
      .find((event) => event.payload.id === 'c')!;
    expect(reading.lastCompactedAt).toBe(completed.createdAt);
  });

  it('reports compactions as unknown where the runtime does not report them (Codex)', () => {
    const { reader } = chat('codex');
    expect(readChatContext(reader, 'chat')).toMatchObject({ compactions: null });
  });

  it('marks a count that reached the bounded read as truncated', () => {
    const { events, reader } = chat();
    for (let i = 0; i < 513; i++)
      events.append('chat', 'context_compaction', { id: `c${i}`, phase: 'completed' });
    expect(readChatContext(reader, 'chat')).toMatchObject({
      compactions: 512,
      compactionsTruncated: true,
    });
  });
});
