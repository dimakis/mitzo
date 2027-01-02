import type {
  DiskFloorReading,
  NeedsYouItem,
  NeedsYouScope,
  NeedsYouView,
  SeatLedgerView,
  SessionTimer,
  StoredSeatLedgerName,
} from '@mitzo/protocol';
import { needsYouView, type NeedsYouInboxSource } from './seat-needs-you.js';
import { chatRuntimeState, mergeReadyItems, withWorkerRuntime } from './seat-pr-feed.js';
import { heldWorkerItems } from './seat-rotation.js';
import { createSeatRuntimeScope, type SeatRuntimeSource } from './seat-runtime-snapshot.js';
import type { SeatStore } from './seat-store.js';
import { orphanedPrItems, type SeatWorkerRetirementPorts } from './seat-worker-retirement.js';
import { withSpan } from './tracing.js';

/**
 * The seat reads that need live chat state (Needs you, the Workers ledger, the
 * worker-retirement sweep), wired to one runtime scope: each read, Needs you
 * derivation or sweep builds the session overview at most once and shares it
 * (seat-runtime-snapshot.ts). The retirement ports keep a fresh `state` for
 * the recheck before every write.
 */
export interface SeatRuntimeViewDeps {
  seats: SeatStore;
  runtime: SeatRuntimeSource;
  inbox: NeedsYouInboxSource;
  sessionTitle(chatId: string): string | undefined;
  /** False when the owner's Watch for this PR is stopped, failing or stale. */
  watchCurrent(ownerChatId: string, repo: string, pr: number): boolean;
  /** Merge queue keys of the chat's running PR Watches. */
  watches(chatId: string): string[];
  /** Active, paused or blocked timers that will prompt the chat. */
  liveTimers(chatId: string): number;
  blockedTimers?(seatId: string): SessionTimer[];
  /** Seat automation lapse warning (seat-authority.ts seatAuthorityItems). */
  authorityItems?(seatId: string, now: number): NeedsYouItem[];
  diskFloor?(): DiskFloorReading | undefined;
  /** Worker rotation's Needs you items (manual rotation due, Telos reassign). */
  rotationItems?(seatId: string, now: number): { items: NeedsYouItem[]; unavailable: boolean };
  changed?(seatId: string): void;
  now?(): number;
}

export function createSeatRuntimeViews(deps: SeatRuntimeViewDeps) {
  const scope = createSeatRuntimeScope(deps.runtime);
  const needsYou = (seatId: string, view: NeedsYouScope): NeedsYouView =>
    scope.run('seat.needs_you', (runtime) =>
      needsYouView({
        seatId,
        seats: deps.seats,
        inbox: deps.inbox,
        sessionTitle: deps.sessionTitle,
        seatItems: ({ termChats, workerChats, now }) =>
          withSpan('seat.needs_you.merge_ready', {}, () =>
            mergeReadyItems({
              seatId,
              seats: deps.seats,
              runtime,
              watchCurrent: deps.watchCurrent,
              termChats,
              workerChats,
              now,
            }),
          ),
        // Joins this read's snapshot through retirementPorts.snapshot.
        orphanedItems: (now) =>
          withSpan('seat.needs_you.orphaned_prs', {}, () =>
            orphanedPrItems({ seatId, ports: retirementPorts, now }),
          ),
        heldItems: (now) =>
          withSpan('seat.needs_you.held_workers', {}, () =>
            heldWorkerItems({ seats: deps.seats, seatId, now }),
          ),
        rotationItems: deps.rotationItems
          ? (now) =>
              withSpan('seat.needs_you.worker_rotation', {}, () => deps.rotationItems!(seatId, now))
          : undefined,
        authorityItems: deps.authorityItems
          ? (now) => deps.authorityItems!(seatId, now)
          : undefined,
        blockedTimers: deps.blockedTimers ? () => deps.blockedTimers!(seatId) : undefined,
        diskFloor: deps.diskFloor,
        scope: view,
        ...(deps.now ? { now: deps.now() } : {}),
      }),
    );
  const retirementPorts: SeatWorkerRetirementPorts = {
    seats: deps.seats,
    // Fresh: the recheck before every retirement, hand-over and resume.
    state: (chatId) => chatRuntimeState(deps.runtime, chatId),
    snapshot: (pass) => scope.run('seat.runtime.pass', pass),
    watches: deps.watches,
    liveTimers: deps.liveTimers,
    // Requests waiting on the operator (Inbox approvals, questions, timers to
    // resume); the seat-derived PR and sign-in items are about rows or the
    // operator's login, not decisions in a chat.
    needsYouChats: (seatId) =>
      new Set(
        needsYou(seatId, 'seat')
          // A Telos reassignment names the successor and must not keep it from retiring.
          .items.filter(
            (item) =>
              item.kind !== 'merge_ready' &&
              item.kind !== 'orphaned_prs' &&
              item.kind !== 'worker_telos_reassign' &&
              item.kind !== 'seat_authority',
          )
          .flatMap((item) => (item.chat ? [item.chat.id] : [])),
      ),
    changed: deps.changed,
    ...(deps.now ? { now: deps.now } : {}),
  };
  const ledgerView = (seatId: string, ledger: StoredSeatLedgerName): SeatLedgerView =>
    ledger === 'workers'
      ? scope.run('seat.ledger.workers', (runtime) =>
          withWorkerRuntime(deps.seats, runtime, seatId, deps.seats.ledger(seatId, ledger)),
        )
      : deps.seats.ledger(seatId, ledger);
  return {
    scope,
    needsYou,
    ledgerView,
    retirementPorts,
    /** One synchronous read over several seats with one shared snapshot. */
    runtimeScope: <T>(name: string, read: () => T): T => scope.run(name, () => read()),
  };
}
