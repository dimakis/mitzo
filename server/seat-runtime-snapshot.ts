import { performance } from 'node:perf_hooks';
import type { SessionActivity } from '@mitzo/protocol';
import { chatRuntimeState, type SeatChatRuntimeSource } from './seat-pr-feed.js';
import { withSpan } from './tracing.js';
import { createLogger } from './logger.js';

const log = createLogger('seat-runtime-snapshot');

/**
 * Seat reads and the worker-retirement sweep ask the live state of many chats
 * (every worker, and every candidate recipient of an orphaned PR). The only
 * source of that state is the full session overview, which is computed afresh
 * on every call (SessionOverviewEmitter.getSnapshot). Asking it once per chat
 * made a seat-list read cost one overview per worker, or more (deploy-10,
 * 15 Dec 2026: seat-list p50 45 ms -> 2.8 s; investigator cb4913d2).
 *
 * A snapshot builds the overview at most once, indexes it by chat id, and
 * memoizes the per-chat session and context reads, for one read or one sweep.
 * It is never kept beyond that pass: a decision that mutates (retiring a
 * worker, handing a PR over) must re-verify against a fresh snapshot.
 */
export interface SeatRuntimeSource extends SeatChatRuntimeSource {
  /** Every live session activity: the full overview, computed on each call. */
  activities(): readonly SessionActivity[];
}

export type WorkerLiveState = ReturnType<typeof chatRuntimeState>;

export interface SeatRuntimeSnapshot extends SeatChatRuntimeSource {
  /** Live state of a chat as of this snapshot. */
  state(chatId: string): WorkerLiveState;
  /** Overviews this snapshot computed: 0 before first use, then 1. */
  readonly overviewBuilds: number;
}

/** One indexed, memoized runtime view; the overview is built lazily, at most once. */
export function seatRuntimeSnapshot(source: SeatRuntimeSource): SeatRuntimeSnapshot {
  let index: Map<string, SessionActivity> | undefined;
  let builds = 0;
  const sessions = new Map<string, ReturnType<SeatChatRuntimeSource['session']>>();
  const contexts = new Map<string, ReturnType<SeatChatRuntimeSource['context']>>();
  const overview = () => {
    if (index) return index;
    builds += 1;
    index = withSpan('seat.runtime.overview', {}, (span) => {
      const started = performance.now();
      const activities = source.activities();
      const built = new Map(activities.map((activity) => [activity.sessionId, activity]));
      span.setAttribute('seat.runtime.sessions', activities.length);
      span.setAttribute('seat.runtime.overview_ms', Math.round(performance.now() - started));
      return built;
    });
    return index;
  };
  const snapshot: SeatRuntimeSnapshot = {
    activity: (chatId) => overview().get(chatId),
    session: (chatId) => {
      if (!sessions.has(chatId)) sessions.set(chatId, source.session(chatId));
      return sessions.get(chatId);
    },
    context: (chatId) => {
      if (!contexts.has(chatId)) contexts.set(chatId, source.context(chatId));
      return contexts.get(chatId) ?? null;
    },
    state: (chatId) => chatRuntimeState(snapshot, chatId),
    get overviewBuilds() {
      return builds;
    },
  };
  return snapshot;
}

/** Runtime of the seat read in progress; every derivation inside it shares one snapshot. */
export interface SeatRuntimeScope {
  /** A new snapshot, independent of any read in progress (fresh rechecks). */
  fresh(): SeatRuntimeSnapshot;
  /** The snapshot of the read in progress, or a new one for a lone call. */
  current(): SeatRuntimeSnapshot;
  /**
   * Run one synchronous seat read (or sweep) with one snapshot, in a span named
   * `name`. A nested run joins the outer snapshot (its span still records the
   * phase). The snapshot ends with the
   * call: an asynchronous callback is refused, since the snapshot would leak
   * past the synchronous pass it was built for.
   */
  run<T>(
    name: string,
    read: (snapshot: SeatRuntimeSnapshot) => T,
    snapshot?: SeatRuntimeSnapshot,
  ): T;
}

export function createSeatRuntimeScope(source: SeatRuntimeSource): SeatRuntimeScope {
  let active: SeatRuntimeSnapshot | undefined;
  const fresh = () => seatRuntimeSnapshot(source);
  return {
    fresh,
    current: () => active ?? fresh(),
    run(name, read, given) {
      const outer = active;
      // A nested run joins the read in progress unless given its own snapshot.
      const snapshot = given ?? outer ?? fresh();
      active = snapshot;
      try {
        return withSpan(name, { 'seat.runtime.joined': snapshot === outer }, (span) => {
          const started = performance.now();
          const result = read(snapshot);
          if (result && typeof (result as { then?: unknown }).then === 'function') {
            log.error('Seat runtime scope received an asynchronous read', {
              stage: 'seat_runtime_scope',
              code: 'seat_runtime_scope_async',
              scope: name,
            });
            throw new Error(`Seat runtime scope ${name} must be synchronous`);
          }
          span.setAttribute('seat.runtime.overview_builds', snapshot.overviewBuilds);
          span.setAttribute('seat.duration_ms', Math.round(performance.now() - started));
          return result;
        });
      } finally {
        active = outer;
      }
    },
  };
}
