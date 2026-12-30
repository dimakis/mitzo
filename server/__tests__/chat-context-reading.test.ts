import { afterEach, describe, expect, it } from 'vitest';
import { EventStore } from '../event-store.js';
import { readChatContext, sessionContextResponse } from '../chat-context-reading.js';
import { projectCompactions } from '../compaction-history.js';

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

  it('counts each completed compaction once, by the same rule as the compaction history', () => {
    const { events, reader } = chat();
    events.append('chat', 'context_compaction', { id: 'a', phase: 'compacting' });
    events.append('chat', 'context_compaction', { id: 'a', phase: 'completed' });
    events.append('chat', 'context_compaction', { id: 'b', phase: 'failed' });
    events.append('chat', 'context_compaction', { id: 'c', phase: 'completed' });
    events.append('chat', 'context_compaction', { id: 'd', phase: 'compacting' });
    // The history view drops events without an id or a known phase; so does the count.
    events.append('chat', 'context_compaction', { id: 'e' });
    events.append('chat', 'context_compaction', { phase: 'completed' });
    const reading = readChatContext(reader, 'chat')!;
    const history = projectCompactions(events.getEventsOfType('chat', 'context_compaction', 10));
    expect(reading.compactions).toBe(2);
    expect(reading.compactions).toBe(history.filter((c) => c.phase === 'completed').length);
    const completed = events
      .getEventsOfType('chat', 'context_compaction', 10)
      .find((event) => event.payload.id === 'c')!;
    expect(reading.lastCompactedAt).toBe(completed.createdAt);
  });

  it('keeps the context meter when the compaction read fails, and reports the failure', () => {
    const { events, reader } = chat();
    events.append('chat', 'token_update', usage(137_000));
    const failures: unknown[] = [];
    const response = sessionContextResponse(
      {
        ...reader,
        getSessionRuntimeBinding: () => {
          throw new Error('stored binding failed validation');
        },
      },
      events.getSession('chat')!,
      (error) => failures.push(error),
    );
    expect(response).toMatchObject({
      sessionId: 'chat',
      contextUsage: { used: 137_000 },
      compactions: null,
      compactionsTruncated: false,
      lastCompactedAt: null,
      compactionsError: 'chat_context_unavailable',
    });
    expect(failures).toHaveLength(1);
  });

  it('serves the meter and compactions in one response when the reads succeed', () => {
    const { events, reader } = chat();
    events.append('chat', 'token_update', usage(137_000));
    events.append('chat', 'context_compaction', { id: 'a', phase: 'completed' });
    const response = sessionContextResponse(reader, events.getSession('chat')!, () => {
      throw new Error('not expected');
    });
    expect(response).toMatchObject({ contextUsage: { used: 137_000 }, compactions: 1 });
    expect(response).not.toHaveProperty('compactionsError');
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
