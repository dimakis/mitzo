import { expect, it, vi } from 'vitest';
import { CodexSessionEvents } from '../codex-session-events.js';
import {
  extractToolResultImages,
  extractToolResultText,
} from '../../packages/protocol/src/content-blocks.js';
import { normalizeMcpToolResult } from '../codex-tool-result.js';
import { toolFailure } from '@mitzo/protocol';

it('forwards validated usage to the snapshot observer without changing legacy accounting', () => {
  const emitted = vi.fn(),
    onContextUsage = vi.fn();
  const mapper = new CodexSessionEvents('app', 'thread', 'model', emitted, { onContextUsage });
  mapper.notification('turn/started', { threadId: 'thread', turn: { id: 'turn' } });
  const breakdown = {
    inputTokens: 10,
    cachedInputTokens: 2,
    outputTokens: 3,
    reasoningOutputTokens: 1,
    totalTokens: 13,
  };
  const params = {
    threadId: 'thread',
    turnId: 'turn',
    tokenUsage: { total: breakdown, last: breakdown },
  };
  mapper.notification('thread/tokenUsage/updated', { ...params, threadId: 'other' });
  mapper.notification('thread/tokenUsage/updated', { ...params, turnId: 'other' });
  mapper.notification('thread/tokenUsage/updated', {
    ...params,
    tokenUsage: { total: breakdown, last: { ...breakdown, totalTokens: 99 } },
  });
  expect(onContextUsage).not.toHaveBeenCalled();
  mapper.notification('thread/tokenUsage/updated', params);
  expect(onContextUsage).toHaveBeenCalledExactlyOnceWith(params);
  expect(emitted).toHaveBeenCalledWith(
    expect.objectContaining({ type: 'provider_usage', agentContext: 13, sessionTotal: 13 }),
  );
  mapper.notification('turn/completed', {
    threadId: 'thread',
    turn: { id: 'turn', status: 'completed' },
  });
  mapper.notification('thread/tokenUsage/updated', params);
  expect(onContextUsage).toHaveBeenCalledTimes(1);
});

it('fires onResponseUsage per provider response even after the turn finished', () => {
  const emitted = vi.fn();
  const onResponseUsage = vi.fn();
  const mapper = new CodexSessionEvents('app', 'thread', 'model', emitted, { onResponseUsage });
  mapper.notification('turn/started', { threadId: 'thread', turn: { id: 'turn' } });
  const snapshot = (last: Record<string, number>, total: Record<string, number>) => ({
    threadId: 'thread',
    turnId: 'turn',
    tokenUsage: { total, last },
  });
  mapper.notification(
    'thread/tokenUsage/updated',
    snapshot(
      { inputTokens: 40, cachedInputTokens: 15, outputTokens: 12, totalTokens: 52 },
      {
        inputTokens: 100,
        cachedInputTokens: 20,
        outputTokens: 30,
        reasoningOutputTokens: 5,
        totalTokens: 130,
      },
    ),
  );
  expect(onResponseUsage).toHaveBeenCalledTimes(1);
  expect(onResponseUsage.mock.calls[0][0]).toEqual({
    threadId: 'thread',
    turnId: 'turn',
    inputTokens: 40,
    outputTokens: 12,
    cacheReadTokens: 15,
    totalTokens: 130,
  });
  // Malformed updates never fire the recorder.
  mapper.notification('thread/tokenUsage/updated', { threadId: 'thread', turnId: 42 });
  mapper.notification('thread/tokenUsage/updated', {
    threadId: 'thread',
    turnId: 'turn',
    tokenUsage: { last: {} },
  });
  expect(onResponseUsage).toHaveBeenCalledTimes(1);
  mapper.notification('turn/completed', {
    threadId: 'thread',
    turn: { id: 'turn', status: 'completed' },
  });
  mapper.notification(
    'thread/tokenUsage/updated',
    snapshot(
      { inputTokens: 10, cachedInputTokens: 0, outputTokens: 2, totalTokens: 12 },
      {
        inputTokens: 110,
        cachedInputTokens: 20,
        outputTokens: 32,
        reasoningOutputTokens: 5,
        totalTokens: 142,
      },
    ),
  );
  expect(onResponseUsage).toHaveBeenCalledTimes(2);
  expect(onResponseUsage.mock.calls[1][0]).toMatchObject({ totalTokens: 142 });
});

it('records native child-thread usage as log-only without moving this thread gauges', () => {
  const emitted = vi.fn();
  const onResponseUsage = vi.fn();
  const onContextUsage = vi.fn();
  const mapper = new CodexSessionEvents('app', 'thread', 'model', emitted, {
    onResponseUsage,
    onContextUsage,
  });
  mapper.notification('turn/started', { threadId: 'thread', turn: { id: 'turn' } });
  const breakdown = {
    inputTokens: 10,
    cachedInputTokens: 2,
    outputTokens: 3,
    totalTokens: 13,
  };
  mapper.notification('thread/tokenUsage/updated', {
    threadId: 'child-thread',
    turnId: 'child-turn',
    tokenUsage: { total: breakdown, last: breakdown },
  });
  // The child snapshot still reaches the accounting recorder with its thread id.
  expect(onResponseUsage).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ threadId: 'child-thread', turnId: 'child-turn', totalTokens: 13 }),
  );
  // But it never moves this conversation's context gauges or renderer usage.
  expect(onContextUsage).not.toHaveBeenCalled();
  expect(emitted.mock.calls.some(([event]) => event?.type === 'provider_usage')).toBe(false);
});

