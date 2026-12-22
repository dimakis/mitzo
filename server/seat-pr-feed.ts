import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  describePrMonitor,
  mergeQueueKey,
  type NeedsYouItem,
  type PrMonitorObservation,
  type SeatLedgerEntry,
  type SeatLedgerEntryInput,
  type SeatLedgerEntryData,
  type SeatLedgerView,
  type SeatWorkerRuntime,
  type ChatContextReading,
  type SessionActivity,
  type StoredSeatLedgerName,
} from '@mitzo/protocol';
import { PR_WATCH_AUTHOR, SeatError, type SeatStore } from './seat-store.js';
import { createLogger } from './logger.js';

const log = createLogger('seat-feed');
type MergeQueueRow = SeatLedgerEntryData['merge_queue'];
type MergeQueueEntry = SeatLedgerEntry<'merge_queue'>;

/** Optional Merge queue fields PR Watch owns; absent in an observation means cleared. */
const FED_OPTIONAL_FIELDS = ['threads', 'openedAt', 'readySince', 'title', 'gateLabel'] as const;
/** A gate-ready PR whose owner is idle or offline enters Needs you after this. */
export const MERGE_READY_GRACE_MS = 5 * 60_000;
/** Older PR Watch evidence is not trusted to call a PR ready (settled cadence is 10 min). */
export const MERGE_READY_EVIDENCE_MS = 30 * 60_000;

/**
 * The Merge queue fields PR Watch owns, from one published observation.
 * Readiness is PR Watch's single gate definition (`describePrMonitor(...)
 * .gateReady`), judged as of the observation: green CI, Centaur `merge` with
 * "LGTM — no issues found" (0 follow-ups), the verified "Centaur final LGTM"
 * status, mergeable, and current evidence. Review threads are shown but cannot
 * decide readiness (REST has no resolution); the exact-head merge gate
 * re-checks everything, including thread resolution.
 */
export function mergeQueueLive(
  view: PrMonitorObservation,
  ownerChatId: string,
): Omit<MergeQueueRow, 'readySince'> | null {
  const snapshot = view.snapshot;
  if (!snapshot) return null;
  const { github } = view.subscription;
  const status = describePrMonitor(
    { ...view, version: 1, hiddenEvents: 0, revocationPending: null },
    snapshot.observedAt,
  );
  // `partial`: a cancelled job (not counted as passed, failed or pending), which
  // fails the merge gate, or only skipped/neutral jobs, which prove nothing.
  const checks = snapshot.checks;
  const cancelled = !!checks && checks.passed + checks.failed + checks.pending < checks.total;
  const ci: MergeQueueRow['ci'] =
    snapshot.ci === 'partial'
      ? cancelled
        ? 'red'
        : 'unknown'
      : (
          {
            none: 'unknown',
            pending: 'pending',
            passed: 'green',
            failed: 'red',
          } as const
        )[snapshot.ci];
  const centaurOnHead = snapshot.verdict ?? 'none';
  const mergeable: MergeQueueRow['mergeable'] =
    snapshot.mergeable === true ? 'yes' : snapshot.mergeable === false ? 'no' : 'unknown';
  const threads = snapshot.threads;
  const gateReady = snapshot.state === 'open' && status.gateReady.ready;
  // Something must change on this head before it can land (not just time).
  const blocked =
    ci === 'red' ||
    centaurOnHead === 'fix' ||
    centaurOnHead === 'human_decision' ||
    (centaurOnHead === 'merge' && (snapshot.centaurIssues ?? 0) > 0) ||
    snapshot.review === 'actionable' ||
    snapshot.gate === 'failure' ||
    snapshot.gate === 'error' ||
    mergeable === 'no';
  const title = snapshot.title.trim().slice(0, 240);
  return {
    pr: { repo: `${github.owner}/${github.name}`, number: github.pr },
    ...(title ? { title } : {}),
    head: snapshot.headSha,
    ci,
    centaurOnHead,
    gate:
      snapshot.state === 'merged'
        ? 'merged'
        : snapshot.state === 'closed'
          ? 'dropped'
          : gateReady
            ? 'ready'
            : blocked
              ? 'blocked'
              : 'waiting',
    ...(threads !== undefined ? { threads } : {}),
    mergeable,
    gateReady,
    gateLabel: status.gateReady.label.slice(0, 240),
    ownerChatId,
    ...(snapshot.openedAt !== undefined ? { openedAt: snapshot.openedAt } : {}),
    ...(snapshot.state === 'merged' && snapshot.mergeCommit
      ? { mergedSha: snapshot.mergeCommit }
      : {}),
  };
}

