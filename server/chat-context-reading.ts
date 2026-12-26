import { readContextUsage, type ChatContextReading, type SessionMeta } from '@mitzo/protocol';
import type { EventStore } from './event-store.js';
import { sessionListMetadata } from './session-list-metadata.js';
import { compactionLifecycle, splitCompactionIds } from './compaction-history.js';

/** The bounded compaction read: enough for any real chat, never a full scan. */
export const CHAT_COMPACTION_READ_LIMIT = 512;

export type ChatContextEvents = Pick<
  EventStore,
  'getSession' | 'getLatestEvent' | 'getEventsOfType' | 'getSessionRuntimeBinding'
>;

type ChatCompactions = Pick<
  ChatContextReading,
  'compactions' | 'compactionsTruncated' | 'lastCompactedAt'
>;

/**
 * Completed compactions from at most CHAT_COMPACTION_READ_LIMIT lifecycle
 * events, by the compaction history's own rules (`compactionLifecycle`,
 * `splitCompactionIds`). Only the Claude SDK query loop records compactions, so
 * for other runtimes the count is null (not reported) unless compaction events
 * exist. Throws when the store or a stored runtime binding cannot be read;
 * callers degrade and log.
 */
export function readChatCompactions(events: ChatContextEvents, chatId: string): ChatCompactions {
  const read = readChatCompactionsSince(events, chatId);
  return {
    compactions: read.compactions,
    compactionsTruncated: read.compactionsTruncated,
    lastCompactedAt: read.lastCompactedAt,
  };
}

/**
 * `readChatCompactions` plus `compactionsSince`: those completed at or after
 * `since` (a worker generation's start). Events are read newest first, so the
 * count is exact whenever that generation's compactions fit the bounded read.
 */
export function readChatCompactionsSince(
  events: ChatContextEvents,
  chatId: string,
  since?: number,
): ChatCompactions & { compactionsSince: number | null } {
  const lifecycle = events.getEventsOfType(
    chatId,
    'context_compaction',
    CHAT_COMPACTION_READ_LIMIT + 1,
  );
  const observable =
    lifecycle.length > 0 ||
    events.getSessionRuntimeBinding(chatId)?.harness.implementation === 'claude-sdk';
  const completed = new Set<string>();
  const recent = new Set<string>();
  let lastCompactedAt: number | null = null;
  const bounded = lifecycle.slice(0, CHAT_COMPACTION_READ_LIMIT);
  const joined = splitCompactionIds([...bounded].reverse());
  for (const event of bounded) {
    const valid = compactionLifecycle(event);
    // The second report of a compaction already counted under its first id.
    if (valid?.phase !== 'completed' || joined.has(valid.id)) continue;
    completed.add(valid.id);
    if (since !== undefined && event.createdAt >= since) recent.add(valid.id);
    lastCompactedAt = Math.max(lastCompactedAt ?? 0, event.createdAt);
  }
  return {
    compactions: observable ? completed.size : null,
    compactionsTruncated: lifecycle.length > CHAT_COMPACTION_READ_LIMIT,
    lastCompactedAt,
    compactionsSince: observable && since !== undefined ? recent.size : null,
  };
}

function contextUsage(events: ChatContextEvents, meta: SessionMeta) {
  return sessionListMetadata(meta, events.getLatestEvent(meta.sessionId, 'token_update'))
    .contextUsage;
}

/**
 * A chat's context use and completed compactions, from indexed metadata reads
 * (the latest `token_update` and bounded `context_compaction` events). Never
 * reads the transcript. Null when the chat does not exist.
 */
export function readChatContext(
  events: ChatContextEvents,
  chatId: string,
  now = Date.now(),
): ChatContextReading | null {
  const meta = events.getSession(chatId);
  if (!meta) return null;
  const reading = readContextUsage(contextUsage(events, meta), now);
  return {
    percent: reading?.percentage ?? null,
    fraction: reading?.fraction ?? null,
    ...readChatCompactions(events, chatId),
  };
}

/** `readChatContext` plus the compactions completed since `since` (one read). */
export function readChatContextSince(
  events: ChatContextEvents,
  chatId: string,
  since: number | undefined,
  now = Date.now(),
): (ChatContextReading & { compactionsSince: number | null }) | null {
  const meta = events.getSession(chatId);
  if (!meta) return null;
  const reading = readContextUsage(contextUsage(events, meta), now);
  return {
    percent: reading?.percentage ?? null,
    fraction: reading?.fraction ?? null,
    ...readChatCompactionsSince(events, chatId, since),
  };
}

/**
 * The `GET /api/sessions/:id/context` body. The meter (`contextUsage`) never
 * depends on the compaction read: if that read fails, the failure is reported
 * through `report`, `compactions` is null and `compactionsError` names it.
 */
export function sessionContextResponse(
  events: ChatContextEvents,
  meta: SessionMeta,
  report: (error: unknown) => void,
): {
  sessionId: string;
  contextUsage: ReturnType<typeof contextUsage> | null;
  compactionsError?: 'chat_context_unavailable';
} & ChatCompactions {
  const usage = contextUsage(events, meta) ?? null;
  try {
    return {
      sessionId: meta.sessionId,
      contextUsage: usage,
      ...readChatCompactions(events, meta.sessionId),
    };
  } catch (error) {
    report(error);
    return {
      sessionId: meta.sessionId,
      contextUsage: usage,
      compactions: null,
      compactionsTruncated: false,
      lastCompactedAt: null,
      compactionsError: 'chat_context_unavailable',
    };
  }
}