it('retains file approval expiry through file completion and the terminal notice', () => {
  const events: Record<string, unknown>[] = [];
  const m = new CodexSessionEvents('app', 'thread', 'model', (event) => events.push(event));
  m.notification('turn/started', { threadId: 'thread', turn: { id: 'turn' } });
  m.notification('item/started', {
    threadId: 'thread',
    item: { type: 'fileChange', id: 'file', changes: [] },
  });
  m.recordNativeFailure('file', toolFailure('approval_expired', 'approval', 'not_started'));
  m.notification('item/completed', {
    threadId: 'thread',
    item: { type: 'fileChange', id: 'file', changes: [], status: 'declined' },
  });
  m.notification('turn/completed', {
    threadId: 'thread',
    turn: { id: 'turn', status: 'completed' },
  });
  expect(events.at(-1)).toMatchObject({ tool_failure: { code: 'approval_expired' } });
});

it('preserves an authoritative approval expiry through the terminal recovery notice', () => {
  const events: Record<string, unknown>[] = [];
  const m = new CodexSessionEvents('app', 'thread', 'model', (event) => events.push(event));
  m.notification('turn/started', { threadId: 'thread', turn: { id: 'turn' } });
  m.notification('item/started', {
    threadId: 'thread',
    item: { type: 'commandExecution', id: 'cmd', command: 'offline-test' },
  });
  m.recordNativeFailure('cmd', toolFailure('approval_expired', 'approval', 'not_started'));
  m.notification('item/completed', {
    threadId: 'thread',
    item: { type: 'commandExecution', id: 'cmd', status: 'declined' },
  });
  m.notification('turn/completed', {
    threadId: 'thread',
    turn: { id: 'turn', status: 'completed' },
  });
  expect(events.at(-1)).toMatchObject({
    tool_failure_notice: true,
    tool_failure: { code: 'approval_expired', effectStatus: 'not_started' },
  });
});

it.each(['unknown', 'denied', 'cancelled'] as const)(
  'never clears earlier %s recovery suppression when another tool expires',
  (kind) => {
    const m = new CodexSessionEvents('app', 'thread', 'model', () => {});
    m.notification('turn/started', { threadId: 'thread', turn: { id: 'turn' } });
    m.toolResult(
      'earlier',
      'failure',
      true,
      undefined,
      kind === 'unknown'
        ? undefined
        : toolFailure(
            kind === 'denied' ? 'permission_denied' : 'cancelled',
            'approval',
            'not_started',
          ),
    );
    m.toolResult('success', 'done', false);
    m.toolResult(
      'expiry',
      'expired',
      true,
      undefined,
      toolFailure('approval_expired', 'approval', 'not_started'),
    );
    m.notification('turn/completed', {
      threadId: 'thread',
      turn: { id: 'turn', status: 'completed' },
    });
    expect(m.getUnexplainedFailure()?.code).toBe('approval_expired');
    expect(m.isToolFailureRecoverySuppressed()).toBe(true);
  },
);

it('does not treat buffered text from before a tool failure as a follow-up', () => {
  const events: Record<string, unknown>[] = [];
  const m = new CodexSessionEvents('app', 'thread', 'model', (event) => events.push(event));
  m.notification('turn/started', { threadId: 'thread', turn: { id: 'turn' } });
  const id = m.toolStart('call', 'Bash', { command: 'offline-test' });
  m.notification('item/agentMessage/delta', {
    threadId: 'thread',
    turnId: 'turn',
    itemId: 'before',
    delta: 'Checking the test now.',
  });
  m.toolResult(id, 'fixture failure', true);
  m.notification('turn/completed', {
    threadId: 'thread',
    turn: { id: 'turn', status: 'completed' },
  });
  expect(events.at(-1)).toMatchObject({ type: 'result', tool_failure_notice: true });
});

it('explains declined commands and marks an unexplained final tool failure', () => {
  const events: Record<string, unknown>[] = [];
  const m = new CodexSessionEvents('app', 'thread', 'model', (event) => events.push(event));
  m.notification('turn/started', { threadId: 'thread', turn: { id: 'turn' } });
  m.notification('item/started', {
    threadId: 'thread',
    item: { type: 'commandExecution', id: 'cmd', command: 'offline-test' },
  });
  m.notification('item/completed', {
    threadId: 'thread',
    item: { type: 'commandExecution', id: 'cmd', status: 'declined', aggregatedOutput: '' },
  });
  m.notification('turn/completed', {
    threadId: 'thread',
    turn: { id: 'turn', status: 'completed' },
  });
  const result = events.find((event) => event.type === 'user') as {
    message: { content: { content: string }[] };
  };
  expect(result.message.content[0].content).toMatch(/not approved/i);
  expect(events.at(-1)).toMatchObject({
    type: 'result',
    is_error: false,
    tool_failure_notice: true,
  });
});

