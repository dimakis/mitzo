import { afterEach, expect, it, vi } from 'vitest';
import * as protocol from '@mitzo/protocol';
import type { StoredEvent } from '@mitzo/protocol';
import {
  reconstructMessages,
  replayEventsToMessages,
  replayEventsToTranscript,
} from '../conversation-transcript.js';

// Pure projection must remain usable without constructing chat runtimes or stores.
vi.mock('../chat.js', () => {
  throw new Error('Transcript projection imported chat runtime');
});
afterEach(() => vi.restoreAllMocks());

it('parses legacy SDK blocks once while attaching a later tool result', () => {
  const parse = vi.spyOn(protocol, 'parseContentBlocks');
  const result = reconstructMessages([
    {
      type: 'assistant',
      message: {
        id: 'assistant',
        content: [
          { type: 'tool_use', id: 'read', name: 'Read', input: { file_path: '/workspace/file' } },
        ],
      },
    },
    {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'read', content: 'found' }] },
    },
  ]);
  expect(parse).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject([
    { messageId: 'assistant', blocks: [{ toolResult: 'found', toolError: false }] },
  ]);
});

function history(turns: number): StoredEvent[] {
  const events: StoredEvent[] = [];
  const add = (type: string, payload: Record<string, unknown>) =>
    events.push({
      type,
      payload,
      seq: events.length + 1,
      sessionId: 'session',
      createdAt: events.length,
    });
  for (let i = 0; i < turns; i++) {
    const messageId = `message-${i}`;
    add('message_start', { messageId });
    add('block_start', { messageId, blockId: 'b0', blockType: 'tool_use' });
    add('block_end', { messageId, blockId: 'b0', blockType: 'tool_use', toolId: `tool-${i}` });
    add('message_end', { messageId });
    add('session_end', {});
    add('session_end', {});
  }
  return events;
}

