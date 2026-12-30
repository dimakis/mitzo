import type { StoredEvent } from './event-store.js';

export interface SessionEventSource {
  getSessionEventCursor(sessionId: string): number;
  getSessionEventsInRange(
    sessionId: string,
    afterSeq: number,
    throughSeq: number,
    limit: number,
  ): StoredEvent[];
}

interface Options {
  /** Rows decoded per event-loop turn. */
  chunk?: number;
  /** Retained rows across all sessions; a larger session is read but not kept. */
  maxEvents?: number;
  maxSessions?: number;
  /** Release a session not read for this long (the server is long-lived). */
  idleMs?: number;
  yieldTurn?: () => Promise<void>;
  now?: () => number;
}

interface Entry {
  through: number;
  events: StoredEvent[];
  memo: Map<string, unknown>;
  usedAt: number;
}

/** Recent projections kept per session: the open view and one reconnect cursor. */
const MAX_MEMOS = 2;

/**
 * Session events are append-only with increasing global sequence numbers, so a
 * retained prefix is extended with only its new rows. Reads decode bounded
 * chunks and yield between them, so a long history never holds the event loop
 * for the whole read. Derived projections are memoized against the exact
 * prefix they were computed from and dropped whenever that prefix grows.
 * Rewording a waiting prompt is the one edit to a stored row. It also appends
 * `ordinary_command_edited`, which projections apply over a retained old row.
 */
export function createSessionEventCache(source: SessionEventSource, options: Options = {}) {
  const chunk = options.chunk ?? 4000;
  const maxEvents = options.maxEvents ?? 250_000;
  const maxSessions = options.maxSessions ?? 4;
  const idleMs = options.idleMs ?? 10 * 60_000;
  const now = options.now ?? Date.now;
  const yieldTurn = options.yieldTurn ?? (() => new Promise<void>((done) => setImmediate(done)));
  const entries = new Map<string, Entry>();
  const pending = new Map<string, Promise<Entry>>();

  // Retention is a convenience for repeated opens and reconnects, never a
  // reason to hold memory: idle sessions are released by an unreferenced sweep.
  let sweep: ReturnType<typeof setInterval> | undefined;
  const expireIdle = () => {
    const cutoff = now() - idleMs;
    for (const [sessionId, entry] of entries) if (entry.usedAt < cutoff) entries.delete(sessionId);
    if (!entries.size && sweep) {
      clearInterval(sweep);
      sweep = undefined;
    }
  };
  const scheduleSweep = () => {
    if (sweep || !entries.size) return;
    sweep = setInterval(expireIdle, Math.max(1000, Math.min(idleMs, 60_000)));
    sweep.unref?.();
  };

  const retained = () => [...entries.values()].reduce((sum, entry) => sum + entry.events.length, 0);
  const evict = (keep: string) => {
    for (const [sessionId] of entries) {
      if (entries.size <= maxSessions && retained() <= maxEvents) break;
      if (sessionId !== keep) entries.delete(sessionId);
    }
    const kept = entries.get(keep);
    if (kept && kept.events.length > maxEvents) entries.delete(keep);
  };

  const extend = async (sessionId: string): Promise<Entry> => {
    const head = source.getSessionEventCursor(sessionId);
    let entry = entries.get(sessionId);
    // A shorter durable history means the prefix was removed or replaced.
    if (entry && entry.through > head) entry = undefined;
    const next: Entry = entry ?? { through: 0, events: [], memo: new Map(), usedAt: now() };
    next.usedAt = now();
    if (next.through < head) {
      const events = next.events.slice();
      let through = next.through;
      for (;;) {
        const rows = source.getSessionEventsInRange(sessionId, through, head, chunk);
        events.push(...rows);
        if (rows.length < chunk) break;
        through = rows[rows.length - 1].seq;
        await yieldTurn();
      }
      const updated: Entry = { through: head, events, memo: new Map(), usedAt: now() };
      entries.delete(sessionId);
      // A removal between chunks leaves this read consistent but unretained.
      if (source.getSessionEventCursor(sessionId) < head) return updated;
      entries.set(sessionId, updated);
      evict(sessionId);
      scheduleSweep();
      return updated;
    }
    entries.delete(sessionId);
    entries.set(sessionId, next);
    scheduleSweep();
    return next;
  };

  const current = (sessionId: string): Promise<Entry> => {
    const inFlight = pending.get(sessionId);
    if (inFlight) return inFlight;
    const work = extend(sessionId).finally(() => pending.delete(sessionId));
    pending.set(sessionId, work);
    return work;
  };

  return {
    /** Events through `cursor` (default: all), oldest first. The array is the caller's. */
    async read(sessionId: string, cursor?: number): Promise<StoredEvent[]> {
      let entry = await current(sessionId);
      // A joined in-flight read fixed its head when it started. A cursor read
      // must cover its own cursor, so extend again until it does or the
      // durable head stops advancing (a cursor beyond the head).
      while (cursor !== undefined && entry.through < cursor) {
        const next = await current(sessionId);
        if (next.through <= entry.through) break;
        entry = next;
      }
      const { events } = entry;
      if (cursor === undefined) return events.slice();
      let low = 0;
      let high = events.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (events[middle].seq <= cursor) low = middle + 1;
        else high = middle;
      }
      return events.slice(0, low);
    },
    /** Memoize `compute` for this session's retained prefix ending at `through`. */
    memo<T>(sessionId: string, through: number, key: string, compute: () => T): T {
      const entry = entries.get(sessionId);
      const memoKey = JSON.stringify([through, key]);
      if (entry?.memo.has(memoKey)) return entry.memo.get(memoKey) as T;
      const value = compute();
      if (entry && entry.through >= through) {
        // Reconnect cursors vary; keep only the most recent projections.
        if (entry.memo.size >= MAX_MEMOS) entry.memo.delete(entry.memo.keys().next().value!);
        entry.memo.set(memoKey, value);
      }
      return value;
    },
    clear(sessionId?: string) {
      if (sessionId === undefined) entries.clear();
      else entries.delete(sessionId);
    },
    /** Run the idle sweep now (the timer runs it periodically). */
    expireIdle,
    get retainedSessions() {
      return entries.size;
    },
  };
}
