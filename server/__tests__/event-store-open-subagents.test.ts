import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventStore } from '../event-store.js';

// Settlement ends exactly the built-in sub-agents one execution started and
// never ended; transcript replay needs each one's parent block and message.

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function store() {
  const root = mkdtempSync(join(tmpdir(), 'open-subagents-'));
  const events = new EventStore(join(root, 'events.db'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  cleanups.push(() => events.close());
  events.upsertSession({ sessionId: 's' });
  return events;
}
const start = (tool: string, extra: Record<string, unknown> = {}) => ({
  type: 'subagent_start',
  v: 2,
  parentBlockId: `block-${tool}`,
  parentToolId: tool,
  subagentMessageId: `child-${tool}`,
  ...extra,
});

it('lists only the exact execution’s started sub-agents without any recorded end', () => {
  const events = store();
  // An earlier execution's open child is not the current execution's.
  const earlier = events.beginExecution('s', undefined, 'earlier', 'fingerprint-earlier');
  events.append('s', 'subagent_start', start('toolu_earlier'));
  events.interruptExecution(earlier.token, 'interrupted');

  const { token } = events.beginExecution('s', undefined, 'current', 'fingerprint-current');
  events.append('s', 'subagent_start', start('toolu_open', { messageId: 'parent-message' }));
  events.append('s', 'subagent_start', start('toolu_done'));
  events.append('s', 'subagent_end', { parentToolId: 'toolu_done', status: 'completed' });
  events.append('s', 'subagent_start', start('toolu_unavailable'));
  events.append('s', 'subagent_end', { parentToolId: 'toolu_unavailable', status: 'unavailable' });
  events.append('s', 'subagent_start', start('toolu_cancelled'));
  events.append('s', 'subagent_cancelled', { parentToolId: 'toolu_cancelled' });
  // Payloads without a replay identity cannot be ended for display and are skipped.
  events.append('s', 'subagent_start', { parentToolId: 'toolu_partial' });
  events.append('s', 'subagent_start', start('toolu_no_child', { subagentMessageId: undefined }));

  expect(events.getOpenSubagents(token)).toEqual([
    {
      parentToolId: 'toolu_open',
      parentBlockId: 'block-toolu_open',
      subagentMessageId: 'child-toolu_open',
      messageId: 'parent-message',
    },
  ]);
});

it('is undefined when the execution’s start is not retained', () => {
  const events = store();
  expect(
    events.getOpenSubagents({ sessionId: 's', executionId: 'unknown', generation: 1 }),
  ).toBeUndefined();
});