it.each(['commandExecution', 'mcpToolCall'] as const)(
  'settles an unfinished %s once when its turn ends',
  (type) => {
    const events: Record<string, unknown>[] = [];
    const m = new CodexSessionEvents('app', 'thread', 'model', (event) => events.push(event));
    m.notification('turn/started', { threadId: 'thread', turn: { id: 'turn' } });
    m.notification('item/started', {
      threadId: 'thread',
      item: { type, id: 'call', command: 'offline-test', server: 'fixture', tool: 'read' },
    });
    m.notification('turn/completed', {
      threadId: 'thread',
      turn: { id: 'turn', status: 'interrupted' },
    });
    m.notification('item/completed', {
      threadId: 'thread',
      item: { type, id: 'call', status: 'completed', exitCode: 0, aggregatedOutput: 'late' },
    });
    const results = events.filter((event) => event.type === 'user') as {
      message: { content: { content: string; is_error: boolean }[] };
    }[];
    expect(results).toHaveLength(1);
    expect(results[0].message.content[0]).toMatchObject({
      is_error: true,
      content: expect.stringMatching(/outcome is unknown/i),
    });
    expect(events.at(-1)).toMatchObject({ type: 'result', tool_failure_notice: true });
  },
);

it.each(['reply', 'successful-tool'] as const)(
  'allows normal continuation after a failed tool with a %s',
  (continuation) => {
    const events: Record<string, unknown>[] = [];
    const m = new CodexSessionEvents('app', 'thread', 'model', (event) => events.push(event));
    m.notification('turn/started', { threadId: 'thread', turn: { id: 'turn' } });
    m.toolResult(m.toolStart('failed', 'Read', {}), 'fixture failure', true);
    if (continuation === 'reply')
      m.notification('item/completed', {
        threadId: 'thread',
        turnId: 'turn',
        item: {
          type: 'agentMessage',
          id: 'reply',
          text: 'The check failed; I can continue with the saved result.',
        },
      });
    else m.toolResult(m.toolStart('next', 'Read', {}), 'fixture success', false);
    m.notification('turn/completed', {
      threadId: 'thread',
      turn: { id: 'turn', status: 'completed' },
    });
    expect(events.at(-1)).not.toHaveProperty('tool_failure_notice');
  },
);

it.each([10, 100, 1000])(
  'does not traverse completed text history when advancing after %i items',
  (count) => {
    const events: Record<string, unknown>[] = [];
    const mapper = new CodexSessionEvents('app', 'provider', 'model', (e) => events.push(e), {
      requireExactTurnIdentity: true,
    });
    for (let i = 0; i < count; i++) {
      mapper.notification('turn/started', { threadId: 'provider', turn: { id: `turn-${i}` } });
      mapper.notification('item/completed', {
        threadId: 'provider',
        turnId: `turn-${i}`,
        item: { type: 'agentMessage', id: `text-${i}`, text: 'finished' },
      });
      mapper.notification('turn/completed', {
        threadId: 'provider',
        turn: { id: `turn-${i}`, status: 'completed' },
      });
    }
    events.length = 0;
    let visitedEntries = 0;
    const iterate = Map.prototype[Symbol.iterator];
    const traversal = vi.spyOn(Map.prototype, Symbol.iterator).mockImplementation(function* (
      this: Map<unknown, unknown>,
    ) {
      for (const entry of iterate.call(this)) {
        visitedEntries++;
        yield entry;
      }
      return undefined;
    });
    try {
      mapper.notification('turn/started', { threadId: 'provider', turn: { id: 'next' } });
      mapper.notification('item/reasoning/summaryTextDelta', {
        threadId: 'provider',
        turnId: 'next',
        itemId: 'reason',
        summaryIndex: 0,
        delta: 'prefix',
      });
      mapper.beginReconnectReplay();
      mapper.notification('item/started', {
        threadId: 'provider',
        turnId: 'next',
        item: { id: 'reason', type: 'reasoning' },
      });
      mapper.notification('item/reasoning/summaryTextDelta', {
        threadId: 'provider',
        turnId: 'next',
        itemId: 'reason',
        summaryIndex: 0,
        delta: 'prefix',
      });
      mapper.toolStart('call', 'Read', {});
      mapper.flush();
      mapper.notification('item/completed', {
        threadId: 'provider',
        turnId: 'turn-0',
        item: { type: 'agentMessage', id: 'text-0', text: 'must not reopen' },
      });
    } finally {
      traversal.mockRestore();
    }
    expect(visitedEntries).toBe(0);
    expect(events.filter((e) => e.type === 'assistant')).toEqual([
      expect.objectContaining({ message: { content: [{ type: 'thinking', thinking: 'prefix' }] } }),
      expect.objectContaining({
        message: { content: [expect.objectContaining({ type: 'tool_use' })] },
      }),
    ]);
    expect(JSON.stringify(events)).not.toContain('must not reopen');
  },
);

it.each([
  ['before', 'after'],
  ['', 'after'],
  ['before', ''],
  ['', ''],
])(
  'preserves authoritative mixed MCP text projection through public extraction (%j, %j)',
  (before, after) => {
    const events: Record<string, unknown>[] = [];
    const mapper = new CodexSessionEvents('app', 'thread', 'model', (event) => events.push(event));
    const data =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
    const result = normalizeMcpToolResult(
      [
        { type: 'text', text: before },
        { type: 'image', mimeType: 'image/png', data },
        { type: 'text', text: after },
      ],
      false,
    );
    mapper.toolResult('call', result.content, result.isError, result.contentItems);
    const blocks = (events[0].message as { content: { content: unknown }[] }).content[0].content;
    expect(extractToolResultText(blocks as never)).toBe(result.content);
    expect(extractToolResultText(blocks as never)).toBe(`${before}\n${after}`);
    expect((blocks as { type: string }[]).map((block) => block.type)).toEqual([
      'text',
      'image',
      'text',
    ]);
    expect(extractToolResultImages(blocks as never)).toEqual([{ data, mediaType: 'image/png' }]);
  },
);

