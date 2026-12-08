import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  SEAT_RETENTION,
  type SeatLedgerEntry,
  type SeatLedgerEntryData,
  type StoredSeatLedgerName,
} from '@mitzo/protocol';
import { LIFECYCLE_AUTHOR, SeatError, type SeatStore } from './seat-store.js';
import { retryPendingSnapshots, type SeatSnapshotSink } from './seat-snapshot.js';
import { ensureSeatTelosItem, SeatTelosItemError, type SeatTelosItems } from './seat-telos-item.js';
import { createLogger } from './logger.js';

const log = createLogger('seat-retention');

/**
 * Seat ledger retention (Dimitri, 6 Dec 2026: "We don't want the ledger to
 * grow indefinitely"; details decided by the Mitzo CoS seat).
 *
 * Lifecycle: rows that are finished close by rule, attributed to `lifecycle`:
 * - merge_queue: a merged PR of the deployed repository closes when its merge
 *   commit is an ancestor of the running release's `source_commit`. Without a
 *   readable release nothing closes (fail safe). Other repositories, and rows
 *   without a merge commit, close a day after the merge; dropped rows a day
 *   after they were dropped.
 * - incidents: resolved incidents close 7 days after they were last written.
 * - workers: rows of deleted or archived chats close.
 * - decisions: a decision named by another's `supersedes` closes (the store
 *   does this at write time; the sweep covers rows written before it did).
 *
 * Compaction: old writes are archived to the seat's own Telos item, and only a
 * confirmed receipt (id, revision, matching sha256) lets the store replace them
 * with a checkpoint. Any uncertainty keeps every write and retries later.
 */
export const SEAT_HISTORY_ARCHIVE_SESSION = 'seat-retention';
export function seatHistoryFilename(seatId: string) {
  return `cos-seat-${seatId}-ledger-history.jsonl`;
}

type Close = { ledger: StoredSeatLedgerName; key: string; revision: number; reason: string };

export interface SeatRetentionDeps {
  seats: SeatStore;
  /** Telos artifact writer; without it compaction is blocked (archive_unavailable). */
  sink?: SeatSnapshotSink;
  /** Creates a seat's own Telos item on first need; without it a seat with none stays blocked. */
  items?: SeatTelosItems;
  /** The running release's source commit (release.txt); undefined when unknown. */
  deployedCommit?: string;
  /** The repository the running release is built from, as owner/name. */
  deployRepo: string;
  /** Is `sha` an ancestor of (or equal to) `commit`? undefined when Git can't tell. */
  isAncestor(sha: string, commit: string): Promise<boolean | undefined>;
  /** A chat that was deleted or archived: its workers rows close. */
  chatGone?(chatId: string): boolean;
  /** Rows of these ledgers closed (empty after a compaction). */
  changed?(seatId: string, ledgers: StoredSeatLedgerName[]): void;
  now?: () => number;
}

