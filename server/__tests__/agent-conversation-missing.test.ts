import { afterEach, expect, it } from 'vitest';
import { AsyncQueue } from '../async-queue.js';
import { EventStore } from '../event-store.js';
import {
  isMissingAgentConversation,
  missingAgentConversationNotice,
} from '../agent-conversation-missing.js';

const stores: EventStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

it('recognizes Claude Code’s missing-conversation report in every form it arrives', () => {
  const text = 'No conversation found with session ID: 6a1d6226-9bca-4d5f-9e5d-c3b30d3edd8d';
  expect(isMissingAgentConversation(text)).toBe(true);
  expect(isMissingAgentConversation(['other', text])).toBe(true);
  // Thrown by the SDK when the CLI exits with stderr, possibly wrapped.
  expect(isMissingAgentConversation(Error('Query failed', { cause: Error(text) }))).toBe(true);
  expect(isMissingAgentConversation('Conversation not loaded')).toBe(false);
  expect(isMissingAgentConversation(['Something else failed'])).toBe(false);
  expect(isMissingAgentConversation(undefined)).toBe(false);
});

it('names the failure with a stable code and the safe next action', () => {
  expect(missingAgentConversationNotice('chat')).toMatchObject({
    type: 'error',
    v: 2,
    sessionId: 'chat',
    code: 'agent_conversation_missing',
    error: expect.stringMatching(
      /not answered and nothing ran\. Send it again to continue in a fresh Claude conversation/,
    ),
  });
});

it('keeps a reset pending until a fresh agent conversation starts, then reopens on a new loss', () => {
  const store = new EventStore(':memory:');
  stores.push(store);
  expect(store.hasPendingAgentConversationReset('chat')).toBe(false);
  store.recordMissingAgentConversation('chat', 7);
  expect(store.hasPendingAgentConversationReset('chat')).toBe(true);
  store.completeAgentConversationReset('chat');
  expect(store.hasPendingAgentConversationReset('chat')).toBe(false);
  // The fresh conversation can be lost again (for example, another early crash).
  store.recordMissingAgentConversation('chat');
  expect(store.hasPendingAgentConversationReset('chat')).toBe(true);
  expect(store.hasPendingAgentConversationReset('other-chat')).toBe(false);
});

it('reports a closed input queue so a caller never loses a message to it', () => {
  const queue = new AsyncQueue<string>();
  expect(queue.isClosed).toBe(false);
  queue.close();
  expect(queue.isClosed).toBe(true);
});