it('projects native image tool results into existing query-loop image blocks', () => {
  const events: Record<string, unknown>[] = [];
  const mapper = new CodexSessionEvents('app', 'thread', 'model', (event) => events.push(event));
  const data =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
  mapper.toolResult('call', 'screen', false, [
    { type: 'inputText', text: 'screen' },
    { type: 'inputImage', imageUrl: `data:image/png;base64,${data}` },
  ]);
  const blocks = (events[0].message as { content: { content: unknown }[] }).content[0].content;
  expect(extractToolResultImages(blocks as never)).toEqual([{ data, mediaType: 'image/png' }]);
});
it.each(['completed', 'failed', 'declined'] as const)(
  'projects native file changes as %s exactly once',
  (status) => {
    const events: Record<string, unknown>[] = [];
    const mapper = new CodexSessionEvents('app', 'provider', 'offline', (e) => events.push(e));
    const item = {
      type: 'fileChange',
      id: 'private-native-patch-id',
      status: 'inProgress',
      changes: [{ path: '/workspace/note.txt', kind: { type: 'add' }, diff: '+hello' }],
    };
    mapper.notification('item/started', { threadId: 'provider', item });
    mapper.notification('item/started', { threadId: 'provider', item });
    expect(events.filter((event) => event.type === 'user')).toHaveLength(0);
    const completed = { threadId: 'provider', item: { ...item, status } };
    mapper.notification('item/completed', completed);
    mapper.notification('item/completed', completed);
    const tool = events.find((event) => event.type === 'assistant')!;
    expect(tool).toMatchObject({
      message: {
        content: [{ type: 'tool_use', name: 'ApplyPatch', input: { changes: item.changes } }],
      },
    });
    expect(events.filter((event) => event.type === 'user')).toEqual([
      expect.objectContaining({
        message: {
          content: [
            expect.objectContaining({
              type: 'tool_result',
              is_error: status !== 'completed',
              content: expect.stringContaining(status === 'completed' ? 'Applied' : status),
            }),
          ],
        },
      }),
    ]);
    expect(JSON.stringify(events)).not.toContain('private-native-patch-id');
  },
);

it('reports an interrupted native file change without claiming it applied', () => {
  const events: Record<string, unknown>[] = [];
  const mapper = new CodexSessionEvents('app', 'provider', 'offline', (e) => events.push(e));
  mapper.notification('item/started', {
    threadId: 'provider',
    item: {
      type: 'fileChange',
      id: 'patch',
      changes: [{ path: '/workspace/note', kind: { type: 'delete' }, diff: '-old' }],
      status: 'inProgress',
    },
  });
  mapper.notification('turn/completed', {
    threadId: 'provider',
    turn: { id: 'turn', status: 'interrupted' },
  });
  expect(events.filter((event) => event.type === 'user')).toEqual([
    expect.objectContaining({
      message: {
        content: [
          expect.objectContaining({
            is_error: true,
            content: 'File change interrupted before completion.',
          }),
        ],
      },
    }),
  ]);
});
it('maps streamed text and completion using application identity and ignores other threads', () => {
  const events: Record<string, unknown>[] = [];
  const mapper = new CodexSessionEvents('app-id', 'provider-id', 'model', (e) => events.push(e));
  mapper.notification('item/agentMessage/delta', {
    threadId: 'other',
    itemId: 'i',
    delta: 'secret',
  });
  mapper.notification('item/agentMessage/delta', {
    threadId: 'provider-id',
    itemId: 'i',
    delta: 'hel',
  });
  mapper.notification('item/agentMessage/delta', {
    threadId: 'provider-id',
    itemId: 'i',
    delta: 'lo',
  });
  mapper.notification('item/completed', {
    threadId: 'provider-id',
    item: { type: 'agentMessage', id: 'i', text: 'hello' },
  });
  mapper.notification('turn/completed', {
    threadId: 'provider-id',
    turn: { id: 't', status: 'completed' },
  });
  expect(events.filter((e) => e.type === 'assistant')).toEqual([
    {
      type: 'assistant',
      session_id: 'app-id',
      parent_tool_use_id: null,
      message: { content: [{ type: 'text', text: 'hello' }] },
    },
  ]);
  expect(events.filter((e) => e.type === 'result')).toEqual([
    { type: 'result', session_id: 'app-id', is_error: false, usage_status: 'unknown' },
  ]);
  expect(JSON.stringify(events)).not.toContain('provider-id');
  expect(JSON.stringify(events)).not.toContain('secret');
  expect(
    events.filter((e) => e.type === 'stream_event').map((e) => (e.event as { type: string }).type),
  ).toEqual([
    'message_start',
    'content_block_start',
    'content_block_delta',
    'content_block_delta',
    'content_block_stop',
  ]);
});
it('handles final-only text, repeated completion, and flushes partial text on interruption', () => {
  const events: Record<string, unknown>[] = [];
  const m = new CodexSessionEvents('app', 'provider', 'model', (e) => events.push(e));
  const final = { threadId: 'provider', item: { id: 'i', type: 'agentMessage', text: 'done' } };
  m.notification('item/completed', final);
  m.notification('item/completed', final);
  expect(events.filter((e) => e.type === 'assistant')).toHaveLength(1);
  m.notification('item/agentMessage/delta', {
    threadId: 'provider',
    itemId: 'next',
    delta: 'partial',
  });
  m.notification('turn/completed', {
    threadId: 'provider',
    turn: { id: 'turn', status: 'interrupted' },
  });
  expect(events.filter((e) => e.type === 'assistant').at(-1)).toMatchObject({
    message: { content: [{ type: 'text', text: 'partial' }] },
  });
});
it('does not certify a valid cached-input snapshot without a terminal total', () => {
  const events: Record<string, unknown>[] = [];
  const mapper = new CodexSessionEvents('app', 'provider', 'model', (event) => events.push(event), {
    freshThread: true,
  });
  mapper.notification('turn/started', { threadId: 'provider', turn: { id: 'turn' } });
  mapper.notification('thread/tokenUsage/updated', {
    threadId: 'provider',
    turnId: 'turn',
    tokenUsage: {
      last: { inputTokens: 100, cachedInputTokens: 70, outputTokens: 20 },
      total: {
        inputTokens: 100,
        cachedInputTokens: 70,
        outputTokens: 20,
        reasoningOutputTokens: 5,
        totalTokens: 120,
      },
    },
  });
  mapper.notification('turn/completed', {
    threadId: 'provider',
    turn: { id: 'turn', status: 'completed' },
  });
  expect(events.at(-1)).toMatchObject({
    type: 'result',
    usage_status: 'unknown',
  });
  expect(events.at(-1)).not.toHaveProperty('usage');
});
it('renders host tool calls and results without putting provider continuation IDs into public events', () => {
  const events: Record<string, unknown>[] = [];
  const m = new CodexSessionEvents('app', 'provider', 'model', (e) => events.push(e));
  const id = m.toolStart('provider-call', 'Read', { file_path: 'note' });
  m.toolResult(id, 'hello', false);
  expect(id).not.toBe('provider-call');
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'stream_event',
      event: expect.objectContaining({
        type: 'content_block_start',
        content_block: { type: 'tool_use', id, name: 'Read', input: {} },
      }),
    }),
  );
  expect(events).toContainEqual({
    type: 'user',
    message: {
      content: [{ type: 'tool_result', tool_use_id: id, content: 'hello', is_error: false }],
    },
    parent_tool_use_id: null,
  });
});

