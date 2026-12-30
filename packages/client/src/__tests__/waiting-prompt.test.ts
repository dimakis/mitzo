import { expect, it } from 'vitest';
import { isWaitingPrompt } from '@mitzo/protocol';
import { messagesReducer, INITIAL_MESSAGES_STATE } from '../slices/messages.js';
import { mergeLiveWithDurable } from '../store.js';
import { parseServerMessage } from '../protocol-parser.js';
import type { MessagesAction, MessagesState } from '../slices/messages.js';

const apply = (state: MessagesState, ...actions: MessagesAction[]) =>
  actions.reduce(messagesReducer, state);
const row = (state: MessagesState, id: string) =>
  state.messages.find((message) => message.messageId === id)!;
const running = () =>
  apply(
    INITIAL_MESSAGES_STATE,
    { type: 'USER_MESSAGE_RECEIVED', messageId: 'first', text: 'First', startedSeq: 1 },
    { type: 'COMMAND_STATE', messageId: 'first', commandState: 'running', seq: 2 },
    { type: 'SESSION_STATE_CHANGED', state: 'running' },
    { type: 'MESSAGE_START', messageId: 'answer-1', startedSeq: 3 },
  );

it('treats a prompt sent during a turn as waiting from the first render until its turn starts', () => {
  let state = apply(running(), {
    type: 'USER_SEND',
    queueHandoff: true,
    clientMsgId: 'next',
    text: 'Next',
  });
  expect(isWaitingPrompt(row(state, 'next'))).toBe(true);
  // The delivery receipt and the server's durable state keep it waiting.
  state = apply(
    state,
    { type: 'USER_MESSAGE_RECEIVED', messageId: 'next', text: 'Next', startedSeq: 4 },
    { type: 'COMMAND_STATE', messageId: 'next', commandState: 'queued' },
    {
      type: 'COMMAND_STATE',
      messageId: 'next',
      commandState: 'queued',
      behindTurn: true,
      seq: 5,
    },
  );
  expect(isWaitingPrompt(row(state, 'next'))).toBe(true);
  state = apply(
    state,
    { type: 'MESSAGE_START', messageId: 'answer-2', startedSeq: 6 },
    { type: 'COMMAND_STATE', messageId: 'next', commandState: 'running', seq: 7 },
    { type: 'MESSAGE_START', messageId: 'answer-3', startedSeq: 8 },
  );
  expect(isWaitingPrompt(row(state, 'next'))).toBe(false);
  // It enters the transcript where its turn started, after the earlier answers.
  expect(state.messages.map((message) => message.messageId)).toEqual([
    'first',
    'answer-1',
    'answer-2',
    'next',
  ]);
  // A re-delivered user_message does not move it back.
  state = apply(state, {
    type: 'USER_MESSAGE_RECEIVED',
    messageId: 'next',
    text: 'Next',
    startedSeq: 4,
  });
  expect(row(state, 'next').startedSeq).toBe(7);
});

it('never treats an ordinary send to an idle chat as waiting, including on Codex', () => {
  const state = apply(
    INITIAL_MESSAGES_STATE,
    { type: 'USER_SEND', queueHandoff: true, clientMsgId: 'only', text: 'Only' },
    { type: 'USER_MESSAGE_RECEIVED', messageId: 'only', text: 'Only', startedSeq: 1 },
    // Codex records "queued" for every command, even one that starts at once.
    { type: 'COMMAND_STATE', messageId: 'only', commandState: 'queued', seq: 2 },
  );
  expect(isWaitingPrompt(row(state, 'only'))).toBe(false);
});

it('never treats an idle Codex send as waiting on a device that did not send it', () => {
  const state = apply(
    INITIAL_MESSAGES_STATE,
    { type: 'USER_MESSAGE_RECEIVED', messageId: 'only', text: 'Only', startedSeq: 1 },
    { type: 'COMMAND_STATE', messageId: 'only', commandState: 'queued', seq: 2 },
  );
  expect(isWaitingPrompt(row(state, 'only'))).toBe(false);
});

