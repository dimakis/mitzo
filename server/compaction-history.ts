import type { ContextCompaction, StoredEvent } from '@mitzo/protocol';
const count = (value: unknown) =>
  Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null;
type Usage = NonNullable<ContextCompaction['usageBefore']>;

function usageObservation(
  event: StoredEvent,
): { usage: Usage; fresh: boolean; turn: number | null } | null {
  const value = event.payload;
  const tokens = count(value.agentContext);
  if (tokens === null || tokens === 0) return null;
  const limits = value.tokenLimits as Record<string, unknown> | null | undefined;
  const checkedAt = count(limits?.checkedAt);
  // Runtime capacity is timestamped alongside fresh native usage. Lifecycle echoes
  // retain that timestamp; neither their arrival time nor a smaller number proves freshness.
  const fresh =
    limits?.source === 'runtime' &&
    limits.stale === false &&
    checkedAt !== null &&
    checkedAt <= event.createdAt;
  return {
    usage: {
      tokens,
      observedAt: fresh ? checkedAt : event.createdAt,
      model: typeof limits?.model === 'string' ? limits.model : null,
      contextCeiling: count(value.contextCeiling) || null,
    },
    fresh,
    turn: count(value.turnIndex),
  };
}

const COMPACTION_PHASES: ReadonlySet<string> = new Set([
  'compacting',
  'completed',
  'failed',
  'interrupted',
  'unknown',
] satisfies ContextCompaction['phase'][]);

/**
 * A valid compaction lifecycle event: a string id and a known phase, or null.
 * The one rule shared by the compaction history and the compaction count
 * (`readChatContext`), so they never disagree.
 */
export function compactionLifecycle(
  event: Pick<StoredEvent, 'type' | 'payload'>,
): { id: string; phase: ContextCompaction['phase'] } | null {
  const { id, phase } = event.payload;
  if (event.type !== 'context_compaction' || typeof id !== 'string') return null;
  return typeof phase === 'string' && COMPACTION_PHASES.has(phase)
    ? { id, phase: phase as ContextCompaction['phase'] }
    : null;
}

/** Longest gap between the two reports of one compaction (observed: 2 ms). */
const SPLIT_COMPACTION_GAP_MS = 60_000;

/**
 * Claude reports one compaction twice: status `success`, then a
 * `compact_boundary` with its token counts. Until 26 Dec 2026 the query loop
 * stored the second report under a new id, so chats hold pairs that are one
 * compaction. Maps each such second id to the first: a completion carrying
 * token counts directly after a completion without them. Runtimes that report
 * once (or, like Codex, without counts) never match.
 */
export function splitCompactionIds(oldestFirst: StoredEvent[]): Map<string, string> {
  const joined = new Map<string, string>();
  let previous: { id: string; at: number; session: string } | null = null;
  for (const event of oldestFirst) {
    const lifecycle = compactionLifecycle(event);
    if (!lifecycle) continue;
    const counted = count(event.payload.beforeTokens) !== null;
    if (
      previous &&
      lifecycle.phase === 'completed' &&
      counted &&
      lifecycle.id !== previous.id &&
      event.sessionId === previous.session &&
      event.createdAt - previous.at <= SPLIT_COMPACTION_GAP_MS
    )
      joined.set(lifecycle.id, previous.id);
    previous =
      lifecycle.phase === 'completed' && !counted
        ? { id: lifecycle.id, at: event.createdAt, session: event.sessionId }
        : null;
  }
  return joined;
}

/** Lifecycle timestamps remain separate from nearby usage observations. */
export function projectCompactions(events: StoredEvent[]): ContextCompaction[] {
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  const joined = splitCompactionIds(ordered);
  const records = new Map<string, ContextCompaction>();
  const latest = new Map<string, ReturnType<typeof usageObservation>>();
  const awaitingUsage = new Map<string, ContextCompaction>();
  for (const event of ordered) {
    const value = event.payload;
    if (event.type === 'token_update') {
      const observation = usageObservation(event);
      if (!observation) continue;
      latest.set(event.sessionId, observation);
      const pending = awaitingUsage.get(event.sessionId);
      if (
        pending &&
        observation.fresh &&
        pending.endedAt != null &&
        observation.usage.observedAt > pending.endedAt
      ) {
        // The first fresh reading either belongs to this turn/model or closes
        // the observation window. Never match a reused index after a later turn.
        awaitingUsage.delete(event.sessionId);
        if (
          pending.turnIndex !== null &&
          pending.turnIndex === observation.turn &&
          (!pending.usageBefore?.model || pending.usageBefore.model === observation.usage.model)
        ) {
          pending.usageAfter = observation.usage;
        }
      }
      continue;
    }
    const reported = compactionLifecycle(event);
    if (!reported) continue;
    const lifecycle = { ...reported, id: joined.get(reported.id) ?? reported.id };
    const previous = records.get(lifecycle.id);
    const starting = lifecycle.phase === 'compacting';
    const observation = starting ? latest.get(event.sessionId) : null;
    const turnIndex = previous?.turnIndex ?? count(value.turnIndex);
    const record: ContextCompaction = {
      id: lifecycle.id,
      seq: previous?.seq ?? event.seq,
      observedAt: event.createdAt,
      startedAt: previous?.startedAt ?? (starting ? event.createdAt : null),
      endedAt: starting ? null : (previous?.endedAt ?? event.createdAt),
      phase: lifecycle.phase,
      afterMessageId:
        previous?.afterMessageId ??
        (typeof value.afterMessageId === 'string' ? value.afterMessageId : null),
      turnIndex,
      beforeTokens: count(value.beforeTokens) ?? previous?.beforeTokens ?? null,
      afterTokens: count(value.afterTokens) ?? previous?.afterTokens ?? null,
      usageBefore:
        previous?.usageBefore ??
        (observation && (turnIndex === null || observation.turn === turnIndex)
          ? observation.usage
          : null),
      usageAfter: previous?.usageAfter ?? null,
      condensedRange: null,
      summary: typeof value.summary === 'string' ? value.summary : (previous?.summary ?? null),
      retainedProviderMessageIds: Array.isArray(value.retainedProviderMessageIds)
        ? value.retainedProviderMessageIds.filter((id): id is string => typeof id === 'string')
        : (previous?.retainedProviderMessageIds ?? []),
    };
    records.set(lifecycle.id, record);
    awaitingUsage.delete(event.sessionId);
    // A bounded usage tail starting after completion cannot prove which reading was first.
    if (record.phase === 'completed' && !record.usageAfter && latest.has(event.sessionId))
      awaitingUsage.set(event.sessionId, record);
  }
  return [...records.values()].sort((a, b) => a.seq - b.seq);
}

/** Two bounded metadata reads; never load a conversation's text or tool history. */
export function readCompactionHistory(
  store: { getEventsOfType(sessionId: string, type: string, limit: number): StoredEvent[] },
  sessionId: string,
) {
  const lifecycle = store.getEventsOfType(sessionId, 'context_compaction', 513);
  const usage = lifecycle.length ? store.getEventsOfType(sessionId, 'token_update', 1024) : [];
  return {
    records: projectCompactions([...lifecycle.slice(0, 512), ...usage]),
    truncated: lifecycle.length > 512,
  };
}