it('renders built-in command execution items as shell tool calls and results', () => {
  const events: Record<string, unknown>[] = [];
  const m = new CodexSessionEvents('app', 'provider', 'model', (event) => events.push(event));
  m.notification('item/started', {
    threadId: 'provider',
    item: {
      type: 'commandExecution',
      id: 'provider-command',
      command: 'pwd',
      cwd: '/sandbox/workspaces/mgmt',
    },
  });
  m.notification('item/completed', {
    threadId: 'provider',
    item: {
      type: 'commandExecution',
      id: 'provider-command',
      status: 'completed',
      aggregatedOutput: '/sandbox/workspaces/mgmt\n',
      exitCode: 0,
    },
  });
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'stream_event',
      event: expect.objectContaining({
        type: 'content_block_start',
        content_block: expect.objectContaining({ type: 'tool_use', name: 'Bash' }),
      }),
    }),
  );
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'user',
      message: { content: [expect.objectContaining({ type: 'tool_result', is_error: false })] },
    }),
  );
  expect(JSON.stringify(events)).not.toContain('provider-command');
});

it('renders sandbox-native MCP and web search items as tool calls and results', () => {
  const events: Record<string, unknown>[] = [];
  const m = new CodexSessionEvents('app', 'provider', 'model', (event) => events.push(event));
  m.notification('item/started', {
    threadId: 'provider',
    item: {
      type: 'mcpToolCall',
      id: 'private-mcp-id',
      server: 'docs',
      tool: 'lookup',
      arguments: { document: 'synthetic' },
    },
  });
  m.notification('item/completed', {
    threadId: 'provider',
    item: {
      type: 'mcpToolCall',
      id: 'private-mcp-id',
      status: 'completed',
      result: { content: [{ type: 'text', text: 'fixture result' }] },
    },
  });
  m.notification('item/started', {
    threadId: 'provider',
    item: { type: 'webSearch', id: 'private-search-id', query: 'synthetic query' },
  });
  m.notification('item/completed', {
    threadId: 'provider',
    item: {
      type: 'webSearch',
      id: 'private-search-id',
      query: 'synthetic query',
      action: { type: 'search', query: 'synthetic query' },
    },
  });

  const serialized = JSON.stringify(events);
  expect(serialized).toContain('mcp__docs__lookup');
  expect(serialized).toContain('WebSearch');
  expect(serialized).toContain('fixture result');
  expect(serialized).toContain('synthetic query');
  expect(serialized).not.toContain('private-mcp-id');
  expect(serialized).not.toContain('private-search-id');
  expect(events.filter((event) => event.type === 'user')).toHaveLength(2);
});

it('renders provider reasoning summaries as thinking without exposing raw reasoning', () => {
  const events: Record<string, unknown>[] = [];
  const m = new CodexSessionEvents('app', 'provider', 'model', (e) => events.push(e));
  m.notification('item/reasoning/textDelta', {
    threadId: 'provider',
    itemId: 'r',
    delta: 'private raw reasoning',
  });
  m.notification('item/reasoning/summaryTextDelta', {
    threadId: 'provider',
    itemId: 'r',
    summaryIndex: 0,
    delta: 'Checking ',
  });
  m.notification('item/reasoning/summaryTextDelta', {
    threadId: 'provider',
    itemId: 'r',
    summaryIndex: 0,
    delta: 'the file',
  });
  m.notification('item/completed', {
    threadId: 'provider',
    item: {
      type: 'reasoning',
      id: 'r',
      summary: ['Checking the file'],
      content: ['private raw reasoning'],
    },
  });
  m.notification('turn/completed', { threadId: 'provider', turn: { id: 't' } });
  expect(events.filter((e) => e.type === 'assistant')).toEqual([
    expect.objectContaining({
      message: { content: [{ type: 'thinking', thinking: 'Checking the file' }] },
    }),
  ]);
  expect(JSON.stringify(events)).not.toContain('private raw reasoning');
});