for (const [name, project] of [
  ['history', replayEventsToMessages],
  ['reconnect', (events: StoredEvent[]) => replayEventsToTranscript(events).messages],
] as const) {
  it(`${name} uses tagged child evidence in partial history without guessing legacy ownership`, () => {
    const events: StoredEvent[] = [];
    const add = (type: string, payload: Record<string, unknown>) =>
      events.push({
        type,
        payload,
        seq: events.length + 1,
        sessionId: 'session',
        createdAt: events.length,
      });
    add('subagent_start', {
      parentBlockId: 'b0',
      messageId: 'missing-A',
      subagentMessageId: 'child-A',
    });
    add('message_start', { messageId: 'B' });
    add('block_start', { messageId: 'B', blockId: 'b0', blockType: 'tool_use' });
    add('block_end', { messageId: 'B', blockId: 'b0', blockType: 'tool_use', toolId: 'tool-B' });
    add('subagent_start', { parentBlockId: 'b0', subagentMessageId: 'ambiguous' });
    add('subagent_block_start', { parentBlockId: 'b0', blockId: 'child-block', blockType: 'text' });
    add('subagent_block_delta', {
      parentBlockId: 'b0',
      blockId: 'child-block',
      delta: 'wrong owner',
    });
    add('subagent_end', { parentBlockId: 'b0', status: 'failed' });
    add('message_end', { messageId: 'B' });
    expect(project(events).find((m) => m.messageId === 'B')?.blocks[0].subagent).toBeUndefined();
  });

  it(`${name} refuses ambiguous legacy child events while preserving explicit ownership`, () => {
    const events: StoredEvent[] = [];
    const add = (type: string, payload: Record<string, unknown>) =>
      events.push({
        type,
        payload,
        seq: events.length + 1,
        sessionId: 'session',
        createdAt: events.length,
      });
    const parent = (messageId: string) => {
      add('message_start', { messageId });
      add('block_start', { messageId, blockId: 'b0', blockType: 'tool_use' });
      add('block_end', { messageId, blockId: 'b0', blockType: 'tool_use', toolId: messageId });
    };
    const child = (text: string, messageId?: string) => {
      const owner = { parentBlockId: 'b0', ...(messageId ? { messageId } : {}) };
      add('subagent_start', { ...owner, subagentMessageId: `child-${text}` });
      add('subagent_block_start', { ...owner, blockId: text, blockType: 'text' });
      add('subagent_block_delta', { ...owner, blockId: text, delta: text });
    };
    parent('A');
    child('A output');
    // Duplicate parent evidence must preserve the earlier child's ownership.
    add('block_start', { messageId: 'A', blockId: 'b0', blockType: 'tool_use' });
    add('subagent_block_delta', { parentBlockId: 'b0', blockId: 'A output', delta: ' retained' });
    add('message_end', { messageId: 'A' });
    parent('B');
    child('ambiguous');
    add('subagent_end', { parentBlockId: 'b0', status: 'cancelled' });
    child('B output', 'B');
    add('subagent_end', { parentBlockId: 'b0', messageId: 'B', status: 'completed' });
    add('subagent_end', { parentBlockId: 'b0', messageId: 'A', status: 'failed' });
    add('message_end', { messageId: 'B' });
    const messages = project(events);
    expect(messages.find((m) => m.messageId === 'A')?.blocks[0].subagent).toMatchObject({
      status: 'failed',
      blocks: [expect.objectContaining({ content: 'A output retained' })],
    });
    expect(messages.find((m) => m.messageId === 'B')?.blocks[0].subagent).toMatchObject({
      status: 'completed',
      blocks: [expect.objectContaining({ content: 'B output' })],
    });
    expect(JSON.stringify(messages)).not.toContain('ambiguous');
  });

  it.each([1, 10, 100])(`${name} visits each terminal message once across %i turns`, (turns) => {
    const events = history(turns);
    const original = structuredClone(events);
    const interrupt = vi.spyOn(protocol, 'interruptUnansweredToolBlocks');
    const messages = project(events);
    expect(interrupt).toHaveBeenCalledTimes(turns);
    expect(messages).toHaveLength(turns);
    expect(messages.every((m) => m.blocks[0].toolInterrupted)).toBe(true);
    expect(events).toEqual(original);
  });

  it(`${name} preserves delayed results and does not terminalize the next unfinished turn`, () => {
    const events = history(10);
    const add = (type: string, payload: Record<string, unknown>) =>
      events.push({
        type,
        payload,
        seq: events.length + 1,
        sessionId: 'session',
        createdAt: events.length,
      });
    add('tool_result', { messageId: 'message-0', toolId: 'tool-0', result: '', isError: false });
    add('message_start', { messageId: 'active' });
    add('block_start', { messageId: 'active', blockId: 'b0', blockType: 'tool_use' });
    add('block_end', { messageId: 'active', blockId: 'b0', blockType: 'tool_use', toolId: 'next' });
    const messages = project(events);
    expect(messages[0].blocks[0]).toMatchObject({ toolResult: '', toolError: false });
    expect(messages[0].blocks[0]).not.toHaveProperty('toolInterrupted');
    expect(replayEventsToTranscript(events).current?.blocks[0]).not.toHaveProperty(
      'toolInterrupted',
    );
    if (name === 'history')
      expect(messages.at(-1)?.blocks[0]).not.toHaveProperty('toolInterrupted');
  });
}

