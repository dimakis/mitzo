import { expect, it } from 'vitest';
import { ReplyProjectionRetry } from '../collaboration-reply-projection-retry.js';

const source = (messageId: string, collaborationId = 'group') => ({
  collaborationId,
  deliveryId: 'delivery',
  sessionId: 'session',
  commandId: 'command',
  messageId,
});

it('backs off exponentially up to a cap and abandons after the attempt bound', () => {
  const clock = { now: 0 };
  const retry = new ReplyProjectionRetry({
    maxAttempts: 4,
    baseDelayMs: 1_000,
    maxDelayMs: 3_000,
    now: () => clock.now,
  });
  const id = source('m');
  const outcomes = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    expect(retry.due(id)).toBe(true);
    outcomes.push(retry.failed(id, attempt === 2 ? 'reply_conflict' : 'snapshot_changed'));
    expect(retry.due(id)).toBe(false);
    clock.now += 10_000;
  }
  expect(outcomes).toEqual([
    { state: 'retry', attempts: 1, retryInMs: 1_000, first: true, codeChanged: false },
    { state: 'retry', attempts: 2, retryInMs: 2_000, first: false, codeChanged: false },
    { state: 'retry', attempts: 3, retryInMs: 3_000, first: false, codeChanged: true },
    { state: 'abandoned', attempts: 4 },
  ]);
  clock.now += 1e9;
  expect(retry.due(id)).toBe(false);
  expect(retry.abandoned('group', 16)).toEqual([
    { ...id, code: 'snapshot_changed', attempts: 4, abandoned: true },
  ]);
  expect(retry.abandoned('other', 16)).toEqual([]);
});

it('clears a source on success and bounds retained sources', () => {
  const retry = new ReplyProjectionRetry({ maxAttempts: 1, maxEntries: 3, now: () => 0 });
  retry.failed(source('ok'), 'snapshot_changed');
  retry.succeeded(source('ok'));
  expect(retry.due(source('ok'))).toBe(true);
  for (let i = 0; i < 10; i++) retry.failed(source(`m${i}`), 'snapshot_changed');
  expect(retry.abandoned('group', 16).map((f) => f.messageId)).toEqual(['m7', 'm8', 'm9']);
  expect(retry.abandoned('group', 2)).toHaveLength(2);
});
