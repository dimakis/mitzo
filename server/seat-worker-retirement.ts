import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { NeedsYouItem, SeatLedgerEntry, SeatRecord } from '@mitzo/protocol';
import type { WorkerLiveState } from './seat-pr-feed.js';
import { SeatError, type SeatStore } from './seat-store.js';
import { createLogger } from './logger.js';
import { withSpan } from './tracing.js';

const log = createLogger('seat-worker-retirement');

/**
 * Worker retirement (docs/features/worker-rotation.md, "Retirement"; scope
 * from term 8 of the Mitzo seat, relaying Dimitri's 10 Dec 2026 ask to clear
 * superseded workers from the list). Under the seat's `workerRetirement`
 * policy, each sweep:
 *
 * - retires a worker that runs no turn, owns no open PR (no Merge queue row,
 *   no running PR Watch), has no live timer, is not being rotated and has been
 *   quiet for the idle period: its row closes with a lineage record;
 * - for an offline worker quiet that long that still owns open Merge queue
 *   rows, hands each row to a live worker already watching the PR. Rows with
 *   no live recipient stay put and are named in one Needs you item
 *   (`orphanedPrItems`); nothing moves without a recipient;
 * - under any policy, reopens the row of an idle-retired worker that ran a
 *   turn since its retirement (`resumeUsed`).
 *
 * A pass reads live chat state from one runtime snapshot (`snapshot` port):
 * the session overview behind it is a full recompute, and reading it once per
 * worker made seat reads and each sweep take seconds (deploy-10, 15 Dec 2026).
 * Every write re-verifies its decision against fresh state first.
 */
/** Live chat state as one pass sees it. */
export interface SeatWorkerStateView {
  state(chatId: string): WorkerLiveState;
}
export interface SeatWorkerRetirementPorts {
  seats: SeatStore;
  /**
   * Live state of a chat, read fresh (chatRuntimeState over the Mitzo runtime).
   * Every retirement, hand-over and resume re-verifies with it just before it
   * writes, so a pass snapshot alone never decides a mutation.
   */
  state(chatId: string): WorkerLiveState;
  /**
   * Run one pass (a sweep, or one Needs you derivation) with one indexed
   * runtime snapshot (seat-runtime-snapshot.ts), so a pass over W workers
   * computes the session overview once, not W times. Needs you reads made
   * inside the pass share it. Without this port every state read is fresh.
   */
  snapshot?<T>(pass: (view: SeatWorkerStateView) => T): T;
  /** Merge queue keys (`owner/name#number`) of the chat's running PR Watches. */
  watches(chatId: string): string[];
  /** Active, paused or blocked timers that will prompt the chat. */
  liveTimers(chatId: string): number;
  /** Chats with an open Needs you item for the operator (approval, question,
   * Inbox): they wait on a decision. Read once per seat per sweep, and only
   * when a worker could otherwise retire. */
  needsYouChats?(seatId: string): ReadonlySet<string>;
  changed?(seatId: string): void;
  now?(): number;
}

type QueueRow = SeatLedgerEntry<'merge_queue'>;
const FINISHED = new Set(['merged', 'dropped']);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/** Role words a Workers row uses for the operator in `nextStep.who`. */
const OPERATOR_ROLES = ['operator', 'the operator', 'user', 'the user', 'you'];
/**
 * A Workers row whose next step is the operator's (term 8 of the Mitzo seat,
 * 10 Dec 2026: a design worker idle with "nextStep: <operator>: review mockups
 * and pick a direction") waits on a decision, so the worker is never retired.
 * `who` must name the operator exactly: a role word or one of the seat's
 * configured `operatorNames`, ignoring case, a trailing parenthetical and
 * punctuation. A `who` that merely contains such a word ("user-research
 * worker") does not count.
 */
export function waitsOnOperator(who: string, operatorNames: readonly string[] = []): boolean {
  const name = who
    .replace(/\(.*\)\s*$/, '')
    .replace(/[\s:.,;!?]+$/, '')
    .trim()
    .toLowerCase();
  return [...OPERATOR_ROLES, ...operatorNames.map((entry) => entry.trim().toLowerCase())].includes(
    name,
  );
}