it('restores legacy ordinary messages whose millisecond ids collided, keeping tool results and commands', () => {
  // Pre-#1373 query loops minted ordinary ids from Date.now(); parallel tool
  // calls emitted in one millisecond were stored under one messageId.
  const events: StoredEvent[] = [];
  const add = (type: string, payload: Record<string, unknown>) =>
    events.push({ type, payload, seq: events.length + 1, sessionId: 's', createdAt: 1 });
  // As stored: one reply source for the colliding id, recorded before the first copy.
  add('ordinary_reply_source', { version: 2, commandId: 'command', messageId: 'msg-1' });
  for (const [blockId, toolId] of [
    ['b2', 'first'],
    ['b3', 'second'],
  ]) {
    add('message_start', { messageId: 'msg-1' });
    add('block_start', { messageId: 'msg-1', blockId, blockType: 'tool_use', toolName: 'Read' });
    add('block_end', { messageId: 'msg-1', blockId, blockType: 'tool_use', toolId, input: '{}' });
    add('message_end', { messageId: 'msg-1' });
  }
  add('tool_result', { messageId: 'msg-1', toolId: 'first', result: 'one' });
  add('tool_result', { messageId: 'msg-1', toolId: 'second', result: 'two' });
  const { messages } = replayEventsToTranscript(events);
  const assistants = messages.filter((message) => message.role === 'assistant');
  expect(assistants.map((message) => message.messageId)).toEqual(['msg-1', 'msg-1~6']);
  expect(assistants.map((message) => message.blocks[0]?.toolResult)).toEqual(['one', 'two']);
  // Attribution matches the stored id, so a renamed copy keeps its command.
  expect(assistants.map((message) => message.replyToMessageId)).toEqual(['command', 'command']);
});

it('restores history around an attributed result whose call was never recorded', () => {
  // Claude CLI non-streaming fallback: the reply never streamed, so only its
  // result was stored, stamped with the still-active streamed message.
  const events: StoredEvent[] = [];
  const add = (type: string, payload: Record<string, unknown>) =>
    events.push({ type, payload, seq: events.length + 1, sessionId: 's', createdAt: 1 });
  add('message_start', { messageId: 'streamed' });
  add('block_start', { messageId: 'streamed', blockId: 'b0', blockType: 'text' });
  add('block_delta', { messageId: 'streamed', blockId: 'b0', blockType: 'text', delta: 'before' });
  add('block_end', { messageId: 'streamed', blockId: 'b0', blockType: 'text' });
  add('tool_result', { messageId: 'streamed', toolId: 'unstreamed', result: 'orphan' });
  add('message_end', { messageId: 'streamed' });
  add('message_start', { messageId: 'later' });
  add('block_start', { messageId: 'later', blockId: 'b0', blockType: 'text' });
  add('block_delta', { messageId: 'later', blockId: 'b0', blockType: 'text', delta: 'after' });
  add('block_end', { messageId: 'later', blockId: 'b0', blockType: 'text' });
  add('message_end', { messageId: 'later' });
  const { messages } = replayEventsToTranscript(events);
  expect(messages.map((message) => [message.messageId, message.blocks[0]?.content])).toEqual([
    ['streamed', 'before'],
    ['later', 'after'],
  ]);
  expect(JSON.stringify(messages)).not.toContain('orphan');
  expect(events).toHaveLength(11);
});

it('still refuses an attributed result for a call recorded under another message', () => {
  const events: StoredEvent[] = [];
  const add = (type: string, payload: Record<string, unknown>) =>
    events.push({ type, payload, seq: events.length + 1, sessionId: 's', createdAt: 1 });
  add('message_start', { messageId: 'owner' });
  add('block_start', {
    messageId: 'owner',
    blockId: 'b0',
    blockType: 'tool_use',
    toolName: 'Bash',
  });
  add('block_end', { messageId: 'owner', blockId: 'b0', blockType: 'tool_use', toolId: 'tool' });
  add('message_end', { messageId: 'owner' });
  // Not the active message, so the legacy delayed-result repair does not apply.
  add('tool_result', { messageId: 'other', toolId: 'tool', result: 'mismatch' });
  expect(() => replayEventsToTranscript(events)).toThrow(
    'Unmatched attributed tool result in stored transcript',
  );
});

