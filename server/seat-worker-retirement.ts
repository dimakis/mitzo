import { createHash } from 'node:crypto';
import type { NeedsYouItem, SeatLedgerEntry, SeatRecord } from '@mitzo/protocol';
import { SeatError, type SeatStore } from './seat-store.js';
import { createLogger } from './logger.js';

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
 */
export interface SeatWorkerRetirementPorts {
  seats: SeatStore;
  /** Live state of a chat (chatRuntimeState over the Mitzo runtime). */
  state(chatId: string): {
    state: 'busy' | 'idle' | 'offline';
    lastActivityAt: number | null;
    title: string | null;
  };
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
function quietFor(ports: SeatWorkerRetirementPorts, seatId: string, chatId: string, now: number) {
  const live = ports.state(chatId);
  const started = ports.seats.workerGeneration(seatId, chatId).startedAt;
  return { live, quiet: now - Math.max(live.lastActivityAt ?? 0, started) };
}

/**
 * The live worker that should take a row: one already watching its PR. Never
 * the term: the PR Watch feed lets a worker take a row back from the term, so
 * the offline owner's own still-running Watch would reclaim it on the next
 * sync and the hand-over would flap. Rows only the term watches are named in
 * Needs you instead.
 */
function liveRecipient(
  ports: SeatWorkerRetirementPorts,
  seat: SeatRecord,
  from: string,
  row: QueueRow,
): string | null {
  const members = ports.seats
    .ledger(seat.id, 'workers')
    .entries.map((entry) => entry.key)
    .filter((chatId) => chatId !== from);
  return (
    members.find(
      (chatId) =>
        ports.state(chatId).state !== 'offline' &&
        ports.watches(chatId).some((key) => same(key, row.key)),
    ) ?? null
  );
}

/** Open rows an offline worker quiet past the idle period still owns. */
function orphaned(ports: SeatWorkerRetirementPorts, seat: SeatRecord, chatId: string, now: number) {
  const { live, quiet } = quietFor(ports, seat.id, chatId, now);
  if (live.state !== 'offline' || quiet < seat.workerRetirement.idleMinutes * 60_000) return null;
  const rows = ports.seats
    .ledger(seat.id, 'merge_queue')
    .entries.filter((row) => row.data.ownerChatId === chatId && !FINISHED.has(row.data.gate));
  return rows.length ? { live, rows, quiet } : null;
}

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
    for (const seat of seats) {
      if (this.closed) return;
      // Under any policy: a retired worker that is used again comes back.
      if (this.resumeUsed(seat)) this.ports.changed?.(seat.id);
      if (seat.workerRetirement.mode !== 'auto') continue;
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
        continue;
      }
      let wrote = false;
      let waiting: ReadonlySet<string> | undefined;
      const needsYou = () => (waiting ??= this.ports.needsYouChats?.(seat.id) ?? new Set());
      for (const chatId of rows) {
        try {
          wrote = this.worker(this.ports.seats.seat(seat.id), chatId, needsYou) || wrote;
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

  /**
   * Idle-retired workers of this seat that ran a turn after their retirement
   * are back at work: their rows reopen (SeatStore.resumeRetiredWorker). Only
   * observed activity counts, so a message refused before admission changes
   * nothing. True when a row reopened.
   */
  private resumeUsed(seat: SeatRecord): boolean {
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
    let resumed = false;
    for (const retirement of retired) {
      try {
        const live = this.ports.state(retirement.chatId);
        if (live.state !== 'busy' && (live.lastActivityAt ?? 0) <= retirement.at) continue;
        if (!this.ports.seats.resumeRetiredWorker({ chatId: retirement.chatId, by: 'activity' }))
          continue;
        resumed = true;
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
  private worker(seat: SeatRecord, chatId: string, needsYou: () => ReadonlySet<string>): boolean {
    const { seats } = this.ports;
    const now = this.now();
    if (seats.openWorkerRotation(chatId)) return false;
    if (seats.memberships(chatId).some((entry) => entry.role === 'term')) return false;
    const { live, quiet } = quietFor(this.ports, seat.id, chatId, now);
    if (live.state === 'busy' || quiet < seat.workerRetirement.idleMinutes * 60_000) return false;
    const owned = seats
      .ledger(seat.id, 'merge_queue')
      .entries.filter((row) => row.data.ownerChatId === chatId && !FINISHED.has(row.data.gate));
    if (owned.length) return this.handOver(seat, chatId, now);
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
    const receipt = seats.retireWorker({
      seatId: seat.id,
      chatId,
      reason: 'idle',
      // One retirement per row revision: a retry of the same pass replays.
      requestId: requestId(`worker-retire:${seat.id}:${chatId}:${row?.revision ?? 0}`),
      source: `Retired after ${Math.round(quiet / 60_000)} min without activity, owning no open PR`,
    });
    log.info('Idle worker retired', {
      stage: 'worker_retirement',
      code: 'worker_retired',
      seatId: seat.id,
      chatId,
      quietMinutes: Math.round(quiet / 60_000),
      mergedHandedToTerm: receipt.handedToTerm.length,
    });
    return receipt.status === 'retired';
  }

  /** An offline owner's open rows go to live members watching their PRs. */
  private handOver(seat: SeatRecord, chatId: string, now: number): boolean {
    const found = orphaned(this.ports, seat, chatId, now);
    if (!found) return false;
    const moves = found.rows.flatMap((row) => {
      const to = liveRecipient(this.ports, seat, chatId, row);
      return to ? [{ key: row.key, toChatId: to }] : [];
    });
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
 * worker comes back.
 */
export function orphanedPrItems(input: {
  seatId: string;
  ports: SeatWorkerRetirementPorts;
  now: number;
}): NeedsYouItem[] {
  const { ports, now } = input;
  const seat = ports.seats.seat(input.seatId);
  if (seat.workerRetirement.mode !== 'auto') return [];
  const items: NeedsYouItem[] = [];
  for (const { key: chatId } of ports.seats.ledger(seat.id, 'workers').entries) {
    const found = orphaned(ports, seat, chatId, now);
    if (!found) continue;
    const rows = found.rows.filter((row) => !liveRecipient(ports, seat, chatId, row));
    if (!rows.length) continue;
    const since = now - found.quiet + seat.workerRetirement.idleMinutes * 60_000;
    const prs = rows
      .map((row) => `#${row.data.pr.number}${row.data.title ? ` ${row.data.title}` : ''}`)
      .sort();
    items.push({
      id: `orphaned-prs:${seat.id}:${chatId}`,
      kind: 'orphaned_prs',
      title: `Worker offline: ${plural(rows.length, 'PR')} without a live owner`,
      detail: `${prs.slice(0, 5).join(', ')}${prs.length > 5 ? ` and ${prs.length - 5} more` : ''}. No live member watches them, so Mitzo left them with this worker. Open it to continue, or hand them to another worker.`,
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
}
