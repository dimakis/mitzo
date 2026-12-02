import type { Session } from '../types/chat';

export interface ContextUsageReading {
  used: number;
  /** Smallest valid reported capacity, or null when no current limit is known. */
  ceiling: number | null;
  percentage: number | null;
}

/** One reading of a session's context use; null when usage was never observed. */
export function readContextUsage(
  usage: Session['contextUsage'] | undefined,
  now = Date.now(),
): ContextUsageReading | null {
  const used = usage?.used;
  if (used == null || !Number.isSafeInteger(used) || used <= 0) return null;
  const limits = usage?.limits;
  const capacities = [limits?.contextWindow, limits?.inputTokenLimit].filter(
    (value): value is number =>
      typeof value === 'number' && Number.isSafeInteger(value) && value > 0,
  );
  const valid =
    limits &&
    limits.source !== 'unknown' &&
    !limits.stale &&
    (limits.expiresAt == null || limits.expiresAt > now) &&
    capacities.length > 0;
  const ceiling = valid ? Math.min(...capacities) : null;
  return {
    used,
    ceiling,
    percentage: ceiling ? Math.min(100, Math.round((used / ceiling) * 100)) : null,
  };
}