function requestId(seed: string) {
  const hex = createHash('sha256').update(seed).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Quiet since its last activity or its (latest) registration, whichever is later. */
function quietFor(
  ports: SeatWorkerRetirementPorts,
  view: SeatWorkerStateView,
  seatId: string,
  chatId: string,
  now: number,
) {
  const live = view.state(chatId);
  const started = ports.seats.workerGeneration(seatId, chatId).startedAt;
  return { live, quiet: now - Math.max(live.lastActivityAt ?? 0, started) };
}

/** What one pass reads: live state and running Watches, each chat read once. */
interface PassReads extends SeatWorkerStateView {
  watches(chatId: string): string[];
}
function passReads(ports: SeatWorkerRetirementPorts, view: SeatWorkerStateView): PassReads {
  const watches = new Map<string, string[]>();
  return {
    state: (chatId) => view.state(chatId),
    watches: (chatId) => {
      let keys = watches.get(chatId);
      if (!keys) watches.set(chatId, (keys = ports.watches(chatId)));
      return keys;
    },
  };
}
/** Fresh reads: the recheck before a write never reuses the pass's view. */
function freshReads(ports: SeatWorkerRetirementPorts): PassReads {
  return {
    state: (chatId) => ports.state(chatId),
    watches: (chatId) => ports.watches(chatId),
  };
}
/** A pass with one view; without a snapshot port every read is fresh, as before. */
function withPass<T>(ports: SeatWorkerRetirementPorts, pass: (reads: PassReads) => T): T {
  return ports.snapshot
    ? ports.snapshot((view) => pass(passReads(ports, view)))
    : pass(passReads(ports, { state: (chatId) => ports.state(chatId) }));
}

/**
 * The live worker that should take a row: one already watching its PR. Never
 * the term: the PR Watch feed lets a worker take a row back from the term, so
 * the offline owner's own still-running Watch would reclaim it on the next
 * sync and the hand-over would flap. Rows only the term watches are named in
 * Needs you instead.
 */
function liveRecipient(
  reads: PassReads,
  members: readonly string[],
  from: string,
  row: QueueRow,
): string | null {
  return (
    members.find(
      (chatId) =>
        chatId !== from &&
        reads.state(chatId).state !== 'offline' &&
        reads.watches(chatId).some((key) => same(key, row.key)),
    ) ?? null
  );
}

/**
 * Needs you only: a row has an owner when another worker watches its PR or
 * claims it in its Workers row `prs` or `owns` (a reassignment recorded before
 * that worker starts a Watch), unless that worker is itself offline and quiet
 * past the idle period. Offline alone only means no runtime is loaded: an idle
 * owner's Watch still wakes it. The term's Watch does not count (it watches the
 * whole queue, and a row only the term watches is named on purpose). The
 * hand-over sweep keeps liveRecipient, so it never moves a row to such a chat.
 */
function heldElsewhere(
  ports: SeatWorkerRetirementPorts,
  reads: PassReads,
  seat: SeatRecord,
  workers: readonly SeatLedgerEntry<'workers'>[],
  from: string,
  row: QueueRow,
  now: number,
): boolean {
  return workers.some((entry) => {
    if (entry.key === from) return false;
    const claims =
      reads.watches(entry.key).some((key) => same(key, row.key)) ||
      [...(entry.data.prs ?? []), ...(entry.data.owns ?? [])].some((key) => same(key, row.key));
    if (!claims) return false;
    const { live, quiet } = quietFor(ports, reads, seat.id, entry.key, now);
    return live.state !== 'offline' || quiet < seat.workerRetirement.idleMinutes * 60_000;
  });
}

/** Open rows an offline worker quiet past the idle period still owns. */
function orphaned(
  ports: SeatWorkerRetirementPorts,
  view: SeatWorkerStateView,
  seat: SeatRecord,
  chatId: string,
  now: number,
  queue: readonly QueueRow[] = ports.seats.ledger(seat.id, 'merge_queue').entries,
) {
  const { live, quiet } = quietFor(ports, view, seat.id, chatId, now);
  if (live.state !== 'offline' || quiet < seat.workerRetirement.idleMinutes * 60_000) return null;
  const rows = queue.filter(
    (row) => row.data.ownerChatId === chatId && !FINISHED.has(row.data.gate),
  );
  return rows.length ? { live, rows, quiet } : null;
}

interface SweepTally {
  workers: number;
  retired: number;
  handedOver: number;
  resumed: number;
  /** Pass decisions the fresh recheck no longer supported. */
  recheckChanged: number;
}

/** Sweeps at or above this are logged at info; quicker ones at debug. */
const SLOW_SWEEP_MS = 250;

export class SeatWorkerRetirementService {
  private clock?: ReturnType<typeof setInterval>;
  private closed = false;
  constructor(private readonly ports: SeatWorkerRetirementPorts) {}

  private now() {
    return this.ports.now?.() ?? Date.now();
  }

  start(intervalMs = 60_000) {
    if (this.clock || this.closed) return;
    this.clock = setInterval(() => this.sweep(), intervalMs);
    this.clock.unref();
    this.sweep();
  }

  close() {
    this.closed = true;
    if (this.clock) clearInterval(this.clock);
    this.clock = undefined;
  }

  /** One pass over every active seat. Each worker on its own: a failure is logged, never thrown. */
  sweep() {
    let seats: SeatRecord[];
    try {
      seats = this.ports.seats.seats();
    } catch (error) {
      log.error('Worker retirement sweep failed', {
        stage: 'worker_retirement_sweep',
        code: 'seat_store_unavailable',
        err: error,
      });
      return;
    }
    const started = performance.now();
    const tally: SweepTally = {
      workers: 0,
      retired: 0,
      handedOver: 0,
      resumed: 0,
      recheckChanged: 0,
    };
    withSpan('seat.worker_retirement.sweep', { 'seat.count': seats.length }, (span) => {
      withPass(this.ports, (reads) => {
        for (const seat of seats) {
          if (this.closed) return;
          this.sweepSeat(seat, reads, tally);
        }
      });
      span.setAttribute('seat.workers', tally.workers);
      span.setAttribute('seat.retired', tally.retired);
      span.setAttribute('seat.handed_over', tally.handedOver);
      span.setAttribute('seat.resumed', tally.resumed);
      span.setAttribute('seat.recheck_changed', tally.recheckChanged);
    });
    const durationMs = Math.round(performance.now() - started);
    const fields = {
      stage: 'worker_retirement_sweep',
      code: 'worker_retirement_sweep_finished',
      durationMs,
      seats: seats.length,
      ...tally,
    };
    if (durationMs >= SLOW_SWEEP_MS) log.info('Worker retirement sweep finished', fields);
    else log.debug('Worker retirement sweep finished', fields);
  }

  private sweepSeat(seat: SeatRecord, reads: PassReads, tally: SweepTally) {
    // Under any policy: a retired worker that is used again comes back.
    if (this.resumeUsed(seat, reads, tally)) this.ports.changed?.(seat.id);
    if (seat.workerRetirement.mode !== 'auto') return;
    let rows: string[];
    try {
      rows = this.ports.seats.ledger(seat.id, 'workers').entries.map((row) => row.key);
    } catch (error) {
      log.error('Worker retirement sweep failed', {
        stage: 'worker_retirement_sweep',
        code: error instanceof SeatError ? error.code : 'worker_retirement_failed',
        seatId: seat.id,
        err: error,
      });
      return;
    }
    let wrote = false;
    let waiting: ReadonlySet<string> | undefined;
    const needsYou = () => (waiting ??= this.ports.needsYouChats?.(seat.id) ?? new Set());
    for (const chatId of rows) {
      tally.workers += 1;
      try {
        wrote =
          this.worker(this.ports.seats.seat(seat.id), chatId, needsYou, reads, tally) || wrote;
        this.failed.delete(chatId);
      } catch (error) {
        this.reportOnce(chatId, 'Worker retirement failed for one worker', error, {
          stage: 'worker_retirement',
          seatId: seat.id,
        });
      }
    }
    if (wrote) this.ports.changed?.(seat.id);
  }

  /** Last failure code per chat: a persistent condition is logged once until it changes. */
  private readonly failed = new Map<string, string>();
  private reportOnce(
    chatId: string,
    message: string,
    error: unknown,
    fields: { stage: string; seatId: string },
  ) {
    const code = error instanceof SeatError ? error.code : 'worker_retirement_failed';
    if (this.failed.get(chatId) === code) return;
    this.failed.set(chatId, code);
    log.error(message, { ...fields, code, chatId, err: error });
  }

  /** A pass decision the fresh recheck no longer supports: nothing is written. */
  private recheckChanged(
    tally: SweepTally,
    fields: { seatId: string; chatId: string; decision: string },
  ) {
    tally.recheckChanged += 1;
    log.info('Worker state changed since the sweep snapshot; nothing written', {
      stage: 'worker_retirement',
      code: 'worker_retirement_recheck_changed',
      ...fields,
    });
    return false;
  }

  /**
   * Idle-retired workers of this seat that ran a turn after their retirement
   * are back at work: their rows reopen (SeatStore.resumeRetiredWorker). Only
   * observed activity counts, so a message refused before admission changes
   * nothing. True when a row reopened.
   */
  private resumeUsed(seat: SeatRecord, reads: PassReads, tally: SweepTally): boolean {
    let retired: ReturnType<SeatStore['idleRetiredWorkers']>;
    try {
      retired = this.ports.seats.idleRetiredWorkers(seat.id);
    } catch (error) {
      this.reportOnce(`resume:${seat.id}`, 'Worker resume check failed', error, {
        stage: 'worker_resume',
        seatId: seat.id,
      });
      return false;
    }
    const used = (live: WorkerLiveState, at: number) =>
      live.state === 'busy' || (live.lastActivityAt ?? 0) > at;
    let resumed = false;
    for (const retirement of retired) {
      try {
        if (!used(reads.state(retirement.chatId), retirement.at)) continue;
        if (!used(this.ports.state(retirement.chatId), retirement.at)) {
          this.recheckChanged(tally, {
            seatId: seat.id,
            chatId: retirement.chatId,
            decision: 'resume',
          });
          continue;
        }
        if (!this.ports.seats.resumeRetiredWorker({ chatId: retirement.chatId, by: 'activity' }))
          continue;
        resumed = true;
        tally.resumed += 1;
        this.failed.delete(retirement.chatId);
        log.info('Idle-retired worker resumed', {
          stage: 'worker_resume',
          code: 'worker_resumed',
          seatId: seat.id,
          chatId: retirement.chatId,
          by: 'activity',
        });
      } catch (error) {
        this.reportOnce(retirement.chatId, 'Idle-retired worker could not be resumed', error, {
          stage: 'worker_resume',
          seatId: seat.id,
        });
      }
    }
    return resumed;
  }

  /** Retire, hand over, or keep one worker. True when a ledger changed. */
  private worker(
    seat: SeatRecord,
    chatId: string,
    needsYou: () => ReadonlySet<string>,
    reads: PassReads,
    tally: SweepTally,
  ): boolean {
    const { seats } = this.ports;
    const now = this.now();
    if (seats.openWorkerRotation(chatId)) return false;
    if (seats.memberships(chatId).some((entry) => entry.role === 'term')) return false;
    const idleMs = seat.workerRetirement.idleMinutes * 60_000;
    const { live, quiet } = quietFor(this.ports, reads, seat.id, chatId, now);
    if (live.state === 'busy' || quiet < idleMs) return false;
    const owned = seats
      .ledger(seat.id, 'merge_queue')
      .entries.filter((row) => row.data.ownerChatId === chatId && !FINISHED.has(row.data.gate));
    if (owned.length) return this.handOver(seat, chatId, now, reads, tally);
    if (this.ports.watches(chatId).length || this.ports.liveTimers(chatId) > 0) return false;
    const row = seats.ledger(seat.id, 'workers').entries.find((entry) => entry.key === chatId);
    // Waiting on the operator: its next step is theirs, or a request is open.
    if (
      row?.data.nextStep &&
      waitsOnOperator(row.data.nextStep.who, seat.workerRetirement.operatorNames)
    )
      return false;
    if (needsYou().has(chatId)) return false;
    // Merged rows pass to the term at retirement; with no term they keep the
    // worker until one holds the seat (retireWorker would refuse each sweep).
    if (
      !seat.currentTerm &&
      seats
        .ledger(seat.id, 'merge_queue')
        .entries.some((entry) => entry.data.ownerChatId === chatId && entry.data.gate === 'merged')
    )
      return false;
    // The pass snapshot chose this worker; current state must still agree.
    const fresh = quietFor(this.ports, freshReads(this.ports), seat.id, chatId, now);
    if (fresh.live.state === 'busy' || fresh.quiet < idleMs)
      return this.recheckChanged(tally, { seatId: seat.id, chatId, decision: 'retire' });
    const receipt = seats.retireWorker({
      seatId: seat.id,
      chatId,
      reason: 'idle',
      // One retirement per row revision: a retry of the same pass replays.
      requestId: requestId(`worker-retire:${seat.id}:${chatId}:${row?.revision ?? 0}`),
      source: `Retired after ${Math.round(fresh.quiet / 60_000)} min without activity, owning no open PR`,
    });
    log.info('Idle worker retired', {
      stage: 'worker_retirement',
      code: 'worker_retired',
      seatId: seat.id,
      chatId,
      quietMinutes: Math.round(fresh.quiet / 60_000),
      mergedHandedToTerm: receipt.handedToTerm.length,
    });
    if (receipt.status === 'retired') tally.retired += 1;
    return receipt.status === 'retired';
  }

  /** An offline owner's open rows go to live members watching their PRs. */
  private handOver(
    seat: SeatRecord,
    chatId: string,
    now: number,
    reads: PassReads,
    tally: SweepTally,
  ): boolean {
    const found = orphaned(this.ports, reads, seat, chatId, now);
    if (!found) return false;
    const members = this.ports.seats.ledger(seat.id, 'workers').entries.map((entry) => entry.key);
    const planned = found.rows.flatMap((row) => {
      const to = liveRecipient(reads, members, chatId, row);
      return to ? [{ row, toChatId: to }] : [];
    });
    if (!planned.length) return false;
    // Recheck against current state: the owner is still offline and quiet,
    // and each recipient is still live and watching that PR.
    const fresh = freshReads(this.ports);
    if (!orphaned(this.ports, fresh, seat, chatId, now))
      return this.recheckChanged(tally, { seatId: seat.id, chatId, decision: 'hand_over' });
    const moves = planned.flatMap(({ row, toChatId }) =>
      fresh.state(toChatId).state !== 'offline' &&
      fresh.watches(toChatId).some((key) => same(key, row.key))
        ? [{ key: row.key, toChatId }]
        : [],
    );
    if (moves.length < planned.length)
      this.recheckChanged(tally, { seatId: seat.id, chatId, decision: 'hand_over_recipient' });
    if (!moves.length) return false;
    this.ports.seats.handOverWorkerPrs({
      seatId: seat.id,
      fromChatId: chatId,
      rows: moves,
      requestId: requestId(
        `worker-handover:${seat.id}:${chatId}:${this.ports.seats.ledger(seat.id, 'merge_queue').revision}`,
      ),
      source: `Worker ${chatId} offline past the idle period; handed to live members watching the PRs`,
    });
    tally.handedOver += moves.length;
    log.info('Offline worker PRs handed to live members', {
      stage: 'worker_retirement',
      code: 'worker_prs_handed_over',
      seatId: seat.id,
      chatId,
      prs: moves.map((move) => move.key),
      left: found.rows.length - moves.length,
    });
    return true;
  }
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Needs you: one item per offline worker, quiet past the seat's idle period,
 * whose open PRs no live member watches (so the sweep could not hand them
 * over). Derived at read time, so it clears as soon as the rows move or the
 * worker comes back. One pass: one runtime snapshot, and the seat's ledgers
 * and each chat's Watches read once.
 */
export function orphanedPrItems(input: {
  seatId: string;
  ports: SeatWorkerRetirementPorts;
  now: number;
}): NeedsYouItem[] {
  const { ports, now } = input;
  const seat = ports.seats.seat(input.seatId);
  if (seat.workerRetirement.mode !== 'auto') return [];
  return withPass(ports, (reads) => {
    const workers = ports.seats.ledger(seat.id, 'workers').entries;
    const queue = ports.seats.ledger(seat.id, 'merge_queue').entries;
    const items: NeedsYouItem[] = [];
    for (const { key: chatId } of workers) {
      const found = orphaned(ports, reads, seat, chatId, now, queue);
      if (!found) continue;
      const rows = found.rows.filter(
        (row) => !heldElsewhere(ports, reads, seat, workers, chatId, row, now),
      );
      if (!rows.length) continue;
      const since = now - found.quiet + seat.workerRetirement.idleMinutes * 60_000;
      const prs = rows
        .map((row) => `#${row.data.pr.number}${row.data.title ? ` ${row.data.title}` : ''}`)
        .sort();
      items.push({
        id: `orphaned-prs:${seat.id}:${chatId}`,
        kind: 'orphaned_prs',
        title: `Worker offline: ${plural(rows.length, 'PR')} without a live owner`,
        detail: `${prs.slice(0, 5).join(', ')}${prs.length > 5 ? ` and ${prs.length - 5} more` : ''}. No other worker watches or claims them, so Mitzo left them with this worker. Open it to continue, or hand them to another worker.`,
        relation: 'worker',
        chat: { id: chatId, title: found.live.title, href: `/chat/${encodeURIComponent(chatId)}` },
        createdAt: since,
        ageMs: Math.max(0, now - since),
        expiresAt: null,
        expiresInMs: null,
        respond: null,
        inboxHref: null,
      });
    }
    return items;
  });
}