/** A row without the fields whose change alone is not a state transition. */
function transition(row: MergeQueueRow): Omit<MergeQueueRow, 'gateLabel'> {
  const rest: Partial<MergeQueueRow> = { ...row };
  delete rest.gateLabel;
  return rest as Omit<MergeQueueRow, 'gateLabel'>;
}

/** gateLabel prefix of a row whose owner's Watch went unavailable. */
export const WATCH_LOST_LABEL_PREFIX = 'PR Watch lost';
const isWatchLost = (row: MergeQueueRow) =>
  row.gateLabel?.startsWith(WATCH_LOST_LABEL_PREFIX) ?? false;
function watchLostLabel(view: PrMonitorObservation): string {
  const d = view.diagnostic;
  const why = d ? `${d.code}${d.cause ? `: ${d.cause}` : ''}` : 'unavailable';
  const head = view.snapshot?.headSha.slice(0, 7);
  return `${WATCH_LOST_LABEL_PREFIX} (${why}). Not gate-ready until it resumes${head ? `; last evidence at ${head}` : ''}. Check the owner chat's PR Watch.`.slice(
    0,
    240,
  );
}
/** Label of an open PR's row whose owner stopped watching or was deleted. */
function watchEndedLabel(reason: 'stopped' | 'deleted', head?: string): string {
  return `${WATCH_LOST_LABEL_PREFIX} (${reason}). Not gate-ready until a Watch of this PR resumes${head ? `; last evidence at ${head.slice(0, 7)}` : ''}. The PR is still open.`.slice(
    0,
    240,
  );
}
/** A row whose PR finished (merged or closed without merge). */
const isFinished = (row: MergeQueueRow) => row.gate === 'merged' || row.gate === 'dropped';

const keyOf = (view: PrMonitorObservation) =>
  mergeQueueKey(
    `${view.subscription.github.owner}/${view.subscription.github.name}`,
    view.subscription.github.pr,
  );

/**
 * Fills each seat's Merge queue from PR Watch. A PR goes to the seat its owner
 * chat belongs to (its current term, else the one seat it works for); a chat in
 * no seat feeds nothing. Rows carry the seat's own label, so a personal seat
 * only ever holds its own chats' PRs. Fields a term wrote by hand (order,
 * deploy, note, checks) are kept. Unchanged observations write nothing, and the
 * feed never wakes a chat: PR Watch already wakes the owner on real events.
 */