it('still refuses a duplicate identity within one Symposium seat', () => {
  const provenance = { seatId: 'seat', membershipGeneration: 1 };
  const events: StoredEvent[] = [];
  const add = (type: string, payload: Record<string, unknown>) =>
    events.push({
      type,
      payload,
      seq: events.length + 1,
      sessionId: 's',
      createdAt: 1,
      seatId: 'seat',
      symposiumProvenance: provenance as never,
    });
  for (const blockId of ['b1', 'b2']) {
    add('message_start', { messageId: 'seat-msg' });
    add('block_start', { messageId: 'seat-msg', blockId, blockType: 'text' });
    add('block_end', { messageId: 'seat-msg', blockId, blockType: 'text' });
    add('message_end', { messageId: 'seat-msg' });
  }
  expect(() => replayEventsToTranscript(events)).toThrow(/Ambiguous|Symposium/);
});
it.each([
  ['with a stored running state', true],
  ['when only its reply proves it started (owner restarted)', false],
])(
  'ends a queued Claude prompt at its turn end %s instead of leaving it queued or running',
  (_case, running) => {
    const events: StoredEvent[] = [];
    const add = (type: string, payload: Record<string, unknown>) =>
      events.push({ type, payload, seq: events.length + 1, sessionId: 's', createdAt: 1 });
    add('user_message', { v: 2, type: 'user_message', messageId: 'queued-prompt', text: 'Next' });
    add('ordinary_command_state', { messageId: 'queued-prompt', commandState: 'queued' });
    if (running)
      add('ordinary_command_state', { messageId: 'queued-prompt', commandState: 'running' });
    add('ordinary_reply_source', { version: 2, commandId: 'queued-prompt', messageId: 'reply' });
    add('message_start', { messageId: 'reply' });
    add('message_end', { messageId: 'reply' });
    add('session_end', {});
    const state = () =>
      replayEventsToMessages(events).find((message) => message.messageId === 'queued-prompt')
        ?.commandState;
    expect(state()).toBe('ended');
    // A durable final state, when recorded, is kept as is.
    add('ordinary_command_state', { messageId: 'queued-prompt', commandState: 'completed' });
    expect(state()).toBe('completed');
  },
);
it.each([
  ['running state', 'ordinary_command_state', { messageId: 'waited', commandState: 'running' }],
  ['reply', 'ordinary_reply_source', { version: 1, messageId: 'waited-1', commandId: 'waited' }],
])('places a prompt that waited where its turn started, known from its %s', (_, type, payload) => {
  const events: StoredEvent[] = [];
  const add = (type: string, payload: Record<string, unknown>) =>
    events.push({ type, payload, seq: events.length + 1, sessionId: 's', createdAt: 1 });
  const answer = (messageId: string) => {
    add('message_start', { messageId });
    add('block_start', { messageId, blockId: messageId, blockType: 'text' });
    add('block_delta', { messageId, blockId: messageId, blockType: 'text', delta: messageId });
    add('block_end', { messageId, blockId: messageId, blockType: 'text' });
    add('message_end', { messageId });
  };
  add('user_message', { v: 2, type: 'user_message', messageId: 'first', text: 'First' });
  answer('first-1');
  add('user_message', { v: 2, type: 'user_message', messageId: 'waited', text: 'Next' });
  add('ordinary_command_state', {
    messageId: 'waited',
    commandState: 'queued',
    behindTurn: true,
  });
  answer('first-2');
  add(type, payload);
  const runningSeq = events.length;
  answer('waited-1');
  const { messages } = replayEventsToTranscript(events);
  expect(messages.map((message) => message.messageId)).toEqual([
    'first',
    'first-1',
    'first-2',
    'waited',
    'waited-1',
  ]);
  expect(messages.find((message) => message.messageId === 'waited')?.startedSeq).toBe(runningSeq);
});
it('tells a prompt queued behind a turn from an ordinary send that passes through the queue', () => {
  const at = (seq: number, type: string, payload: Record<string, unknown>): StoredEvent => ({
    type,
    payload,
    seq,
    sessionId: 's',
    createdAt: 1,
  });
  const read = (evidence: object) =>
    replayEventsToTranscript([
      at(1, 'user_message', { v: 2, type: 'user_message', messageId: 'sent', text: 'Sent' }),
      at(2, 'ordinary_command_state', { messageId: 'sent', commandState: 'queued', ...evidence }),
    ]).messages[0];
  expect(read({ behindTurn: true })).toMatchObject({
    commandState: 'queued',
    queuedBehindTurn: true,
  });
  expect(read({})).toMatchObject({ commandState: 'queued' });
  expect(read({})).not.toHaveProperty('queuedBehindTurn');
});