it('deduplicates only the replayed prefix of an in-progress reasoning item after reconnect', () => {
  const events: Record<string, unknown>[] = [];
  const m = new CodexSessionEvents('app', 'provider', 'model', (event) => events.push(event));
  const started = {
    threadId: 'provider',
    item: { type: 'reasoning', id: 'reasoning-1' },
  };

  m.notification('item/started', started);
  m.notification('item/reasoning/summaryTextDelta', {
    threadId: 'provider',
    itemId: 'reasoning-1',
    summaryIndex: 0,
    delta: 'A',
  });

  m.beginReconnectReplay();
  m.notification('item/started', started);
  m.notification('item/reasoning/summaryTextDelta', {
    threadId: 'provider',
    itemId: 'reasoning-1',
    summaryIndex: 0,
    delta: 'A',
  });
  m.notification('item/reasoning/summaryTextDelta', {
    threadId: 'provider',
    itemId: 'reasoning-1',
    summaryIndex: 0,
    delta: 'A',
  });
  m.notification('item/completed', {
    threadId: 'provider',
    item: { type: 'reasoning', id: 'reasoning-1', summary: ['AA'] },
  });

  expect(events.filter((event) => event.type === 'assistant')).toEqual([
    expect.objectContaining({
      message: { content: [{ type: 'thinking', thinking: 'AA' }] },
    }),
  ]);
  expect(
    events
      .filter((event) => event.type === 'stream_event')
      .map((event) => event.event as { type: string; delta?: { thinking?: string } })
      .filter((event) => event.type === 'content_block_delta')
      .map((event) => event.delta?.thinking),
  ).toEqual(['A', 'A']);
});

it('reconciles a resumed partial public reasoning summary with its completed summary', () => {
  const events: Record<string, unknown>[] = [];
  const m = new CodexSessionEvents('app', 'provider', 'model', (event) => events.push(event));
  const started = {
    threadId: 'provider',
    item: { type: 'reasoning', id: 'reasoning-1' },
  };

  m.notification('item/started', started);
  m.notification('item/reasoning/summaryTextDelta', {
    threadId: 'provider',
    itemId: 'reasoning-1',
    summaryIndex: 0,
    delta: 'Checked ',
  });
  m.beginReconnectReplay();
  m.notification('item/started', started);
  m.notification('item/reasoning/summaryTextDelta', {
    threadId: 'provider',
    itemId: 'reasoning-1',
    summaryIndex: 0,
    delta: 'Checked ',
  });
  m.notification('item/completed', {
    threadId: 'provider',
    item: {
      type: 'reasoning',
      id: 'reasoning-1',
      summary: ['Checked the file'],
      content: ['private raw reasoning'],
    },
  });

  expect(events.filter((event) => event.type === 'assistant')).toEqual([
    expect.objectContaining({
      message: { content: [{ type: 'thinking', thinking: 'Checked the file' }] },
    }),
  ]);
  expect(
    events
      .filter((event) => event.type === 'stream_event')
      .map((event) => event.event as { type: string; delta?: { thinking?: string } })
      .filter((event) => event.type === 'content_block_delta')
      .map((event) => event.delta?.thinking),
  ).toEqual(['Checked ', 'the file']);
  expect(JSON.stringify(events)).not.toContain('private raw reasoning');
});

it('renders only actual Codex compaction lifecycle events as an explicit status', () => {
  const events: Record<string, unknown>[] = [];
  const m = new CodexSessionEvents('app', 'provider', 'model', (event) => events.push(event));
  m.notification('thread/compacted', { threadId: 'provider', compactionId: 'thread-compact' });
  m.notification('item/started', {
    threadId: 'provider',
    item: { type: 'contextCompaction', id: 'item-compact' },
  });
  m.notification('item/completed', {
    threadId: 'provider',
    item: { type: 'contextCompaction', id: 'item-compact' },
  });

  expect(events.filter((event) => event.type === 'system')).toEqual([
    {
      type: 'system',
      subtype: 'status',
      session_id: 'app',
      status: 'Context compacted',
      compact_result: 'success',
      compaction_id: 'thread-compact',
    },
    {
      type: 'system',
      subtype: 'status',
      session_id: 'app',
      status: 'compacting',
      compaction_id: 'item-compact',
    },
    {
      type: 'system',
      subtype: 'status',
      session_id: 'app',
      status: 'Context compacted',
      compact_result: 'success',
      compaction_id: 'item-compact',
    },
  ]);
});

it('deduplicates an immediately replayed anonymous compaction without hiding a later one', () => {
  const events: Record<string, unknown>[] = [];
  const m = new CodexSessionEvents('app', 'provider', 'model', (event) => events.push(event));
  const compacted = { threadId: 'provider' };

  m.notification('thread/compacted', compacted);
  m.notification('thread/compacted', compacted);
  m.notification('thread/tokenUsage/updated', { threadId: 'provider', tokenUsage: {} });
  m.notification('thread/compacted', compacted);

  expect(events.filter((event) => event.type === 'system')).toHaveLength(2);
});