export function createSeatRetention(deps: SeatRetentionDeps) {
  const now = deps.now ?? Date.now;
  const reported = new Set<string>();
  const reportOnce = (key: string, message: string, detail: Record<string, unknown>) => {
    if (reported.has(key)) return;
    if (reported.size > 1000) reported.clear();
    reported.add(key);
    log.warn(message, detail);
  };

  async function mergeQueueCloses(
    seatId: string,
    rows: SeatLedgerEntry<'merge_queue'>[],
  ): Promise<Close[]> {
    const at = now();
    const closes: Close[] = [];
    for (const row of rows) {
      const data = row.data as SeatLedgerEntryData['merge_queue'];
      const close = (reason: string) =>
        closes.push({ ledger: 'merge_queue', key: row.key, revision: row.revision, reason });
      if (data.gate === 'dropped') {
        if (at - row.updatedAt >= SEAT_RETENTION.droppedMs) close(`${row.key} dropped`);
        continue;
      }
      if (data.gate !== 'merged') continue;
      const mergedAt = data.mergedAt ?? row.updatedAt;
      const deployed = data.pr.repo.toLowerCase() === deps.deployRepo.toLowerCase();
      if (!deployed || !data.mergedSha) {
        if (at - mergedAt >= SEAT_RETENTION.mergedWithoutDeployMs)
          close(`${row.key} merged${deployed ? ' (no merge commit recorded)' : ''}`);
        continue;
      }
      if (!deps.deployedCommit) {
        // Fail safe: without a readable release nothing closes as shipped. A
        // host without one (a standalone checkout) still closes the row after
        // 14 days, saying the deploy was never confirmed, so rows can't pile
        // up against the Merge queue cap.
        reportOnce('deploy_unknown', 'Merged rows wait: the running release commit is unknown', {
          stage: 'seat_retention_deploy',
          code: 'seat_deploy_unknown',
          seatId,
        });
        if (at - mergedAt >= SEAT_RETENTION.mergedUnconfirmedMs)
          close(`${row.key} merged; deploy not confirmed after 14 days (release unknown)`);
        continue;
      }
      const shipped = await deps.isAncestor(data.mergedSha, deps.deployedCommit);
      if (shipped) {
        close(`${row.key} shipped in release ${deps.deployedCommit.slice(0, 12)}`);
        continue;
      }
      if (shipped === undefined)
        reportOnce(`ancestry:${data.mergedSha}`, 'Could not tell whether a merge was deployed', {
          stage: 'seat_retention_deploy',
          code: 'seat_deploy_ancestry_unknown',
          seatId,
          key: row.key,
        });
      if (at - mergedAt >= SEAT_RETENTION.mergedUnconfirmedMs)
        close(`${row.key} merged; deploy not confirmed after 14 days`);
    }
    return closes;
  }

  function otherCloses(seatId: string): Close[] {
    const at = now();
    const closes: Close[] = [];
    for (const row of deps.seats.ledger(seatId, 'incidents').entries)
      if (row.data.status === 'resolved' && at - row.updatedAt >= SEAT_RETENTION.resolvedIncidentMs)
        closes.push({
          ledger: 'incidents',
          key: row.key,
          revision: row.revision,
          reason: `${row.key} resolved`,
        });
    if (deps.chatGone)
      for (const row of deps.seats.ledger(seatId, 'workers').entries)
        if (deps.chatGone(row.key))
          closes.push({
            ledger: 'workers',
            key: row.key,
            revision: row.revision,
            reason: `worker chat ${row.key} deleted or archived`,
          });
    const decisions = deps.seats.ledger(seatId, 'decisions').entries;
    const superseded = new Set(
      decisions
        .filter((row) => row.data.supersedes && row.data.supersedes !== row.key)
        .map((row) => row.data.supersedes!),
    );
    for (const row of decisions)
      if (superseded.has(row.key))
        closes.push({
          ledger: 'decisions',
          key: row.key,
          revision: row.revision,
          reason: `${row.key} superseded`,
        });
    return closes;
  }

  /** Close the planned rows, one revision per ledger, skipping rows changed since. */
  function apply(seatId: string, closes: Close[]): Map<StoredSeatLedgerName, number> {
    const closed = new Map<StoredSeatLedgerName, number>();
    for (const ledger of new Set(closes.map((close) => close.ledger))) {
      const planned = closes.filter((close) => close.ledger === ledger);
      const count = deps.seats.transact(() => {
        const view = deps.seats.ledger(seatId, ledger);
        const current = new Map(view.entries.map((row) => [row.key, row.revision]));
        // A row rewritten after the decision is judged again on the next sweep.
        const still = planned.filter((close) => current.get(close.key) === close.revision);
        if (!still.length) return 0;
        const receipt = deps.seats.append({
          seatId,
          ledger,
          chatId: LIFECYCLE_AUTHOR,
          system: LIFECYCLE_AUTHOR,
          expectedRevision: view.revision,
          requestId: randomUUID(),
          source: `Retention: ${still.map((close) => close.reason).join('; ')}`.slice(0, 500),
          entries: still.map((close) => ({ key: close.key, op: 'close' as const })),
        });
        return receipt.status === 'appended' ? still.length : 0;
      });
      if (count) closed.set(ledger, count);
    }
    return closed;
  }

  /** Apply the lifecycle rules to every active seat. Failures are logged per seat. */
  async function sweep(): Promise<{ closed: number; failed: string[] }> {
    let closed = 0;
    const failed: string[] = [];
    for (const seat of deps.seats.seats()) {
      try {
        const closes = [
          ...(await mergeQueueCloses(seat.id, deps.seats.ledger(seat.id, 'merge_queue').entries)),
          ...otherCloses(seat.id),
        ];
        const byLedger = closes.length ? apply(seat.id, closes) : new Map();
        if (byLedger.size) {
          for (const count of byLedger.values()) closed += count;
          // Closed Workers rows move membership: the caller re-syncs the Merge queue.
          deps.changed?.(seat.id, [...byLedger.keys()]);
        }
      } catch (error) {
        failed.push(seat.id);
        log.error('Seat lifecycle sweep failed', {
          stage: 'seat_retention_sweep',
          code: error instanceof SeatError ? error.code : 'seat_retention_failed',
          seatId: seat.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { closed, failed };
  }

  /**
   * Compact one seat's old writes. Fail closed: nothing is deleted unless the
   * archive receipt names an artifact revision whose sha256 matches the bytes.
   */
  function compact(seatId: string): { status: string; code?: string; writes?: number } {
    let plan: ReturnType<SeatStore['compactionPlan']>;
    try {
      plan = deps.seats.compactionPlan(seatId);
    } catch (error) {
      return failed(seatId, 'plan_failed', error);
    }
    if (plan.status === 'blocked' && plan.code === 'no_telos_item' && deps.items) {
      // The seat's own item is created on first need, never linked by hand.
      try {
        ensureSeatTelosItem(deps.seats, seatId, deps.items);
        plan = deps.seats.compactionPlan(seatId);
      } catch (error) {
        return failed(
          seatId,
          error instanceof SeatTelosItemError ? 'telos_item_unavailable' : 'plan_failed',
          error,
        );
      }
    }
    if (plan.status === 'nothing_due') {
      record(seatId, 'nothing_due');
      return { status: 'nothing_due' };
    }
    if (plan.status === 'blocked') {
      record(seatId, 'blocked', plan.code);
      reportOnce(`blocked:${seatId}:${plan.code}`, 'Seat ledger compaction is blocked', {
        stage: 'seat_compaction',
        code: `seat_compaction_${plan.code}`,
        seatId,
      });
      return { status: 'blocked', code: plan.code };
    }
    if (!deps.sink) {
      record(seatId, 'blocked', 'archive_unavailable');
      return { status: 'blocked', code: 'archive_unavailable' };
    }
    const bytes = Buffer.from(plan.jsonl, 'utf8');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    // The same plan always uses the same request, so an uncertain save is
    // retried as itself rather than as a second archive revision.
    const requestId = `seat-history-${createHash('sha256')
      .update(
        JSON.stringify([plan.seat, plan.ledgers.map((l) => [l.ledger, l.throughRevision]), sha256]),
      )
      .digest('hex')
      .slice(0, 32)}`;
    let receipt: { id: string; revision: number; sha256: string };
    try {
      receipt = deps.sink({
        itemId: plan.itemId,
        filename: seatHistoryFilename(plan.seat),
        title: `CoS seat ${plan.seat} compacted ledger writes`,
        bytes,
        sessionId: SEAT_HISTORY_ARCHIVE_SESSION,
        requestId,
      });
    } catch (error) {
      return failed(seatId, 'archive_failed', error);
    }
    if (
      !receipt ||
      typeof receipt.id !== 'string' ||
      !receipt.id ||
      !Number.isInteger(receipt.revision) ||
      receipt.revision < 1 ||
      receipt.sha256 !== sha256
    )
      return failed(seatId, 'archive_unconfirmed', new Error('Archive receipt did not match'));
    try {
      const { writes } = deps.seats.applyCompaction(plan, {
        itemId: plan.itemId,
        artifactId: receipt.id,
        revision: receipt.revision,
        sha256,
      });
      log.info('Seat ledger writes compacted', {
        stage: 'seat_compaction',
        seatId,
        writes,
        bytes: plan.bytes,
        throughTerm: plan.throughTerm,
        artifactId: receipt.id,
        artifactRevision: receipt.revision,
      });
      deps.changed?.(seatId, []);
      return { status: 'compacted', writes };
    } catch (error) {
      return failed(seatId, error instanceof SeatError ? error.code : 'compaction_failed', error);
    }
  }

  /** Record an outcome for Seat info; a recording failure is logged, never thrown. */
  function record(
    seatId: string,
    status: Parameters<SeatStore['recordCompaction']>[1],
    code?: string,
  ) {
    try {
      deps.seats.recordCompaction(seatId, status, code);
    } catch (recordError) {
      log.error('Seat compaction outcome could not be recorded', {
        stage: 'seat_compaction_record',
        code: 'seat_compaction_record_failed',
        seatId,
        status,
        error: recordError instanceof Error ? recordError.message : String(recordError),
      });
    }
  }

  function failed(seatId: string, code: string, error: unknown) {
    log.error('Seat ledger compaction failed; every write is kept', {
      stage: 'seat_compaction',
      code: `seat_compaction_${code}`,
      seatId,
      error: error instanceof Error ? error.message : String(error),
    });
    record(seatId, 'failed', code);
    return { status: 'failed', code };
  }

  /**
   * Every seat, archived ones included (their writes are history too). One
   * seat's failure is logged with its id and never skips the others.
   */
  function compactAll() {
    // Handover snapshots Telos couldn't take yet go first: compaction of
    // their terms' writes waits for them (fail closed).
    retryPending();
    return deps.seats.seats({ includeArchived: true }).map((seat) => {
      try {
        return { seat: seat.id, ...compact(seat.id) };
      } catch (error) {
        log.error('Seat ledger compaction failed; every write is kept', {
          stage: 'seat_compaction',
          code: 'seat_compaction_failed',
          seatId: seat.id,
          error: error instanceof Error ? error.message : String(error),
        });
        return { seat: seat.id, status: 'failed', code: 'compaction_failed' };
      }
    });
  }

  /** Retry pending handover snapshots; one failure never stops the others. */
  function retryPending() {
    if (!deps.sink || !deps.items) return { saved: 0, pending: 0, changed: [] as string[] };
    try {
      const result = retryPendingSnapshots({
        seats: deps.seats,
        sink: deps.sink,
        items: deps.items,
        now,
      });
      for (const seatId of result.changed) deps.changed?.(seatId, []);
      return result;
    } catch (error) {
      log.error('Pending seat snapshots could not be read', {
        stage: 'seat_snapshot_retry',
        code: 'seat_store_unavailable',
        error: error instanceof Error ? error.message : String(error),
      });
      return { saved: 0, pending: 0, changed: [] as string[] };
    }
  }

  return { sweep, compact, compactAll, retryPending };
}
export type SeatRetention = ReturnType<typeof createSeatRetention>;

/** Run git; resolves its exit code (0 success), or undefined when it did not run. */
type GitRun = (args: string[]) => Promise<number | undefined>;
function runGit(repoRoot: string): GitRun {
  return (args) =>
    new Promise((resolve) => {
      execFile('git', ['-C', repoRoot, ...args], { timeout: 10_000 }, (error) => {
        if (!error) resolve(0);
        else {
          const code = (error as { code?: unknown }).code;
          resolve(typeof code === 'number' ? code : undefined);
        }
      });
    });
}

/**
 * Is `sha` contained in `commit`? true/false, undefined only when Git can't
 * answer. The release clone holds `commit` and its whole history, so a merge
 * commit missing from it (any PR merged after the release was built) is not
 * an ancestor: that is a plain `false`, not an uncertain answer.
 */
export function gitIsAncestor(repoRoot: string, git: GitRun = runGit(repoRoot)) {
  return async (sha: string, commit: string): Promise<boolean | undefined> => {
    if (!/^[a-f0-9]{7,64}$/.test(sha) || !/^[a-f0-9]{40}$/.test(commit)) return undefined;
    // Without the release commit itself nothing can be judged.
    if ((await git(['cat-file', '-e', `${commit}^{commit}`])) !== 0) return undefined;
    if ((await git(['cat-file', '-e', `${sha}^{commit}`])) !== 0) return false;
    const code = await git(['merge-base', '--is-ancestor', sha, commit]);
    return code === 0 ? true : code === 1 ? false : undefined;
  };
}