it('never treats an interrupting send, which skips the queue, as waiting', () => {
  const state = apply(running(), { type: 'USER_SEND', clientMsgId: 'now', text: 'Stop, do this' });
  expect(isWaitingPrompt(row(state, 'now'))).toBe(false);
});

it.each(['running state', 'reply'])('places a started prompt the same on its %s', (evidence) => {
  const state = apply(
    running(),
    { type: 'USER_MESSAGE_RECEIVED', messageId: 'next', text: 'Next', startedSeq: 4 },
    {
      type: 'COMMAND_STATE',
      messageId: 'next',
      commandState: 'queued',
      behindTurn: true,
      seq: 5,
    },
    { type: 'MESSAGE_START', messageId: 'answer-2', startedSeq: 6 },
    { type: 'MESSAGE_START', messageId: 'answer-3', startedSeq: 7 },
    evidence === 'reply'
      ? { type: 'REPLY_SOURCE', messageId: 'answer-3', replyToMessageId: 'next', seq: 8 }
      : { type: 'COMMAND_STATE', messageId: 'next', commandState: 'running', seq: 8 },
  );
  expect(isWaitingPrompt(row(state, 'next'))).toBe(false);
  expect(row(state, 'next')).toMatchObject({ commandState: 'running', startedSeq: 8 });
  expect(state.messages.at(-1)?.messageId).toBe('next');
});

it('reads the server evidence and the reply position from the wire', () => {
  const callbacks = { onSessionAssigned: () => {}, onSessionExpired: () => {} };
  const actions = (message: Record<string, unknown>) =>
    parseServerMessage(message as never, { currentSessionId: 'chat' }, callbacks, 'chat')
      .messagesActions;
  expect(
    actions({
      type: 'ordinary_command_state',
      messageId: 'next',
      commandState: 'queued',
      behindTurn: true,
      seq: 5,
    }),
  ).toContainEqual({
    type: 'COMMAND_STATE',
    messageId: 'next',
    commandState: 'queued',
    behindTurn: true,
    seq: 5,
  });
  expect(
    actions({
      type: 'ordinary_reply_source',
      messageId: 'answer',
      replyToMessageId: 'next',
      seq: 8,
    }),
  ).toContainEqual({
    type: 'REPLY_SOURCE',
    messageId: 'answer',
    replyToMessageId: 'next',
    seq: 8,
  });
});

it('recognises a waiting prompt after a reload or on a second device, but not automated or steering rows', () => {
  const waiting = {
    messageId: 'next',
    role: 'user' as const,
    commandState: 'queued' as const,
    queuedBehindTurn: true,
  };
  expect(isWaitingPrompt(waiting)).toBe(true);
  expect(isWaitingPrompt({ ...waiting, queuedBehindTurn: undefined })).toBe(false);
  expect(isWaitingPrompt({ ...waiting, messageId: 'session-prompt:timer' })).toBe(false);
  expect(isWaitingPrompt({ ...waiting, messageId: 'agent-message:peer' })).toBe(false);
  expect(isWaitingPrompt({ ...waiting, steersMessageId: 'first' })).toBe(false);
  expect(isWaitingPrompt({ ...waiting, commandState: 'cancelled' })).toBe(false);
});

it('keeps a started prompt in place when a snapshot read before its start arrives late', () => {
  const snapshot = {
    messageId: 'next',
    role: 'user' as const,
    blocks: [],
    startedSeq: 4,
    commandState: 'queued' as const,
    commandStateSeq: 5,
  };
  // A snapshot also brings the server's evidence to a row that lacks it.
  expect(mergeLiveWithDurable(snapshot, { ...snapshot, queuedBehindTurn: true })).toMatchObject({
    queuedBehindTurn: true,
  });
  const live = { ...snapshot, startedSeq: 7, commandState: 'running' as const, commandStateSeq: 7 };
  expect(mergeLiveWithDurable(live, snapshot)).toMatchObject({
    startedSeq: 7,
    commandState: 'running',
  });
  expect(mergeLiveWithDurable(snapshot, live)).toMatchObject({
    startedSeq: 7,
    commandState: 'running',
  });
});