export function createSeatPrFeed(deps: {
  seats: SeatStore;
  changed?(seatId: string): void;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  const reported = new Set<string>();
  const reportOnce = (key: string, message: string, detail: Record<string, unknown>) => {
    if (reported.has(key)) return;
    if (reported.size > 1000) reported.clear();
    reported.add(key);
    log.warn(message, detail);
  };

  /** One revision with the given changes, or none when nothing changed. */
  function write(
    seatId: string,
    source: string,
    build: (rows: Map<string, MergeQueueEntry>) => SeatLedgerEntryInput[],
  ): boolean {
    const written = deps.seats.transact(() => {
      const view = deps.seats.ledger(seatId, 'merge_queue');
      const entries = build(new Map(view.entries.map((entry) => [entry.key, entry])));
      if (!entries.length) return false;
      deps.seats.append({
        seatId,
        ledger: 'merge_queue',
        chatId: PR_WATCH_AUTHOR,
        system: PR_WATCH_AUTHOR,
        expectedRevision: view.revision,
        requestId: randomUUID(),
        source,
        entries,
      });
      return true;
    });
    if (written) deps.changed?.(seatId);
    return written;
  }

  /**
   * Close feed rows in every seat (except `keep`) that match. A row is the
   * feed's when it carries `ownerChatId`, which only PR Watch may set; who last
   * wrote it (often the term, annotating order or a note) does not matter.
   */
  function closeRows(
    reason: string,
    match: (row: MergeQueueEntry, seatId: string) => boolean,
    keep: string | null = null,
  ) {
    for (const seat of deps.seats.seats()) {
      if (seat.id === keep) continue;
      write(seat.id, reason, (rows) =>
        [...rows.values()]
          .filter((row) => row.data.ownerChatId !== undefined && match(row, seat.id))
          .map((row) => ({ key: row.key, op: 'close' as const })),
      );
    }
  }

  function markWatchLost(view: PrMonitorObservation, key: string, chatId: string) {
    const label = watchLostLabel(view);
    for (const seat of deps.seats.seats()) {
      if (seat.archivedAt !== null) continue;
      write(seat.id, `PR Watch: watch lost (${view.diagnostic?.code ?? 'unavailable'})`, (rows) => {
        const row = rows.get(key);
        if (!row || row.data.ownerChatId !== chatId) return [];
        // A finished PR needs no Watch: a merged or closed row is final.
        if (row.data.gate === 'merged' || row.data.gate === 'dropped') return [];
        const data: MergeQueueRow = {
          ...row.data,
          gate: row.data.gate === 'ready' ? 'waiting' : row.data.gate,
          gateReady: false,
          gateLabel: label,
        };
        delete data.readySince;
        return isDeepStrictEqual(data, row.data) ? [] : [{ key, data }];
      });
    }
  }

  /**
   * An owner stopped watching (operator Stop, removal preparation) or its chat
   * was deleted. Expiry or loss never silently ends watching an open PR
   * (Dimitri, 14 Dec): each open PR's row passes to a member of the seat whose
   * Watch of it is running (a worker before the term, then the most recent
   * evidence), else it stays with every hand-set field as "PR Watch lost",
   * never gate-ready, until a Watch of the PR resumes. A merged or closed PR's
   * row closes, as before. `only` limits this to one row.
   */
  function releaseRows(from: string, reason: 'stopped' | 'deleted', only?: string, head?: string) {
    for (const seat of deps.seats.seats()) {
      if (seat.archivedAt !== null) continue;
      const term = seat.currentTerm?.chatId;
      const changes: Array<'handed' | 'lost' | 'closed'> = [];
      write(
        seat.id,
        reason === 'deleted' ? 'PR Watch: owner chat deleted' : 'PR Watch: stopped watching',
        (rows) =>
          [...rows.values()].flatMap((row): SeatLedgerEntryInput[] => {
            if (row.data.ownerChatId !== from || (only && row.key !== only)) return [];
            if (isFinished(row.data)) {
              changes.push('closed');
              return [{ key: row.key, op: 'close' }];
            }
            const candidates = [...(watchers.get(row.key) ?? [])].filter(
              ([chat]) =>
                chat !== from &&
                deps.seats.feedSeat(chat) === seat.id &&
                deps.seats.chatRole(chat)?.role !== 'former_term',
            );
            candidates.sort(
              ([a, at], [b, bt]) => Number(a === term) - Number(b === term) || bt - at,
            );
            const to = candidates[0]?.[0];
            if (to) {
              changes.push('handed');
              return [{ key: row.key, data: { ...row.data, ownerChatId: to } }];
            }
            const data: MergeQueueRow = {
              ...row.data,
              gate: row.data.gate === 'ready' ? 'waiting' : row.data.gate,
              gateReady: false,
              gateLabel: watchEndedLabel(reason, head ?? row.data.head),
            };
            delete data.readySince;
            if (isDeepStrictEqual(data, row.data)) return [];
            changes.push('lost');
            return [{ key: row.key, data }];
          }),
      );
      if (changes.length)
        log.info('Merge queue rows of an owner that stopped watching were released', {
          stage: 'seat_feed',
          code: 'seat_feed_owner_released',
          reason,
          seatId: seat.id,
          conversationId: from,
          handed: changes.filter((c) => c === 'handed').length,
          lost: changes.filter((c) => c === 'lost').length,
          closed: changes.filter((c) => c === 'closed').length,
        });
    }
  }

  /** Chats whose Watch of a PR is running, by row key, with their latest evidence time. */
  const watchers = new Map<string, Map<string, number>>();
  function noteWatcher(view: PrMonitorObservation) {
    const key = keyOf(view);
    const chatId = view.subscription.conversationId;
    const chats = watchers.get(key) ?? new Map<string, number>();
    if (view.subscription.lifecycle === 'watching' && view.snapshot)
      chats.set(chatId, view.snapshot.observedAt);
    else chats.delete(chatId);
    if (chats.size) watchers.set(key, chats);
    else watchers.delete(key);
  }

  /**
   * A retired owner (a chat in no seat any more, such as a worker retired by
   * hand) passes each row it owns to a member of that seat whose Watch of the
   * PR is running: a worker before the term, then the most recent evidence.
   * The row keeps every hand-set field (order, note, deploy, nextStep). A row
   * with no such member is left for the caller to close. A chat that moved to
   * another seat is not retired: its PRs move with it (one queue per PR).
   */
  function handOverRetired(rowKey: (key: string) => boolean, owner?: string) {
    for (const seat of deps.seats.seats()) {
      if (seat.archivedAt !== null) continue;
      const term = seat.currentTerm?.chatId;
      write(
        seat.id,
        'PR Watch: owner chat left the seat; handed to the member watching it',
        (rows) =>
          [...rows.values()].flatMap((row) => {
            const from = row.data.ownerChatId;
            if (!from || (owner && from !== owner) || !rowKey(row.key)) return [];
            if (deps.seats.feedSeat(from) !== null) return [];
            // A former term still feeds its seat but holds no role: never a candidate.
            const candidates = [...(watchers.get(row.key) ?? [])].filter(
              ([chat]) =>
                chat !== from &&
                deps.seats.feedSeat(chat) === seat.id &&
                deps.seats.chatRole(chat)?.role !== 'former_term',
            );
            candidates.sort(
              ([a, at], [b, bt]) => Number(a === term) - Number(b === term) || bt - at,
            );
            const to = candidates[0]?.[0];
            return to ? [{ key: row.key, data: { ...row.data, ownerChatId: to } }] : [];
          }),
      );
    }
  }

  /**
   * The owner's Watch was retired because another chat took the PR over: its
   * row passes to that chat with every hand-set field when that chat feeds the
   * same seat, and closes otherwise (the new owner's seat opens its own row).
   */
  function handOverSuperseded(key: string, from: string, to: string) {
    for (const seat of deps.seats.seats()) {
      if (seat.archivedAt !== null) continue;
      const takes = deps.seats.feedSeat(to) === seat.id;
      write(
        seat.id,
        takes
          ? 'PR Watch: another chat took the PR over; row handed to it'
          : 'PR Watch: another chat took the PR over',
        (rows) => {
          const row = rows.get(key);
          if (!row || row.data.ownerChatId !== from) return [];
          return takes
            ? [{ key, data: { ...row.data, ownerChatId: to } }]
            : [{ key, op: 'close' as const }];
        },
      );
    }
  }

  function apply(view: PrMonitorObservation): void {
    const chatId = view.subscription.conversationId;
    const key = keyOf(view);
    const lifecycle = view.subscription.lifecycle;
    noteWatcher(view);
    if (lifecycle === 'paused' && view.supersededBy) {
      handOverSuperseded(key, chatId, view.supersededBy.conversationId);
      return;
    }
    // Paused by PR Watch itself (retained evidence reached its bound), not by
    // anyone stopping it: say so with the real code, like a lost Watch.
    if (lifecycle === 'paused' && view.diagnostic?.code === 'retention_limit') {
      markWatchLost(view, key, chatId);
      return;
    }
    // Deleted chat, or a Watch stopped on purpose: an open PR's row passes to
    // a live seat watcher or stays as watch-lost; a finished PR's row closes.
    if (lifecycle === 'removed' || lifecycle === 'paused') {
      const state = view.snapshot?.state;
      if (state === 'merged' || state === 'closed')
        closeRows(
          lifecycle === 'removed' ? 'PR Watch: owner chat deleted' : 'PR Watch: stopped watching',
          (row) => row.key === key && row.data.ownerChatId === chatId,
        );
      else
        releaseRows(
          chatId,
          lifecycle === 'removed' ? 'deleted' : 'stopped',
          key,
          view.snapshot?.headSha,
        );
      return;
    }
    // The Watch lost its connection, chat or authority: the PR is still open
    // and still queued. Keep the row and its hand-set fields, but never as
    // gate-ready on evidence PR Watch can no longer refresh.
    if (lifecycle === 'unavailable') {
      markWatchLost(view, key, chatId);
      return;
    }
    const seatId = deps.seats.feedSeat(chatId);
    // Several active worker seats (pre-rule data) is ambiguous; an archived seat is not.
    if (
      !seatId &&
      deps.seats
        .memberships(chatId)
        .filter(
          (entry) => entry.role === 'worker' && deps.seats.seat(entry.seat).archivedAt === null,
        ).length > 1
    )
      reportOnce(`ambiguous:${chatId}`, 'PR Watch feed skipped a chat in several seats', {
        stage: 'seat_feed',
        code: 'seat_feed_ambiguous',
        chatId,
      });
    // A retired chat's rows pass to a member watching the PR; a chat that moved
    // seats takes its PRs with it.
    if (!seatId) handOverRetired((rowKey) => rowKey === key, chatId);
    closeRows(
      'PR Watch: owner chat left the seat',
      (row) => row.key === key && row.data.ownerChatId === chatId,
      seatId,
    );
    if (!seatId) return;
    const live = mergeQueueLive(view, chatId);
    if (!live) return;
    const head = view.snapshot?.headSha.slice(0, 12) ?? 'unknown';
    const finished = live.gate === 'merged' || live.gate === 'dropped';
    const source = finished
      ? `PR Watch: ${live.gate === 'merged' ? 'merged' : 'closed'} at ${head}`
      : `PR Watch: ${live.gate} at ${head}`;
    write(seatId, source, (rows) => {
      const existing = rows.get(key);
      if (finished) {
        if (!existing) return [];
        // A merged row stays (gate merged, hidden from the per-turn context)
        // until the deploy that ships it; retention closes it then
        // (seat-retention.ts). Merged is final whoever observed it.
        if (live.gate === 'merged') {
          if (existing.data.gate === 'merged' && existing.data.mergedAt !== undefined) return [];
          const data: MergeQueueRow = {
            ...existing.data,
            ...live,
            ...(!live.title && existing.data.title ? { title: existing.data.title } : {}),
            // Whoever observed the merge, the PR keeps its owner.
            ownerChatId: existing.data.ownerChatId ?? live.ownerChatId,
            mergedAt: now(),
          };
          for (const field of ['readySince', 'gateLabel', 'threads'] as const) delete data[field];
          return [{ key, data }];
        }
        // Closed can be reopened, so another member's closed evidence counts
        // only if it is no older than the row: a stale snapshot replayed at
        // sync never closes a live row.
        const stale =
          existing.data.ownerChatId !== chatId &&
          (view.snapshot?.observedAt ?? 0) < existing.updatedAt;
        return stale ? [] : [{ key, op: 'close' }];
      }
      const owner = existing?.data.ownerChatId;
      // One owner per PR. Another chat watching the same open PR (often the
      // seat term) never displaces a member owner; a worker takes it from the term.
      // A former term's rows pass to whoever now watches the PR in the seat (the
      // new term after a rotation), with their hand-set fields.
      const ownerRetired = !!owner && deps.seats.chatRole(owner)?.role === 'former_term';
      // An owner whose Watch was lost has no current evidence: a member still
      // watching the PR takes the row over, keeping its hand-set fields, until
      // the owner's Watch resumes (a worker then takes it back from the term).
      const ownerLost = !!existing && isWatchLost(existing.data);
      if (
        owner &&
        owner !== chatId &&
        !ownerRetired &&
        !ownerLost &&
        deps.seats.feedSeat(owner) === seatId
      ) {
        const term = deps.seats.seat(seatId).currentTerm?.chatId;
        if (!(owner === term && deps.seats.memberships(chatId).some((m) => m.role === 'worker')))
          return [];
      }
      const readySince = live.gateReady
        ? existing?.data.gateReady && existing.data.readySince !== undefined
          ? existing.data.readySince
          : now()
        : undefined;
      // Hand-set fields survive; optional PR Watch fields are replaced or cleared.
      const kept: Partial<MergeQueueRow> = { ...existing?.data };
      for (const field of FED_OPTIONAL_FIELDS) delete kept[field];
      // The author is recorded only when a seat worker creates the row, and it
      // never changes (hand-overs keep it). A row created by the term, or one
      // created before authors were recorded, never gets one: its owner may
      // have arrived by hand-over, so reviewer auto-start falls back to a card.
      const authorChatId = existing
        ? existing.data.authorChatId
        : deps.seats.memberships(chatId).some((m) => m.seat === seatId && m.role === 'worker')
          ? chatId
          : undefined;
      const data: MergeQueueRow = {
        ...kept,
        ...live,
        // A PR Watch title is never blank; keep a hand title only when it is.
        ...(!live.title && existing?.data.title ? { title: existing.data.title } : {}),
        ...(readySince !== undefined ? { readySince } : {}),
        ...(authorChatId ? { authorChatId } : {}),
      };
      // Write only on a state transition: the readiness label's wording alone
      // rides along with the next real change rather than adding a revision.
      // A resumed Watch always clears its watch-lost label.
      if (
        existing &&
        !isWatchLost(existing.data) &&
        isDeepStrictEqual(transition(existing.data), transition(data))
      )
        return [];
      return [{ key, data }];
    });
  }

  return {
    /** One published observation. Failures are logged and never thrown to PR Watch. */
    observed(view: PrMonitorObservation): void {
      try {
        apply(view);
      } catch (error) {
        log.error('PR Watch observation could not update the Merge queue', {
          stage: 'seat_feed',
          code: error instanceof SeatError ? error.code : 'seat_feed_failed',
          subscriptionId: view.subscription.id,
          conversationId: view.subscription.conversationId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
    /**
     * The seat reassigned the PR to this Watch's chat and PR Watch made it the
     * owner Watch (moved there, or already there): the Merge queue row of
     * the new owner's seat passes to it from whoever held it, keeping hand-set
     * fields, then its evidence applies. `from`: the chat a moved Watch left,
     * which no longer watches. Failures are logged, never thrown.
     */
    ownerAssigned(view: PrMonitorObservation, from?: string): void {
      const key = keyOf(view);
      const to = view.subscription.conversationId;
      try {
        if (from) watchers.get(key)?.delete(from);
        const seatId = deps.seats.feedSeat(to);
        if (seatId)
          write(
            seatId,
            'PR Watch: the seat reassigned the PR; row handed to its new owner',
            (rows) => {
              const row = rows.get(key);
              return row && row.data.ownerChatId !== to
                ? [{ key, data: { ...row.data, ownerChatId: to } }]
                : [];
            },
          );
        apply(view);
      } catch (error) {
        log.error('Reassigned PR Watch could not update the Merge queue', {
          stage: 'seat_feed',
          code: error instanceof SeatError ? error.code : 'seat_feed_failed',
          subscriptionId: view.subscription.id,
          conversationId: to,
          ...(from ? { from } : {}),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
    /**
     * A chat was deleted: close every row it owns now. Deletion stops its
     * Watches without publishing, so the published hook never sees it.
     */
    chatDeleted(chatId: string): void {
      // Its Watches ended unpublished: it is no successor for anyone's rows.
      for (const [key, chats] of watchers) {
        chats.delete(chatId);
        if (!chats.size) watchers.delete(key);
      }
      try {
        releaseRows(chatId, 'deleted');
      } catch (error) {
        log.error('Merge queue rows of a deleted chat could not be closed', {
          stage: 'seat_feed_delete',
          code: error instanceof SeatError ? error.code : 'seat_feed_failed',
          conversationId: chatId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
    /**
     * Reconcile from stored observations only (no GitHub read), after start
     * and when seat membership changes: a newly registered worker's PRs appear,
     * a removed worker's rows close, and rows of stopped Watches close. Every
     * stored observation is applied by lifecycle (open evidence only from
     * running Watches), so a row closed by hand never returns from a stopped one.
     */
    sync(views: Iterable<PrMonitorObservation>): void {
      const all = [...views];
      // Rebuild the running-Watch index from the stored subscriptions, so a
      // Watch that ended without publishing (deleted or stopped chat) drops out,
      // and know every running Watch before replaying: a retired owner replayed
      // before its successor then hands its rows over instead of closing them.
      watchers.clear();
      for (const view of all) noteWatcher(view);
      try {
        handOverRetired(() => true);
      } catch (error) {
        log.error('Merge queue hand-over of retired owners failed', {
          stage: 'seat_feed_sync',
          code: error instanceof SeatError ? error.code : 'seat_feed_failed',
          error: error instanceof Error ? error.message : String(error),
        });
      }
      for (const view of all) this.observed(view);
      try {
        closeRows(
          'PR Watch: owner chat left the seat',
          (row, seatId) => deps.seats.feedSeat(row.data.ownerChatId!) !== seatId,
        );
      } catch (error) {
        log.error('Merge queue membership reconciliation failed', {
          stage: 'seat_feed_sync',
          code: error instanceof SeatError ? error.code : 'seat_feed_failed',
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}
export type SeatPrFeed = ReturnType<typeof createSeatPrFeed>;

/** Live state of a chat from the Mitzo runtime. */
export interface SeatChatRuntimeSource {
  activity(chatId: string): SessionActivity | undefined;
  session(
    chatId: string,
  ):
    { title: string | null; telosItemId: string | null; lastActivityAt: number | null } | undefined;
  /** Context use and compactions (readChatContext); null when unknown. */
  context(chatId: string): ChatContextReading | null;
}
/** A chat's live state: busy, idle or offline, last activity and title. */
export type WorkerLiveState = Pick<SeatWorkerRuntime, 'state' | 'lastActivityAt' | 'title'>;
export function chatRuntimeState(source: SeatChatRuntimeSource, chatId: string): WorkerLiveState {
  const activity = source.activity(chatId);
  const session = source.session(chatId);
  return {
    state: !activity
      ? 'offline'
      : activity.state === 'working' || activity.state === 'waiting' || activity.state === 'init'
        ? 'busy'
        : 'idle',
    lastActivityAt: activity?.lastEventAt ?? session?.lastActivityAt ?? null,
    title: session?.title ?? activity?.title ?? null,
  };
}

/** Workers read with each worker's live runtime state and owned PRs (never stored). */
export function withWorkerRuntime<L extends StoredSeatLedgerName>(
  seats: SeatStore,
  source: SeatChatRuntimeSource,
  seatId: string,
  view: SeatLedgerView<L>,
): SeatLedgerView<L> {
  if (view.ledger !== 'workers') return view;
  const queue = seats.ledger(seatId, 'merge_queue').entries;
  const runtime: Record<string, SeatWorkerRuntime> = {};
  for (const entry of (view as SeatLedgerView<'workers'>).entries) {
    const chatId = entry.data.chatId;
    const owned = queue.filter((row) => row.data.ownerChatId === chatId).map((row) => row.key);
    runtime[chatId] = {
      chatId,
      ...chatRuntimeState(source, chatId),
      context: source.context(chatId),
      telosItemId: entry.data.telosItemId ?? source.session(chatId)?.telosItemId ?? null,
      prs: [...new Set([...owned, ...(entry.data.prs ?? [])])],
      predecessors: seats.workerPredecessors(chatId),
    };
  }
  return { ...view, runtime };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Needs you: one item per owner chat that is idle or offline while its
 * gate-ready PRs wait, with a one-tap jump to that chat. A PR counts after it
 * has been ready for MERGE_READY_GRACE_MS (so a wake in flight can land first)
 * and only while its PR Watch evidence is current.
 */
export function mergeReadyItems(input: {
  seatId: string;
  seats: SeatStore;
  runtime: SeatChatRuntimeSource;
  /** False when the owner's Watch for this PR is stopped, failing or stale. */
  watchCurrent(ownerChatId: string, repo: string, pr: number): boolean;
  termChats: ReadonlySet<string>;
  workerChats: ReadonlySet<string>;
  now: number;
}): NeedsYouItem[] {
  const owners = new Map<string, MergeQueueEntry[]>();
  for (const row of input.seats.ledger(input.seatId, 'merge_queue').entries) {
    const { ownerChatId, gateReady, readySince, pr } = row.data;
    if (!ownerChatId || !gateReady || readySince === undefined) continue;
    if (input.now - readySince < MERGE_READY_GRACE_MS) continue;
    if (!input.watchCurrent(ownerChatId, pr.repo, pr.number)) continue;
    owners.set(ownerChatId, [...(owners.get(ownerChatId) ?? []), row]);
  }
  const items: NeedsYouItem[] = [];
  for (const [chatId, rows] of owners) {
    const live = chatRuntimeState(input.runtime, chatId);
    if (live.state === 'busy') continue;
    const since = Math.min(...rows.map((row) => row.data.readySince!));
    const prs = rows
      .map((row) => `#${row.data.pr.number}${row.data.title ? ` ${row.data.title}` : ''}`)
      .sort();
    items.push({
      id: `merge-ready:${input.seatId}:${chatId}`,
      kind: 'merge_ready',
      title: `Owner ${live.state}: ${plural(rows.length, 'PR')} ready to merge`,
      detail: `${prs.slice(0, 5).join(', ')}${prs.length > 5 ? ` and ${prs.length - 5} more` : ''}. PR Watch reports each gate-ready on its head; merge only through the exact-head gate, which also checks review-thread resolution.`,
      relation: input.termChats.has(chatId)
        ? 'seat'
        : input.workerChats.has(chatId)
          ? 'worker'
          : 'unlinked',
      chat: { id: chatId, title: live.title, href: `/chat/${encodeURIComponent(chatId)}` },
      createdAt: since,
      ageMs: Math.max(0, input.now - since),
      expiresAt: null,
      expiresInMs: null,
      respond: null,
      inboxHref: null,
    });
  }
  return items;
}
