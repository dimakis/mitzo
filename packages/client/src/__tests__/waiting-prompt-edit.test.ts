import { expect, it } from 'vitest';
import type { FinishedMessage } from '@mitzo/protocol';
import { INITIAL_MESSAGES_STATE, messagesReducer } from '../slices/messages.js';
import type { MessagesAction, MessagesState } from '../slices/messages.js';
import { mergeLiveWithDurable } from '../store.js';
import { parseServerMessage } from '../protocol-parser.js';

const apply = (state: MessagesState, ...actions: MessagesAction[]) =>
  actions.reduce(messagesReducer, state);
const waiting = () =>
  apply(
    INITIAL_MESSAGES_STATE,
    {
      type: 'USER_MESSAGE_RECEIVED',
      messageId: 'next',
      text: 'Run the checks',
      images: ['kept'],
      startedSeq: 4,
    },
    { type: 'COMMAND_STATE', messageId: 'next', commandState: 'queued', behindTurn: true, seq: 5 },
  );
const next = (state: MessagesState) => state.messages.find((row) => row.messageId === 'next')!;
const text = (message: FinishedMessage) => message.blocks[0]?.content;
const edited = (seq: number, content: string): MessagesAction => ({
  type: 'COMMAND_EDITED',
  messageId: 'next',
  text: content,
  seq,
});

it('applies an edit made on another device, live, and changes nothing else', () => {
  const { messagesActions } = parseServerMessage(
    {
      type: 'ordinary_command_edited',
      sessionId: 'chat',
      messageId: 'next',
      text: 'Run the tests',
      seq: 8,
    } as never,
    { currentSessionId: 'chat' },
    { onSessionAssigned: () => {}, onSessionExpired: () => {} },
    'chat',
  );
  const before = waiting();
  const after = next(apply(before, ...messagesActions));
  expect(text(after)).toBe('Run the tests');
  expect(after).toEqual({
    ...next(before),
    editedSeq: 8,
    blocks: [{ ...next(before).blocks[0], content: 'Run the tests' }],
  });
});

it('keeps the latest edit when a reconnect replays an older one', () => {
  const state = apply(waiting(), edited(9, 'Latest'), edited(8, 'Older'));
  expect(next(state)).toMatchObject({ editedSeq: 9 });
  expect(text(next(state))).toBe('Latest');
});

it('takes a newer edit from a history read, and never goes back to an older wording', () => {
  const original = next(waiting());
  const first = next(apply(waiting(), edited(8, 'First edit')));
  const second = next(apply(waiting(), edited(9, 'Second edit')));
  expect(text(mergeLiveWithDurable(original, first))).toBe('First edit');
  expect(text(mergeLiveWithDurable(first, second))).toBe('Second edit');
  expect(text(mergeLiveWithDurable(second, first))).toBe('Second edit');
  expect(text(mergeLiveWithDurable(second, original))).toBe('Second edit');
});

it('restores a missed edit when the page reads its history again', () => {
  const missed = next(apply(waiting(), edited(8, 'Edited while away')));
  const state = apply(waiting(), { type: 'RESTORE', messages: [missed] });
  expect(text(next(state))).toBe('Edited while away');
});
