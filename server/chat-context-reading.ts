import { readContextUsage, type ChatContextReading } from '@mitzo/protocol';
import type { EventStore } from './event-store.js';
import { sessionListMetadata } from './session-list-metadata.js';

/** The bounded compaction read: enough for any real chat, never a full scan. */
export const CHAT_COMPACTION_READ_LIMIT = 512;

export type ChatContextEvents = Pick<
  EventStore,
  'getSession' | 'getLatestEvent' | 'getEventsOfType' | 'getSessionRuntimeBinding'
>;

/**
 * A chat's context use and completed compactions, from two indexed metadata
 * reads (the latest `token_update` and bounded `context_compaction` events).
 * Never reads the transcript. Null when the chat does not exist.
 *
 * Only the Claude SDK query loop records compactions. For other runtimes the
 * count is null (not reported) unless compaction events exist.
 */
export function readChatContext(
  events: ChatContextEvents,
  chatId: string,
  now = Date.now(),
): ChatContextReading | null {
  const meta = events.getSession(chatId);
  if (!meta) return null;
  const usage = sessionListMetadata(meta, events.getLatestEvent(chatId, 'token_update'));
  const reading = readContextUsage(usage.contextUsage, now);
  const lifecycle = events.getEventsOfType(
    chatId,
    'context_compaction',
    CHAT_COMPACTION_READ_LIMIT + 1,
  );
  const observable =
    lifecycle.length > 0 ||
    events.getSessionRuntimeBinding(chatId)?.harness.implementation === 'claude-sdk';
  const completed = new Set<string>();
  let lastCompactedAt: number | null = null;
  for (const event of lifecycle.slice(0, CHAT_COMPACTION_READ_LIMIT)) {
    const phase = event.payload.phase;
    // Events recorded before lifecycle phases existed are completed compactions.
    if (phase !== 'completed' && phase !== undefined) continue;
    completed.add(typeof event.payload.id === 'string' ? event.payload.id : `seq:${event.seq}`);
    lastCompactedAt = Math.max(lastCompactedAt ?? 0, event.createdAt);
  }
  return {
    percent: reading?.percentage ?? null,
    fraction: reading?.fraction ?? null,
    compactions: observable ? completed.size : null,
    compactionsTruncated: lifecycle.length > CHAT_COMPACTION_READ_LIMIT,
    lastCompactedAt,
  };
}