it('does not duplicate a completed reasoning block when a resumed transport replays it', () => {
  const events: Record<string, unknown>[] = [];
  const m = new CodexSessionEvents('app', 'provider', 'model', (event) => events.push(event));
  const summary = {
    threadId: 'provider',
    item: { type: 'reasoning', id: 'reasoning-1', summary: ['Checked the file'] },
  };
  m.notification('item/completed', summary);
  m.notification('item/reasoning/summaryTextDelta', {
    threadId: 'provider',
    itemId: 'reasoning-1',
    summaryIndex: 0,
    delta: 'Checked the file',
  });
  m.notification('item/completed', summary);

  expect(events.filter((event) => event.type === 'assistant')).toHaveLength(1);
  expect(events.filter((event) => event.type === 'stream_event')).toHaveLength(4);
});

it('drops late item events after a result and accepts them after the next turn starts', () => {
  const events: Record<string, unknown>[] = [];
  const m = new CodexSessionEvents('app', 'provider', 'model', (event) => events.push(event));
  m.notification('turn/completed', {
    threadId: 'provider',
    turn: { id: 'first', status: 'completed' },
  });
  const afterResult = events.length;
  m.notification('item/reasoning/summaryTextDelta', {
    threadId: 'provider',
    itemId: 'late',
    summaryIndex: 0,
    delta: 'too late',
  });
  m.notification('item/started', {
    threadId: 'provider',
    item: {
      type: 'commandExecution',
      id: 'late-command',
      command: 'must-not-render',
    },
  });
  m.notification('item/completed', {
    threadId: 'provider',
    item: {
      type: 'commandExecution',
      id: 'late-command',
      status: 'completed',
      aggregatedOutput: 'must-not-render',
      exitCode: 0,
    },
  });
  expect(events).toHaveLength(afterResult);
  m.notification('turn/started', { threadId: 'provider', turn: { id: 'second' } });
  m.notification('item/reasoning/summaryTextDelta', {
    threadId: 'provider',
    itemId: 'current',
    summaryIndex: 0,
    delta: 'current summary',
  });
  expect(events.length).toBeGreaterThan(afterResult);
  expect(JSON.stringify(events)).not.toContain('too late');
  expect(JSON.stringify(events)).not.toContain('must-not-render');
  expect(JSON.stringify(events)).toContain('current summary');
});

it('leaves native usage unknown when a cumulative update precedes completion and final usage is late', () => {
  const events: Record<string, unknown>[] = [];
  const mapper = new CodexSessionEvents('app', 'provider', 'model', (event) => events.push(event), {
    freshThread: true,
  });
  mapper.notification('turn/started', { threadId: 'provider', turn: { id: 'turn' } });
  const tokenUsage = (inputTokens: number, outputTokens: number) => ({
    last: { inputTokens: 5, cachedInputTokens: 0, outputTokens: 2 },
    total: {
      inputTokens,
      cachedInputTokens: 0,
      outputTokens,
      reasoningOutputTokens: 0,
      totalTokens: inputTokens + outputTokens,
    },
  });
  mapper.notification('thread/tokenUsage/updated', {
    threadId: 'provider',
    turnId: 'turn',
    tokenUsage: tokenUsage(100, 20),
  });
  mapper.notification('thread/tokenUsage/updated', {
    threadId: 'other',
    turnId: 'turn',
    tokenUsage: tokenUsage(9000, 9000),
  });
  mapper.notification('thread/tokenUsage/updated', {
    threadId: 'provider',
    turnId: 'turn',
    tokenUsage: tokenUsage(200, 40),
  });
  mapper.notification('turn/completed', {
    threadId: 'provider',
    turn: { id: 'turn', status: 'completed' },
  });
  expect(events.at(-1)).toMatchObject({
    usage_status: 'unknown',
  });
  expect(events.at(-1)).not.toHaveProperty('usage');
  mapper.notification('thread/tokenUsage/updated', {
    threadId: 'provider',
    turnId: 'turn',
    tokenUsage: tokenUsage(210, 42),
  });
  mapper.notification('turn/started', { threadId: 'provider', turn: { id: 'next' } });
  mapper.notification('thread/tokenUsage/updated', {
    threadId: 'provider',
    turnId: 'next',
    tokenUsage: tokenUsage(300, 60),
  });
  mapper.notification('turn/completed', {
    threadId: 'provider',
    turn: { id: 'next', status: 'completed' },
  });
  expect(events.at(-1)).toMatchObject({ usage_status: 'unknown' });
  expect(events.at(-1)).not.toHaveProperty('usage');
});

