import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { EventStore } from '../event-store.js';
import { createNeedsYouChatProgress } from '../needs-you-chat-progress.js';

let dir: string;
let store: EventStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'needs-you-chat-progress-'));
  store = new EventStore(join(dir, 'events.db'));
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

it('calls a chat gone only when archived or fully deleted, and reports its latest prompt', () => {
  const progress = createNeedsYouChatProgress(store);
  store.upsertSession({ sessionId: 'live' });
  expect(progress('live')).toEqual({ gone: false, lastMessageAt: null });
  store.append('live', 'user_message', { messageId: 'u1', text: 'continue' });
  const at = store
    .getSessionEvents('live')
    .find((event) => event.type === 'user_message')!.createdAt;
  expect(progress('live')).toEqual({ gone: false, lastMessageAt: at });

  store.upsertSession({ sessionId: 'archived' });
  store.hideSession('archived');
  expect(progress('archived')).toEqual({ gone: true });

  // No session row and no events: deleted.
  expect(progress('deleted')).toEqual({ gone: true });
  // No session row but events remain (metadata kept elsewhere): not gone.
  store.append('orphan-events', 'message_start', { messageId: 'm1' });
  expect(progress('orphan-events')).toEqual({ gone: false, lastMessageAt: null });
});
