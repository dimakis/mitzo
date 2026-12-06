import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import {
  InMemorySpanExporter,
  NodeTracerProvider,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-node';
import type { StoredEvent } from '../event-store.js';
import { createSessionTranscriptReader } from '../session-transcript-reader.js';

vi.mock('../logger.js', () => ({ createLogger: () => ({ info: vi.fn() }) }));
const exporter = new InMemorySpanExporter();
const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
provider.register();
afterAll(() => provider.shutdown());
beforeEach(() => exporter.reset());

function fixture(events: StoredEvent[] = []) {
  const store = {
    getSession: vi.fn(() => ({
      sessionId: 'private-session',
      createdAt: Date.now() - 60_000,
      cwd: '/private/workspace',
      accountBinding: { provider: 'openai-codex' },
    })),
    getSessionEventCursor: vi.fn(() => events.at(-1)?.seq ?? 0),
    getSessionEventsInRange: vi.fn((_id: string, after: number, through: number, limit: number) =>
      events.filter((event) => event.seq > after && event.seq <= through).slice(0, limit),
    ),
    getOrdinaryLocalVertexCustody: vi.fn(() => null),
    getOrdinaryInitialCommandId: vi.fn((): string | undefined => undefined),
    getSendCommand: vi.fn(() => null),
    getInitialCommand: vi.fn(() => null),
    upsertSession: vi.fn(),
  };
  const dependencies = {
    store,
    getSessionDirs: vi.fn(async () => ['/private/workspace']),
    getSessionInfo: vi.fn(async () => ({ cwd: '/private/workspace' })),
    getLegacyMessages: vi.fn(async () => []),
    getAccountMessages: vi.fn(async () => [
      { type: 'user', message: { role: 'user', content: 'Personal history' } },
    ]),
    onLegacyParseError: vi.fn(),
  };
  const reader = createSessionTranscriptReader(
    dependencies as unknown as Parameters<typeof createSessionTranscriptReader>[0],
  );
  return { reader, ...dependencies };
}

function history(): StoredEvent[] {
  return [
    ['message_start', { messageId: 'm' }],
    ['block_start', { messageId: 'm', blockId: 'b', blockType: 'text' }],
    ['block_delta', { messageId: 'm', blockId: 'b', delta: 'private-message-content' }],
    ['block_end', { messageId: 'm', blockId: 'b' }],
    ['message_end', { messageId: 'm' }],
  ].map(([type, payload], index) => ({
    type,
    payload,
    seq: index + 1,
    sessionId: 'private-session',
    createdAt: index,
  })) as StoredEvent[];
}

it('reads an empty native event prefix once before the existing legacy fallback', async () => {
  const f = fixture();
  expect(await f.reader.getSessionTranscript('private-session')).toEqual({
    messages: [],
    current: null,
    currents: [],
    cursor: 0,
  });
  expect(f.store.getSessionEventCursor).toHaveBeenCalledTimes(1);
  expect(f.store.getSessionEventsInRange).not.toHaveBeenCalled();
  expect(f.getLegacyMessages).toHaveBeenCalledTimes(1);
});

it.each(['getMessages', 'getSessionTranscript'] as const)(
  '%s reads personal history only from its retained account and propagates reader failures',
  async (method) => {
    const f = fixture();
    f.store.getSession.mockReturnValue({
      sessionId: 'private-session',
      createdAt: 1,
      cwd: '/personal/workspace',
      accountBinding: { provider: 'anthropic-claude' },
    });
    f.store.getOrdinaryLocalVertexCustody.mockReturnValue({
      sdkSessionId: 'personal-sdk',
      credentialAuthority: { kind: 'claude-host-login', config: { path: '/personal/login' } },
    } as never);
    const result = await f.reader[method]('private-session');
    expect(Array.isArray(result) ? result : result.messages).toHaveLength(1);
    expect(f.getAccountMessages).toHaveBeenCalledExactlyOnceWith(
      'personal-sdk',
      '/personal/workspace',
      '/personal/login',
    );
    expect(f.getSessionDirs).not.toHaveBeenCalled();
    expect(f.getLegacyMessages).not.toHaveBeenCalled();
    const failure = Error('personal reader failed');
    f.getAccountMessages.mockRejectedValueOnce(failure);
    await expect(f.reader[method]('private-session')).rejects.toBe(failure);
    f.store.getOrdinaryLocalVertexCustody.mockReturnValue(null);
    await expect(f.reader[method]('private-session')).rejects.toThrow(
      'Claude account history unavailable',
    );
    expect(f.getSessionDirs).not.toHaveBeenCalled();
  },
);

it.each(['getMessages', 'getSessionTranscript'] as const)(
  '%s reads a Mitzo Claude chat whose first command never started as empty, not unreadable',
  async (method) => {
    // Production: the workspace was refused below the free-space floor before
    // Claude started, so there is no custody and no account history yet.
    const f = fixture();
    f.store.getSession.mockReturnValue({
      sessionId: 'private-session',
      createdAt: 1,
      cwd: '/personal/workspace',
      accountBinding: { provider: 'anthropic-claude' },
    });
    f.store.getOrdinaryInitialCommandId.mockReturnValue('first-command');
    const result = await f.reader[method]('private-session');
    expect(Array.isArray(result) ? result : result.messages).toEqual([]);
    expect(f.getAccountMessages).not.toHaveBeenCalled();
    expect(f.getLegacyMessages).not.toHaveBeenCalled();
    // Once custody exists, a broken retained account still fails visibly.
    f.store.getOrdinaryLocalVertexCustody.mockReturnValue({
      sdkSessionId: 'personal-sdk',
      credentialAuthority: { kind: 'other' },
    } as never);
    await expect(f.reader[method]('private-session')).rejects.toThrow(
      'Claude account history unavailable',
    );
  },
);

it('keeps reconnect reads bounded to their cursor, without metadata recovery or legacy discovery', async () => {
  const f = fixture(history());
  const result = await f.reader.getReconnectTranscript('private-session', 3);
  expect(result.messages).toEqual([]);
  expect(result.current?.blocks[0].content).toBe('private-message-content');
  expect(f.getSessionDirs).not.toHaveBeenCalled();
  expect(f.getLegacyMessages).not.toHaveBeenCalled();
});

it('separates row decoding/read from projection and records counts without transcript content', async () => {
  const f = fixture(history());
  const result = await f.reader.getSessionTranscript('private-session');
  expect(result.cursor).toBe(5);
  expect(result.messages[0].blocks[0].content).toBe('private-message-content');
  const spans = exporter.getFinishedSpans();
  expect(spans.map((span) => span.name)).toEqual(
    expect.arrayContaining([
      'transcript.events_read',
      'transcript.workspace_recovery',
      'transcript.projection',
    ]),
  );
  expect(
    spans.find((span) => span.name === 'transcript.events_read')?.attributes[
      'transcript.events_count'
    ],
  ).toBe(5);
  expect(
    JSON.stringify(spans.map((span) => [span.attributes, span.events, span.status])),
  ).not.toMatch(/private-message-content|private-session|\/private/);
});

it('preserves the original read error without placing its message in telemetry', async () => {
  const f = fixture();
  const failure = Error('secret-database-detail');
  f.store.getSessionEventCursor.mockReturnValue(1);
  f.store.getSessionEventsInRange.mockImplementation(() => {
    throw failure;
  });
  await expect(f.reader.getMessages('private-session')).rejects.toBe(failure);
  expect(f.getLegacyMessages).not.toHaveBeenCalled();
  const failed = exporter.getFinishedSpans().find((span) => span.name === 'transcript.events_read');
  expect(failed?.status.code).toBe(2);
  expect(JSON.stringify([failed?.status, failed?.events])).not.toContain('secret-database-detail');
});

it('preserves a newer workspace while legacy metadata lookup awaits and retains its original replay cursor', async () => {
  const f = fixture(history());
  f.store.getSession.mockReturnValue({
    sessionId: 'private-session',
    createdAt: 1,
    cwd: '',
    accountBinding: { provider: 'anthropic-vertex' },
  });
  let complete!: (value: { cwd: string }) => void;
  f.getSessionInfo.mockImplementation(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const pending = f.reader.getSessionTranscript('private-session');
  await vi.waitFor(() => expect(f.getSessionInfo).toHaveBeenCalledTimes(1));
  f.store.getSession.mockReturnValue({
    sessionId: 'private-session',
    createdAt: 1,
    cwd: '/newer/workspace',
    accountBinding: { provider: 'anthropic-vertex' },
  });
  complete({ cwd: '/older/workspace' });
  const result = await pending;
  expect(f.store.upsertSession).not.toHaveBeenCalled();
  expect(f.store.getSessionEventsInRange).toHaveBeenCalledTimes(1);
  expect(result.cursor).toBe(5);
});

it('never searches mutable legacy history for an empty cursor-bounded request', async () => {
  const f = fixture();
  expect(await f.reader.getMessages('private-session', 5)).toEqual([]);
  expect(f.getSessionDirs).not.toHaveBeenCalled();
  expect(f.getLegacyMessages).not.toHaveBeenCalled();
});

type Row = readonly [string, Record<string, unknown>];
function stored(rows: readonly Row[], firstSeq: number): StoredEvent[] {
  return rows.map(([type, payload], index) => ({
    type,
    payload,
    seq: firstSeq + index,
    sessionId: 'private-session',
    createdAt: firstSeq + index,
  })) as StoredEvent[];
}
function turn(id: string): Row[] {
  return [
    ['user_message', { messageId: `u${id}`, text: `q${id}` }],
    ['message_start', { messageId: `a${id}` }],
    ['block_start', { messageId: `a${id}`, blockId: 'b', blockType: 'text' }],
    ['block_delta', { messageId: `a${id}`, blockId: 'b', delta: `r${id}` }],
    ['block_end', { messageId: `a${id}`, blockId: 'b' }],
    ['message_end', { messageId: `a${id}` }],
  ];
}

it('reuses one projection for an unchanged prefix and reads only new rows after an append', async () => {
  const events = history();
  const f = fixture(events);
  const first = await f.reader.getSessionTranscript('private-session');
  const second = await f.reader.getSessionTranscript('private-session');
  expect(second.messages).toBe(first.messages);
  expect(f.store.getSessionEventsInRange).toHaveBeenCalledTimes(1);
  const cached = exporter
    .getFinishedSpans()
    .filter((span) => span.name === 'transcript.projection')
    .map((span) => span.attributes['transcript.projection_cached']);
  expect(cached).toEqual([false, true]);

  events.push(...stored(turn('2'), 6));
  const third = await f.reader.getSessionTranscript('private-session');
  expect(third.cursor).toBe(11);
  expect(third.messages.map((m) => m.messageId)).toEqual(['m', 'u2', 'a2']);
  expect(f.store.getSessionEventsInRange).toHaveBeenLastCalledWith('private-session', 5, 11, 4000);
});

it('reprojects an unchanged prefix when the canonical initial command changes', async () => {
  const f = fixture(history());
  const first = await f.reader.getSessionTranscript('private-session');
  f.store.getInitialCommand.mockReturnValue({ text: 'first prompt' } as never);
  const second = await f.reader.getSessionTranscript('private-session');
  expect(second.messages).not.toBe(first.messages);
  expect(second.messages[0]).toMatchObject({ role: 'user' });
});

it('pages newest-first with a stable boundary that survives new turns', async () => {
  const events = stored(['0', '1', '2', '3'].flatMap(turn), 1);
  const f = fixture(events);
  const tail = await f.reader.getSessionTranscript('private-session', { limit: 3 });
  expect(tail.messages.map((m) => m.messageId)).toEqual(['a2', 'u3', 'a3']);
  expect(tail.cursor).toBe(24);
  const before = (tail as { olderBefore?: number }).olderBefore;
  // A turn arriving between page reads must not shift the older page.
  events.push(...stored(turn('4'), 25));
  const older = await f.reader.getSessionTranscript('private-session', { limit: 3, before });
  expect(older.messages.map((m) => m.messageId)).toEqual(['u1', 'a1', 'u2']);
  const oldest = await f.reader.getSessionTranscript('private-session', {
    limit: 3,
    before: (older as { olderBefore?: number }).olderBefore,
  });
  expect(oldest.messages.map((m) => m.messageId)).toEqual(['u0', 'a0']);
  expect(oldest).not.toHaveProperty('olderBefore');
});

it('pages a reconnect prefix through its own cursor only', async () => {
  const f = fixture(stored(['0', '1', '2'].flatMap(turn), 1));
  const page = await f.reader.getReconnectTranscript('private-session', 12, { limit: 2 });
  expect(page.messages.map((m) => m.messageId)).toEqual(['u1', 'a1']);
  expect((page as { olderBefore?: number }).olderBefore).toBe(7);
});
