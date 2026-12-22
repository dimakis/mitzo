import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventStore } from '../event-store.js';

// Operator reactions admit only agent messages: a message_start of that chat.
let root: string;
let events: EventStore;
afterEach(() => {
  events.close();
  rmSync(root, { recursive: true, force: true });
});

it('recognises an agent message of its own conversation only', () => {
  root = mkdtempSync(join(tmpdir(), 'assistant-message-'));
  events = new EventStore(join(root, 'events.db'));
  events.upsertSession({ sessionId: 's' });
  events.upsertSession({ sessionId: 'other' });
  events.append('s', 'message_start', { type: 'message_start', v: 2, messageId: 'agent-1' });
  events.append('s', 'user_message', { type: 'user_message', messageId: 'user-1', text: 'hi' });
  expect(events.hasAssistantMessage('s', 'agent-1')).toBe(true);
  expect(events.hasAssistantMessage('s', 'user-1')).toBe(false);
  expect(events.hasAssistantMessage('other', 'agent-1')).toBe(false);
  expect(events.hasAssistantMessage('s', 'missing')).toBe(false);
});