function measuredUsage(input = 12000, output = 300) {
  return {
    inputTokens: input,
    cachedInputTokens: 4000,
    cacheWriteInputTokens: 0,
    outputTokens: output,
    reasoningOutputTokens: 100,
    totalTokens: input + output,
  };
}
it('forwards native observed usage, including late updates, without certifying turn billing', () => {
  const events: Record<string, unknown>[] = [];
  const mapper = new CodexSessionEvents('app', 'provider', 'model', (e) => events.push(e));
  mapper.notification('turn/started', { threadId: 'provider', turn: { id: 'turn' } });
  const snapshot = {
    threadId: 'provider',
    turnId: 'turn',
    tokenUsage: {
      last: measuredUsage(),
      total: measuredUsage(24000, 600),
      modelContextWindow: 128000,
    },
  };
  mapper.notification('thread/tokenUsage/updated', snapshot);
  expect(events.at(-1)).toMatchObject({
    type: 'provider_usage',
    agentContext: 12300,
    contextCeiling: 128000,
    sessionTotal: 24600,
    sessionTotalStatus: 'observed',
  });
  mapper.notification('turn/completed', {
    threadId: 'provider',
    turn: { id: 'turn', status: 'completed' },
  });
  expect(events.at(-1)).toMatchObject({ type: 'result', usage_status: 'unknown' });
  expect(events.at(-1)).not.toHaveProperty('usage');
  mapper.notification('thread/tokenUsage/updated', snapshot);
  expect(events.at(-1)?.type).toBe('provider_usage');
  expect(
    events
      .filter((e) => e.type === 'provider_usage')
      .every((e) => !('threadId' in e) && !('turnId' in e)),
  ).toBe(true);
});
it('preserves measured context when the provider does not report its ceiling', () => {
  const events: Record<string, unknown>[] = [];
  const mapper = new CodexSessionEvents('app', 'provider', 'model', (e) => events.push(e));
  mapper.notification('thread/tokenUsage/updated', {
    threadId: 'provider',
    turnId: 'turn',
    tokenUsage: {
      last: measuredUsage(),
      total: measuredUsage(),
      modelContextWindow: null,
    },
  });
  expect(events.at(-1)).toMatchObject({
    type: 'provider_usage',
    agentContext: 12300,
    contextCeiling: 0,
  });
});
it('ignores malformed and foreign usage snapshots', () => {
  const events: Record<string, unknown>[] = [];
  const mapper = new CodexSessionEvents('app', 'provider', 'model', (e) => events.push(e));
  for (const threadId of ['provider', 'other']) {
    mapper.notification('thread/tokenUsage/updated', {
      threadId,
      turnId: 'turn',
      tokenUsage: {
        last: measuredUsage(),
        total: threadId === 'provider' ? { ...measuredUsage(), totalTokens: -1 } : measuredUsage(),
        modelContextWindow: 128000,
      },
    });
  }
  expect(events).toEqual([]);
});

it('ignores a previous turn usage update after a new turn starts', () => {
  const events: Record<string, unknown>[] = [];
  const mapper = new CodexSessionEvents('app', 'provider', 'model', (e) => events.push(e));
  mapper.notification('turn/started', { threadId: 'provider', turn: { id: 'new' } });
  mapper.notification('thread/tokenUsage/updated', {
    threadId: 'provider',
    turnId: 'old',
    tokenUsage: {
      last: measuredUsage(),
      total: measuredUsage(),
      modelContextWindow: 128000,
    },
  });
  expect(events.filter((e) => e.type === 'provider_usage')).toEqual([]);
});

it.each([undefined, 0, -1, Infinity, 'not reported'])(
  'keeps measured native usage when capacity is unavailable: %s',
  (modelContextWindow) => {
    const events: Record<string, unknown>[] = [];
    const mapper = new CodexSessionEvents('app', 'provider', 'new-model', (e) => events.push(e));
    mapper.notification('thread/tokenUsage/updated', {
      threadId: 'provider',
      turnId: 'turn',
      tokenUsage: { last: measuredUsage(), total: measuredUsage(), modelContextWindow },
    });
    expect(events.at(-1)).toMatchObject({
      type: 'provider_usage',
      agentContext: 12300,
      sessionTotal: 12300,
      contextCeiling: 0,
      model: 'new-model',
    });
  },
);
it('keeps compaction in progress until the native item completes', () => {
  const events: Record<string, unknown>[] = [];
  const mapper = new CodexSessionEvents('app', 'provider', 'model', (event) => events.push(event));
  mapper.notification('item/started', {
    threadId: 'provider',
    item: { type: 'contextCompaction', id: 'c' },
  });
  expect(events.at(-1)).toMatchObject({ status: 'compacting' });
  expect(events.at(-1)?.compact_result).toBeUndefined();
  mapper.notification('item/completed', {
    threadId: 'provider',
    item: { type: 'contextCompaction', id: 'c' },
  });
  expect(events.at(-1)).toMatchObject({ compact_result: 'success' });
});

it.each([
  [
    { type: 'search', queries: ['first query', 'second query'] },
    'WebSearch',
    { search_term: 'first query; second query' },
  ],
  [
    { type: 'openPage', url: 'https://example.com/docs' },
    'WebFetch',
    { url: 'https://example.com/docs' },
  ],
  [
    { type: 'findInPage', url: 'https://example.com/docs', pattern: 'policy' },
    'WebFetch',
    { url: 'https://example.com/docs', pattern: 'policy' },
  ],
])('shows native search action %j with its actual target', (action, name, input) => {
  const events: Record<string, unknown>[] = [];
  const mapper = new CodexSessionEvents('app', 'provider', 'model', (event) => events.push(event));
  mapper.notification('item/started', {
    threadId: 'provider',
    item: { type: 'webSearch', id: 'native', action },
  });
  mapper.notification('item/completed', {
    threadId: 'provider',
    item: { type: 'webSearch', id: 'native', action },
  });
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'assistant',
      message: { content: [expect.objectContaining({ type: 'tool_use', name, input })] },
    }),
  );
  expect(events.filter((event) => event.type === 'user')).toHaveLength(1);
});
