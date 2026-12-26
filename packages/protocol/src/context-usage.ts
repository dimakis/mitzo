import type { ModelTokenLimits } from './token-limits.js';
import type { SessionContextUsage } from './types.js';

export interface ContextUsageReading {
  used: number;
  /** What the chat can hold: the runtime's compaction point when it reports
   * one, else the smallest valid model limit; null when none is known. */
  ceiling: number | null;
  percentage: number | null;
  /** used / ceiling (0..1, unrounded), null when no current limit is known. */
  fraction: number | null;
}

/**
 * A chat's context use and compaction history, read without its transcript.
 * One reading serves the meters, seat rotation, the Workers ledger's live
 * state and AgentCommunication `list`, so they all show the same numbers.
 */
export interface ChatContextReading {
  /** Rounded percent of the current limit, as the meters show; null when unknown. */
  percent: number | null;
  /** used / limit (0..1, unrounded); null when unknown. */
  fraction: number | null;
  /** Completed context compactions in this chat; null when the runtime does
   * not report them (Codex), never 0 by guess. */
  compactions: number | null;
  /** The count stopped at the bounded read (more compactions happened). */
  compactionsTruncated: boolean;
  /** When the latest completed compaction was recorded. */
  lastCompactedAt: number | null;
}

/**
 * The one limit every context percentage is measured against: the smallest of
 * the runtime's own compaction point and the model's limits. 100% therefore
 * means "compacts now", and a 65% rotation rule fires before the runtime does.
 * Null when no current limit is known.
 */
export function effectiveContextLimit(
  limits: ModelTokenLimits | null | undefined,
  now = Date.now(),
): number | null {
  if (
    !limits ||
    limits.source === 'unknown' ||
    limits.stale ||
    (limits.expiresAt != null && limits.expiresAt <= now)
  )
    return null;
  const capacities = [
    limits.autoCompactThreshold,
    limits.contextWindow,
    limits.inputTokenLimit,
  ].filter(
    (value): value is number =>
      typeof value === 'number' && Number.isSafeInteger(value) && value > 0,
  );
  return capacities.length ? Math.min(...capacities) : null;
}

/**
 * One reading of a session's context use; null when usage was never observed.
 * Shared by the UI meters and the seat's rotation trigger, so both agree.
 */
export function readContextUsage(
  usage: SessionContextUsage | null | undefined,
  now = Date.now(),
): ContextUsageReading | null {
  const used = usage?.used;
  if (used == null || !Number.isSafeInteger(used) || used <= 0) return null;
  const ceiling = effectiveContextLimit(usage?.limits, now);
  return {
    used,
    ceiling,
    percentage: ceiling ? Math.min(100, Math.round((used / ceiling) * 100)) : null,
    fraction: ceiling ? Math.min(1, used / ceiling) : null,
  };
}
