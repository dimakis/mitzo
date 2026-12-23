import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import Database from 'better-sqlite3';
import { createLogger } from './logger.js';
import {
  SEAT_CHARTER_MAX_CHARS,
  SEAT_LEDGER_ROW_CAPS,
  SEAT_RETENTION,
  resolveSeatCharter,
  type SeatLedgerCheckpoint,
  type SeatLedgerStorage,
  MERGE_QUEUE_PR_WATCH_FIELDS,
  SEAT_LEDGER_ENTRY_EXAMPLES,
  describeSeatLedgerEntry,
  DEFAULT_SEAT_ROTATION_POLICY,
  DEFAULT_SEAT_WORKER_ROTATION_POLICY,
  DEFAULT_SEAT_WORKER_RETIREMENT_POLICY,
  DEFAULT_SEAT_SEEDS,
  SEAT_ADDRESS_PREFIX,
  SEAT_ID_PATTERN,
  STORED_SEAT_LEDGERS,
  SeatRepositories,
  SeatRotationPolicy,
  SeatWorkerRotationPolicy,
  SeatWorkerRetirementPolicy,
  SeatReviewerAutoStartPolicy,
  type SeatWorkerRetirement,
  type SeatWorkerRetirementReason,
  type SeatWorkerFlushOutcome,
  type SeatRepository,
  mergeQueueKey,
  seatHandoverId,
  seatLabelPolicy,
  seatLedgerEntrySchemas,
  type SeatChatRole,
  type SeatCreateInput,
  type SeatHistoryCounts,
  type SeatLedgerEntryData,
  type SeatRotation,
  type SeatRotationMoves,
  type SeatRotationReceipt,
  type SeatRotationState,
  type SeatRotationTrigger,
  type SeatUpdateInput,
  type SeatBindingRequest,
  type SeatChatMembership,
  type SeatClass,
  type SeatLabel,
  type SeatPredecessor,
  type SeatPredecessorInput,
  type SeatLedgerEntry,
  type SeatLedgerEntryInput,
  type SeatLedgerView,
  type SeatLedgerWrite,
  type SeatRecord,
  type SeatSnapshotPending,
  type SeatSnapshotReceipt,
  type SeatTerm,
  type StoredSeatLedgerName,
} from '@mitzo/protocol';

/** Stable, user-safe refusal codes. Messages never echo entry payloads. */
/** A worker rotation's flush step (docs/features/worker-rotation.md). */
export interface WorkerFlushRecord {
  /** One per flush attempt; a deferred rotation re-flushes with the next. */
  attempt: number;
  /** The host prompt's delivery id, derived from the rotation and attempt. */
  deliveryId: string;
  requestedAt: number;
  /** The worker's Workers row revision before the prompt (null: no row). */
  rowRevision: number | null;
  outcome: SeatWorkerFlushOutcome | null;
  settledAt: number | null;
}

export type SeatErrorCode =
  | 'seat_not_found'
  | 'seat_invalid'
  | 'seat_exists'
  | 'seat_archived'
  | 'seat_in_use'
  | 'seat_revision_conflict'
  | 'seat_order_conflict'
  | 'seat_class_locked'
  | 'seat_merge_order_conflict'
  | 'seat_ambiguous'
  | 'seat_membership_missing'
  | 'seat_term_conflict'
  | 'seat_term_request_conflict'
  | 'ledger_reader_unauthorized'
  | 'ledger_writer_unauthorized'
  | 'ledger_derived'
  | 'ledger_revision_conflict'
  | 'ledger_request_conflict'
  | 'ledger_entry_invalid'
  | 'seat_term_missing'
  | 'seat_rotation_conflict'
  | 'worker_rotation_conflict'
  | 'worker_retire_conflict'
  | 'ledger_label_forbidden'
  | 'seat_label_conflict'
  | 'seat_term_held_elsewhere'
  | 'seat_already_member'
  | 'binding_not_found'
  | 'binding_not_pending'
  | 'binding_request_conflict'
  | 'seat_worker_elsewhere'
  | 'handover_ledgers_changed'
  | 'ledger_row_cap'
  | 'ledger_revision_compacted'
  | 'seat_compaction_conflict'
  | 'decision_not_found'
  | 'seat_charter_full';

export class SeatError extends Error {
  constructor(
    readonly code: SeatErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'SeatError';
  }
  toJSON() {
    return { status: 'refused', code: this.code, message: this.message, ...this.details };
  }
}

export type SeatRole = 'term' | 'former_term' | 'worker';
/** What brought an idle-retired worker back: it ran a turn, or reported its own row. */
export type SeatWorkerResumeCause = 'activity' | 'report';
export type LedgerRevisions = Record<StoredSeatLedgerName, number>;

/** A chat retirement effect of a Workers write (seat_worker_effects). */
export interface SeatWorkerEffect {
  id: number;
  seatId: string;
  revision: number;
  chatId: string;
  kind: 'retire' | 'reopen';
  writtenBy: string;
  attempts: number;
}

export interface AppendReceipt {
  /** unchanged: every entry matched the current rows, so no revision was written. */
  status: 'appended' | 'replayed' | 'unchanged';
  seat: string;
  ledger: StoredSeatLedgerName;
  revision: number;
  term: number;
  updatedBy: string;
  updatedAt: number;
  entries: number;
}

interface TermRow {
  seat_id: string;
  term: number;
  chat_id: string;
  started_at: number;
  ended_at: number | null;
  reason: string;
  ledger_revisions: string | null;
  snapshot: string | null;
  pending_snapshot?: string | null;
}
/** A handover snapshot rendered at handover and kept here until Telos saves it. */
export interface PendingSeatSnapshot {
  seatId: string;
  term: number;
  markdown: string;
  requestId: string;
  sessionId: string;
  since: number;
  attempts: number;
  lastAttemptAt: number;
  code: string;
}
type StoredPendingSnapshot = Omit<PendingSeatSnapshot, 'seatId' | 'term'>;
interface WriteRow {
  seat_id: string;
  ledger: StoredSeatLedgerName;
  revision: number;
  term: number;
  updated_by: string;
  updated_at: number;
  source: string;
  entries: string;
}

const seatId = SEAT_ID_PATTERN;
/** Words `/api/seats/<word>` routes use; a seat id can't shadow them. */
export const RESERVED_SEAT_IDS = new Set(['chat', 'order', 'bindings']);
/** Tables whose rows make a seat's history; a seat with any of them can't be deleted. */
const HISTORY_TABLES = [
  ['seat_terms', 'terms'],
  ['seat_ledger_writes', 'ledgerWrites'],
  ['seat_chat_history', 'chats'],
  ['seat_predecessors', 'predecessors'],
  ['seat_binding_requests', 'bindingRequests'],
] as const;
export type { SeatHistoryCounts };

/** A readable, stable id from a title: "Health CoS" -> "health-cos". */
export function seatIdFromTitle(title: string): string {
  const slug = title
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  if (!slug) return 'seat';
  return RESERVED_SEAT_IDS.has(slug) ? `${slug}-seat` : slug;
}
const HISTORY_LIMIT = 50;
/** Stable UUID-shaped id derived from a seed (a sub-write of one request). */
function derivedRequestId(seed: string) {
  const hex = createHash('sha256').update(seed).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
/** Author of a change made by the signed-in operator in the Mitzo UI. */
export const OPERATOR_AUTHOR = 'operator';
/**
 * Author of Merge queue rows filled from PR Watch observations (slice 5). Only
 * host composition writes as it (`system: 'pr-watch'`), never tool input, and
 * only Merge queue rows keyed by their own PR.
 */
export const PR_WATCH_AUTHOR = 'pr-watch';
/** Merge queue fields only PR Watch sets; other writers keep the row's values. */
export const PR_WATCH_FIELDS = [
  'threads',
  'mergeable',
  'gateReady',
  'readySince',
  'ownerChatId',
  'authorChatId',
  'openedAt',
  'gateLabel',
  'mergedSha',
  'mergedAt',
] as const;
/**
 * Author of rows closed by a retention rule (seat-retention.ts): a merged PR
 * that shipped, a resolved incident past its window, a superseded decision or
 * a worker whose chat is gone. Host composition only; it closes, never writes.
 */
export const LIFECYCLE_AUTHOR = 'lifecycle';
/**
 * Author of writes made by worker rotation and retirement (docs/features/worker-rotation.md):
 * closing a retired worker's row and moving the owner of Merge queue rows it
 * held. Host composition only (`system: 'rotation'`), never tool input; it
 * changes nothing else about a Merge queue row.
 */
export const ROTATION_AUTHOR = 'rotation';
/** Compaction outcomes kept per seat for Seat info and health. */
const COMPACTION_LOG_LIMIT = 50;
/** One archive revision stays well under Telos's 5 MB artifact limit. */
export const COMPACTION_BATCH_BYTES = 4_000_000;
/** The single pre-permanent seat slice 1 shipped; folded into `mitzo` when empty. */
const LEGACY_SEAT_ID = 'chief-of-staff';

interface SeatRow {
  id: string;
  title: string;
  telos_item_id: string;
  created_at: number;
  scope: string;
  seat_class: SeatClass;
  permanent: number;
  sort: number;
  charter: string | null;
  worker_charter: string | null;
  repositories: string | null;
  archived_at: number | null;
  readable_labels: string | null;
  rotation: string | null;
  worker_rotation: string | null;
  worker_retirement: string | null;
  reviewer_auto_start: string | null;
  symposium_profile_id: string | null;
  revision: number;
}
interface BindingRow {
  id: string;
  seat_id: string;
  chat_id: string;
  role: 'term' | 'worker';
  worker_role: string | null;
  reason: string;
  predecessors: string;
  requested_at: number;
  status: SeatBindingRequest['status'];
  decided_at: number | null;
  result: string | null;
}
function binding(row: BindingRow): SeatBindingRequest {
  return {
    id: row.id,
    seat: row.seat_id,
    chatId: row.chat_id,
    role: row.role,
    workerRole: row.worker_role,
    reason: row.reason,
    predecessors: JSON.parse(row.predecessors),
    requestedAt: row.requested_at,
    status: row.status,
    decidedAt: row.decided_at,
    result: row.result ? JSON.parse(row.result) : null,
  };
}

function term(row: TermRow): SeatTerm {
  return {
    term: row.term,
    chatId: row.chat_id,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    reason: row.reason,
    ledgerRevisions: row.ledger_revisions ? JSON.parse(row.ledger_revisions) : null,
    snapshot: row.snapshot ? JSON.parse(row.snapshot) : null,
    snapshotPending: pendingStatus(row.pending_snapshot),
  };
}
function pendingStatus(raw: string | null | undefined): SeatSnapshotPending | null {
  if (!raw) return null;
  // The markdown stays on the host; reads carry only its status.
  const { since, attempts, lastAttemptAt, code } = JSON.parse(raw) as StoredPendingSnapshot;
  return { since, attempts, lastAttemptAt, code };
}
function write(row: WriteRow): SeatLedgerWrite {
  return {
    ledger: row.ledger,
    seat: row.seat_id,
    term: row.term,
    revision: row.revision,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
    source: row.source,
    entries: JSON.parse(row.entries),
  };
}

/**
 * Durable Chief of Staff seat state, outside any transcript.
 *
 * Ledger writes are append-only rows keyed by (seat, ledger, revision). A write
 * must name the revision it read; SQLite's primary key makes a concurrent
 * writer with the same expected revision fail rather than overwrite. Needs you
 * is not stored here: it is derived from the notification Inbox on read.
 */
export class SeatStore {
  private db: Database.Database;
  constructor(
    path: string,
    private now: () => number = Date.now,
  ) {
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS seats (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, telos_item_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS seat_terms (
        seat_id TEXT NOT NULL REFERENCES seats(id), term INTEGER NOT NULL,
        chat_id TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER,
        reason TEXT NOT NULL, ledger_revisions TEXT, snapshot TEXT, request_id TEXT,
        PRIMARY KEY (seat_id, term),
        UNIQUE (seat_id, request_id)
      );
      CREATE INDEX IF NOT EXISTS seat_terms_chat ON seat_terms(chat_id);
      CREATE TABLE IF NOT EXISTS seat_ledger_writes (
        seat_id TEXT NOT NULL REFERENCES seats(id), ledger TEXT NOT NULL,
        revision INTEGER NOT NULL, term INTEGER NOT NULL, updated_by TEXT NOT NULL,
        updated_at INTEGER NOT NULL, source TEXT NOT NULL, entries TEXT NOT NULL,
        request_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
        PRIMARY KEY (seat_id, ledger, revision),
        UNIQUE (seat_id, request_id)
      );
      CREATE TABLE IF NOT EXISTS seat_ledger_rows (
        seat_id TEXT NOT NULL REFERENCES seats(id), ledger TEXT NOT NULL, key TEXT NOT NULL,
        revision INTEGER NOT NULL, updated_by TEXT NOT NULL, updated_at INTEGER NOT NULL,
        source TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY (seat_id, ledger, key)
      );
      CREATE INDEX IF NOT EXISTS seat_ledger_rows_worker ON seat_ledger_rows(ledger, key);
      CREATE TABLE IF NOT EXISTS seat_rotations (
        id TEXT PRIMARY KEY, seat_id TEXT NOT NULL REFERENCES seats(id),
        from_term INTEGER NOT NULL, from_chat_id TEXT NOT NULL, trigger TEXT NOT NULL,
        reason TEXT NOT NULL, state TEXT NOT NULL, new_chat_id TEXT,
        term_request_id TEXT NOT NULL, plan TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, next_attempt_at INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, receipt TEXT, moves TEXT,
        subject TEXT NOT NULL DEFAULT 'term', subject_chat_id TEXT
      );
      CREATE TABLE IF NOT EXISTS seat_rotation_authority (
        seat_id TEXT PRIMARY KEY REFERENCES seats(id), auth TEXT NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS seat_checkins (
        seat_id TEXT NOT NULL REFERENCES seats(id), timer_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL, delivery_id TEXT NOT NULL, updated_at INTEGER NOT NULL,
        delivered INTEGER NOT NULL DEFAULT 0, skipped INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (seat_id, timer_id)
      );
      CREATE TABLE IF NOT EXISTS seat_predecessors (
        seat_id TEXT NOT NULL REFERENCES seats(id), chat_id TEXT NOT NULL, name TEXT NOT NULL,
        note TEXT NOT NULL, recorded_at INTEGER NOT NULL,
        PRIMARY KEY (seat_id, chat_id)
      );
      CREATE TABLE IF NOT EXISTS seat_binding_requests (
        id TEXT PRIMARY KEY, seat_id TEXT NOT NULL REFERENCES seats(id), chat_id TEXT NOT NULL,
        role TEXT NOT NULL, worker_role TEXT, reason TEXT NOT NULL, predecessors TEXT NOT NULL,
        fingerprint TEXT NOT NULL, requested_at INTEGER NOT NULL, status TEXT NOT NULL,
        decided_at INTEGER, result TEXT
      );
      CREATE INDEX IF NOT EXISTS seat_binding_requests_chat ON seat_binding_requests(chat_id);
      CREATE TABLE IF NOT EXISTS seat_chat_history (
        seat_id TEXT NOT NULL REFERENCES seats(id), chat_id TEXT NOT NULL,
        joined_at INTEGER NOT NULL,
        PRIMARY KEY (seat_id, chat_id)
      );
      CREATE INDEX IF NOT EXISTS seat_chat_history_chat ON seat_chat_history(chat_id);
      CREATE TABLE IF NOT EXISTS seat_worker_starts (
        seat_id TEXT NOT NULL REFERENCES seats(id), chat_id TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        PRIMARY KEY (seat_id, chat_id)
      );
      CREATE TABLE IF NOT EXISTS seat_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS seat_ledger_checkpoints (
        seat_id TEXT NOT NULL REFERENCES seats(id), ledger TEXT NOT NULL,
        through_revision INTEGER NOT NULL, through_term INTEGER NOT NULL,
        last_updated_by TEXT NOT NULL, last_updated_at INTEGER NOT NULL,
        compacted_at INTEGER NOT NULL, writes INTEGER NOT NULL, bytes INTEGER NOT NULL,
        archive TEXT NOT NULL,
        PRIMARY KEY (seat_id, ledger)
      );
      CREATE TABLE IF NOT EXISTS seat_compactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, seat_id TEXT NOT NULL REFERENCES seats(id),
        at INTEGER NOT NULL, status TEXT NOT NULL, code TEXT, writes INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS seat_compactions_seat ON seat_compactions(seat_id, id);
      CREATE TABLE IF NOT EXISTS seat_worker_lineage (
        seat_id TEXT NOT NULL REFERENCES seats(id), from_chat_id TEXT PRIMARY KEY,
        to_chat_id TEXT, rotation_id TEXT, reason TEXT NOT NULL, at INTEGER NOT NULL,
        -- The retired row as it was (JSON {data, label}) and a later resume, so an
        -- idle-retired worker comes back unchanged when it is messaged.
        row TEXT, resumed_at INTEGER, resumed_by TEXT
      );
      CREATE INDEX IF NOT EXISTS seat_worker_lineage_to ON seat_worker_lineage(to_chat_id);
      -- A chat that consented to work for a seat: the operator registered it
      -- (or approved its binding), rotation made it a successor, or it reported
      -- its own Workers row. Only such a chat is retired when its row is
      -- closed; a term cannot retire an arbitrary chat by adding and closing it.
      CREATE TABLE IF NOT EXISTS seat_worker_vouches (
        seat_id TEXT NOT NULL REFERENCES seats(id), chat_id TEXT NOT NULL,
        via TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (seat_id, chat_id)
      );
      -- Chat retirement effects of Workers writes, recorded in the write's own
      -- transaction so none is lost across a restart: 'retire' when the term or
      -- operator closes another chat's row, 'reopen' when it re-adds one.
      CREATE TABLE IF NOT EXISTS seat_worker_effects (
        id INTEGER PRIMARY KEY AUTOINCREMENT, seat_id TEXT NOT NULL REFERENCES seats(id),
        revision INTEGER NOT NULL, chat_id TEXT NOT NULL, kind TEXT NOT NULL,
        written_by TEXT NOT NULL, at INTEGER NOT NULL, state TEXT NOT NULL,
        code TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER,
        settled_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS seat_worker_effects_state ON seat_worker_effects(state, id);
    `);
    // Vouches for workers registered before vouches were recorded: operator
    // and rotation writes, own reports and approved worker bindings that are
    // still in the history (once; compaction may already have pruned some).
    if (!this.db.prepare("SELECT 1 FROM seat_meta WHERE key='worker_vouches_backfilled'").get())
      this.db.transaction(() => {
        const vouch = this.db.prepare(
          'INSERT OR IGNORE INTO seat_worker_vouches (seat_id, chat_id, via, at) VALUES (?,?,?,?)',
        );
        for (const row of this.db
          .prepare(
            "SELECT seat_id, updated_by, updated_at, entries FROM seat_ledger_writes WHERE ledger='workers'",
          )
          .all() as Array<{
          seat_id: string;
          updated_by: string;
          updated_at: number;
          entries: string;
        }>)
          for (const entry of JSON.parse(row.entries) as Array<{ key: string; op: string }>) {
            if (entry.op !== 'upsert') continue;
            const via =
              row.updated_by === OPERATOR_AUTHOR
                ? 'operator'
                : row.updated_by === ROTATION_AUTHOR
                  ? 'rotation'
                  : row.updated_by === entry.key
                    ? 'self'
                    : null;
            if (via) vouch.run(row.seat_id, entry.key, via, row.updated_at);
          }
        for (const row of this.db
          .prepare(
            "SELECT seat_id, chat_id, decided_at, requested_at FROM seat_binding_requests WHERE role='worker' AND status IN ('approved','already_bound')",
          )
          .all() as Array<{
          seat_id: string;
          chat_id: string;
          decided_at: number | null;
          requested_at: number;
        }>)
          vouch.run(row.seat_id, row.chat_id, 'binding', row.decided_at ?? row.requested_at);
        this.db
          .prepare("INSERT INTO seat_meta (key, value) VALUES ('worker_vouches_backfilled', ?)")
          .run(String(this.now()));
      })();
    // Backfill durable join history from terms and every workers write so far.
    this.db.exec(
      'INSERT OR IGNORE INTO seat_chat_history (seat_id, chat_id, joined_at) SELECT seat_id, chat_id, started_at FROM seat_terms',
    );
    for (const row of this.db
      .prepare("SELECT seat_id, updated_at, entries FROM seat_ledger_writes WHERE ledger='workers'")
      .all() as Array<{ seat_id: string; updated_at: number; entries: string }>)
      for (const entry of JSON.parse(row.entries) as Array<{ key: string; op: string }>)
        if (entry.op === 'upsert') this.recordJoin(row.seat_id, entry.key, row.updated_at);
    // Slice 3 columns on databases created by slice 1.
    const add = (table: string, column: string, definition: string) => {
      const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      if (!columns.some((entry) => entry.name === column))
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    };
    add('seats', 'scope', "TEXT NOT NULL DEFAULT ''");
    add('seats', 'seat_class', "TEXT NOT NULL DEFAULT 'work'");
    add('seats', 'permanent', 'INTEGER NOT NULL DEFAULT 0');
    add('seats', 'sort', 'INTEGER NOT NULL DEFAULT 1000');
    add('seat_ledger_rows', 'label', "TEXT NOT NULL DEFAULT 'work'");
    // Seat charters: null means the built-in default (seat-charter.ts).
    add('seats', 'charter', 'TEXT');
    add('seats', 'worker_charter', 'TEXT');
    // Slice 6: user-managed seats. Null policy columns mean the class defaults.
    add('seats', 'archived_at', 'INTEGER');
    add('seats', 'readable_labels', 'TEXT');
    add('seats', 'rotation', 'TEXT');
    add('seats', 'symposium_profile_id', 'TEXT');
    add('seats', 'revision', 'INTEGER NOT NULL DEFAULT 0');
    // A handover snapshot Telos could not take yet (seat-snapshot.ts retries it).
    add('seat_terms', 'pending_snapshot', 'TEXT');
    // Worker rotation (docs/features/worker-rotation.md): one table, two
    // subjects. The seat-wide slice 4 indexes would make a worker rotation block
    // the term's, so they are replaced by term-only and worker-only indexes
    // (CREATE ... IF NOT EXISTS cannot change an existing index's WHERE clause).
    // Worker rotation policy (JSON SeatWorkerRotationPolicy); null follows the default.
    add('seats', 'worker_rotation', 'TEXT');
    add('seat_rotations', 'subject', "TEXT NOT NULL DEFAULT 'term'");
    add('seat_rotations', 'subject_chat_id', 'TEXT');
    // The worker flush step's record (JSON WorkerFlushRecord); null before it.
    add('seat_rotations', 'flush', 'TEXT');
    // Worker retirement policy (JSON SeatWorkerRetirementPolicy); null follows the default.
    add('seats', 'worker_retirement', 'TEXT');
    // Read-only reviewer auto-start (JSON SeatReviewerAutoStartPolicy); null is off.
    add('seats', 'reviewer_auto_start', 'TEXT');
    this.db.exec(`
      DROP INDEX IF EXISTS seat_rotations_open;
      DROP INDEX IF EXISTS seat_rotations_from;
      CREATE UNIQUE INDEX IF NOT EXISTS seat_rotations_term_open ON seat_rotations(seat_id)
        WHERE subject='term' AND state NOT IN ('completed','superseded');
      CREATE UNIQUE INDEX IF NOT EXISTS seat_rotations_term_from ON seat_rotations(seat_id, from_term)
        WHERE subject='term' AND state <> 'superseded';
      CREATE UNIQUE INDEX IF NOT EXISTS seat_worker_rotations_open ON seat_rotations(subject_chat_id)
        WHERE subject='worker' AND state NOT IN ('completed','superseded');
      CREATE UNIQUE INDEX IF NOT EXISTS seat_worker_rotations_from ON seat_rotations(from_chat_id)
        WHERE subject='worker' AND state <> 'superseded';
    `);
    // Owned repositories (JSON SeatRepository[]); null reads as none.
    const hadRepositories = (
      this.db.prepare('PRAGMA table_info(seats)').all() as { name: string }[]
    ).some((entry) => entry.name === 'repositories');
    add('seats', 'repositories', 'TEXT');
    // Once, when the column arrives: a store seeded before it gives the Mitzo
    // default seat its seed repositories (it sequences dimakis/mitzo today),
    // unless the operator renamed or archived it.
    if (!hadRepositories)
      for (const seed of DEFAULT_SEAT_SEEDS)
        if (seed.repositories.length)
          this.db
            .prepare(
              'UPDATE seats SET repositories=? WHERE id=? AND title=? AND archived_at IS NULL AND repositories IS NULL',
            )
            .run(JSON.stringify(seed.repositories), seed.id, seed.title);
    // Rotation default 65% (7 Dec 2026, was 75%). Every edit used to store the
    // policy it was shown, so seats that never chose a threshold hold the old
    // default verbatim. Return those to "follow the default" once. A stored
    // value is indistinguishable from an operator who picked 75 by hand; the
    // decision is to follow Dimitri's new default, and an operator can set
    // 75 again in Manage seats.
    if (!this.db.prepare("SELECT 1 FROM seat_meta WHERE key='rotation_default_65'").get())
      this.db
        .transaction(() => {
          this.db
            .prepare('UPDATE seats SET rotation=NULL WHERE rotation=?')
            .run(JSON.stringify({ mode: 'auto', contextPercent: 75 }));
          this.db
            .prepare("INSERT INTO seat_meta (key, value) VALUES ('rotation_default_65', ?)")
            .run(String(this.now()));
        })
        .immediate();
  }

  /**
   * The rotation column for a policy: null means "follow the default", so a
   * later change of the default reaches the seat. Choosing the default itself
   * keeps following it.
   */
  private rotationColumn(policy: SeatRotationPolicy | null): string | null {
    if (!policy || isDeepStrictEqual(policy, DEFAULT_SEAT_ROTATION_POLICY)) return null;
    return JSON.stringify(policy);
  }

  /** The worker_rotation column: null follows the default, as for terms. */
  private workerRotationColumn(input: unknown): string | null {
    const parsed = SeatWorkerRotationPolicy.safeParse(input);
    if (!parsed.success)
      throw new SeatError(
        'seat_invalid',
        'Worker rotation is auto, manual or off, at a whole percentage from 50 to 90',
        { field: 'workerRotation', min: 50, max: 90 },
      );
    return isDeepStrictEqual(parsed.data, DEFAULT_SEAT_WORKER_ROTATION_POLICY)
      ? null
      : JSON.stringify(parsed.data);
  }

  /** The worker_retirement column: null follows the default, as for rotation. */
  private workerRetirementColumn(input: unknown): string | null {
    const parsed = SeatWorkerRetirementPolicy.safeParse(input);
    if (!parsed.success)
      throw new SeatError(
        'seat_invalid',
        'Worker retirement is auto or off, after 30 minutes to 7 days without activity',
        { field: 'workerRetirement', min: 30, max: 7 * 24 * 60 },
      );
    return isDeepStrictEqual(parsed.data, DEFAULT_SEAT_WORKER_RETIREMENT_POLICY)
      ? null
      : JSON.stringify(parsed.data);
  }

  /** The reviewer_auto_start column: null is off. */
  private reviewerAutoStartColumn(input: unknown): string | null {
    if (input === null) return null;
    const parsed = SeatReviewerAutoStartPolicy.safeParse(input);
    if (!parsed.success)
      throw new SeatError(
        'seat_invalid',
        'Reviewer auto-start needs an account {accountId, provider, profileRevision, model}, at most 3 concurrent reviewers, 5 to 240 idle minutes and a card lapse of 5 minutes to 1 day',
        { field: 'reviewerAutoStart' },
      );
    return JSON.stringify(parsed.data);
  }

  /**
   * Which active seat sequences landing turns in each repository (lower-cased
   * key). A seat's context uses it to name the merge-order owner of shared
   * repositories.
   */
  mergeOrderOwners(): Map<string, { seat: string; title: string; termChatId: string | null }> {
    const owners = new Map<string, { seat: string; title: string; termChatId: string | null }>();
    for (const seat of this.seats())
      if (seat.archivedAt === null)
        for (const entry of seat.repositories)
          if (entry.mergeOrder)
            owners.set(entry.repo.toLowerCase(), {
              seat: seat.id,
              title: seat.title,
              termChatId: seat.currentTerm?.chatId ?? null,
            });
    return owners;
  }

  /** At most one active seat sequences landing turns per repository. */
  private assertMergeOrder(id: string, repositories: readonly SeatRepository[]) {
    if (!repositories.some((entry) => entry.mergeOrder)) return;
    const owners = this.mergeOrderOwners();
    for (const entry of repositories) {
      if (!entry.mergeOrder) continue;
      const held = owners.get(entry.repo.toLowerCase());
      if (held && held.seat !== id)
        throw new SeatError(
          'seat_merge_order_conflict',
          `The ${held.title} seat already sequences landing turns in ${entry.repo}; turn it off there first`,
          { seat: id, repo: entry.repo, heldBy: held.seat },
        );
    }
  }

  /** Seats whose stored repositories were reported unreadable (once per seat). */
  private readonly unreadableRepositories = new Set<string>();

  /** A stored list that no longer parses reads as none, reported once per seat. */
  private readRepositories(seatId: string, stored: string | null): SeatRepository[] {
    if (!stored) return [];
    let parsed: ReturnType<typeof SeatRepositories.safeParse> | undefined;
    let causeType: string | undefined;
    try {
      parsed = SeatRepositories.safeParse(JSON.parse(stored));
    } catch (cause) {
      causeType = cause instanceof Error ? cause.name : typeof cause;
    }
    if (parsed?.success) return parsed.data;
    if (!this.unreadableRepositories.has(seatId)) {
      this.unreadableRepositories.add(seatId);
      repositoryLog.warn('Stored seat repositories are unreadable; reading them as none', {
        stage: 'seat_repositories_read',
        code: 'seat_repositories_invalid',
        seat: seatId,
        ...(causeType ? { causeType } : {}),
      });
    }
    return [];
  }

  private repositoriesFor(input: readonly SeatRepository[]): SeatRepository[] {
    const parsed = SeatRepositories.safeParse(input);
    if (!parsed.success)
      throw new SeatError(
        'seat_invalid',
        'Repositories must be owner/name, each listed once, with at most 20 paths',
      );
    return parsed.data.map((entry) => ({
      repo: entry.repo,
      ...(entry.paths?.length ? { paths: entry.paths } : {}),
      ...(entry.mergeOrder ? { mergeOrder: true } : {}),
    }));
  }

  /**
   * Seed the default seats (Mitzo, Work CoS, Personal CoS) once. Runs at
   * startup and is idempotent: after the first run the defaults are ordinary
   * seats, so an edit is kept and a deleted default is not recreated. A store
   * from slice 3 already holds them and is only marked seeded. Slice 1's single
   * `chief-of-staff` seat is folded into `mitzo` only when it never held a
   * term, a write or a request, so no history is lost; otherwise it stays listed.
   */
  seedDefaultSeats(): SeatRecord[] {
    return this.db
      .transaction(() => {
        if (this.db.prepare("SELECT 1 FROM seat_meta WHERE key='defaults_seeded'").get())
          return this.seats();
        const legacy = this.db.prepare('SELECT * FROM seats WHERE id=?').get(LEGACY_SEAT_ID) as
          SeatRow | undefined;
        const used = (table: string) =>
          !!this.db.prepare(`SELECT 1 FROM ${table} WHERE seat_id=? LIMIT 1`).get(LEGACY_SEAT_ID);
        const legacyEmpty =
          !!legacy &&
          !['seat_terms', 'seat_ledger_writes', 'seat_binding_requests', 'seat_predecessors'].some(
            used,
          );
        // Defaults come first; seats that existed before seeding keep their order after them.
        const defaults = DEFAULT_SEAT_SEEDS.map((definition) => definition.id);
        this.db
          .prepare(
            `UPDATE seats SET sort=sort+? WHERE id NOT IN (${defaults.map(() => '?').join(',')})`,
          )
          .run(defaults.length, ...defaults);
        // Slice 3 stores already hold the defaults: INSERT OR IGNORE keeps them as they are.
        const insert = this.db.prepare(
          `INSERT OR IGNORE INTO seats (id, title, telos_item_id, created_at, scope, seat_class, permanent, sort, repositories)
           VALUES (?,?,?,?,?,?,1,?,?)`,
        );
        DEFAULT_SEAT_SEEDS.forEach((definition, index) =>
          insert.run(
            definition.id,
            definition.title,
            definition.id === 'mitzo' && legacyEmpty ? legacy!.telos_item_id : '',
            this.now(),
            definition.scope,
            definition.seatClass,
            index,
            JSON.stringify(definition.repositories),
          ),
        );
        if (legacyEmpty) this.db.prepare('DELETE FROM seats WHERE id=?').run(LEGACY_SEAT_ID);
        this.db
          .prepare("INSERT INTO seat_meta (key, value) VALUES ('defaults_seeded', ?)")
          .run(String(this.now()));
        return this.seats();
      })
      .immediate();
  }

  /** Set the Telos item that receives this seat's handover snapshots. */
  setSnapshotItem(id: string, telosItemId: string): SeatRecord {
    this.seat(id);
    this.db
      .prepare('UPDATE seats SET telos_item_id=?, revision=revision+1 WHERE id=?')
      .run(telosItemId, id);
    return this.seat(id);
  }

  /**
   * Record the seat's own provisioned Telos item only if it still has none,
   * so a concurrent provisioning or the operator's own choice is never
   * overwritten. Returns the seat's item after the call. Not an operator
   * edit, so the seat revision is unchanged.
   */
  claimSnapshotItem(id: string, telosItemId: string): string {
    this.seat(id);
    this.db
      .prepare("UPDATE seats SET telos_item_id=? WHERE id=? AND telos_item_id=''")
      .run(telosItemId, id);
    return this.seat(id).telosItemId!;
  }

  /** Handover snapshots kept on this host because Telos couldn't take them yet. */
  pendingSnapshots(seatId?: string): PendingSeatSnapshot[] {
    const rows = (
      seatId
        ? this.db
            .prepare(
              'SELECT seat_id, term, pending_snapshot FROM seat_terms WHERE seat_id=? AND pending_snapshot IS NOT NULL ORDER BY term',
            )
            .all(seatId)
        : this.db
            .prepare(
              'SELECT seat_id, term, pending_snapshot FROM seat_terms WHERE pending_snapshot IS NOT NULL ORDER BY seat_id, term',
            )
            .all()
    ) as Array<{ seat_id: string; term: number; pending_snapshot: string }>;
    return rows.map((row) => ({
      seatId: row.seat_id,
      term: row.term,
      ...(JSON.parse(row.pending_snapshot) as StoredPendingSnapshot),
    }));
  }

  /** A retry failed: count it, keep the snapshot. */
  recordPendingSnapshotFailure(seatId: string, term: number, code: string) {
    const row = this.db
      .prepare('SELECT pending_snapshot FROM seat_terms WHERE seat_id=? AND term=?')
      .get(seatId, term) as { pending_snapshot: string | null } | undefined;
    if (!row?.pending_snapshot) return;
    const stored = JSON.parse(row.pending_snapshot) as StoredPendingSnapshot;
    this.db
      .prepare(
        'UPDATE seat_terms SET pending_snapshot=? WHERE seat_id=? AND term=? AND pending_snapshot IS NOT NULL',
      )
      .run(
        JSON.stringify({
          ...stored,
          attempts: stored.attempts + 1,
          lastAttemptAt: this.now(),
          code,
        }),
        seatId,
        term,
      );
  }

  /** Telos saved a pending snapshot: record its receipt; compaction may then use it. */
  settlePendingSnapshot(seatId: string, term: number, receipt: SeatSnapshotReceipt): boolean {
    return (
      this.db
        .prepare(
          'UPDATE seat_terms SET snapshot=?, pending_snapshot=NULL WHERE seat_id=? AND term=? AND pending_snapshot IS NOT NULL AND ended_at IS NOT NULL',
        )
        .run(JSON.stringify(receipt), seatId, term).changes === 1
    );
  }

  predecessors(id: string): SeatPredecessor[] {
    this.seat(id);
    return (
      this.db
        .prepare('SELECT * FROM seat_predecessors WHERE seat_id=? ORDER BY recorded_at, chat_id')
        .all(id) as Array<{ chat_id: string; name: string; note: string; recorded_at: number }>
    ).map((row) => ({
      chatId: row.chat_id,
      name: row.name,
      note: row.note,
      recordedAt: row.recorded_at,
    }));
  }

  /** Record chats that held the role by hand before the seat existed. Idempotent per chat. */
  addPredecessors(id: string, entries: SeatPredecessorInput[]): SeatPredecessor[] {
    this.seat(id);
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO seat_predecessors (seat_id, chat_id, name, note, recorded_at) VALUES (?,?,?,?,?)',
    );
    const at = this.now();
    this.db.transaction(() => {
      entries.forEach((entry, index) =>
        insert.run(
          id,
          entry.chatId,
          entry.name.trim(),
          (entry.note ?? 'Manual pre-seat term; state was handed over by hand, no receipt').trim(),
          at + index,
        ),
      );
    })();
    return this.predecessors(id);
  }

  /** Every seat this chat has ever joined as a term or worker (survives removal). */
  joinedSeats(chatId: string): string[] {
    return (
      this.db
        .prepare('SELECT seat_id FROM seat_chat_history WHERE chat_id=? ORDER BY joined_at')
        .all(chatId) as { seat_id: string }[]
    ).map((row) => row.seat_id);
  }

  /**
   * A Workers row that is not in the current view is (re)created now: its
   * generation starts here. Durable apart from the write history, which
   * ledger compaction prunes; later reports never move it.
   */
  private recordWorkerStart(seatId: string, chatId: string, at: number) {
    const current = this.db
      .prepare("SELECT 1 FROM seat_ledger_rows WHERE seat_id=? AND ledger='workers' AND key=?")
      .get(seatId, chatId);
    if (current) return;
    this.db
      .prepare(
        'INSERT INTO seat_worker_starts (seat_id, chat_id, started_at) VALUES (?,?,?) ON CONFLICT(seat_id, chat_id) DO UPDATE SET started_at=excluded.started_at',
      )
      .run(seatId, chatId, at);
  }

  /**
   * Record a Workers write's consent and chat retirement effect (in the
   * write's transaction). An upsert by the operator, rotation or the chat
   * itself vouches for the chat. Closing another chat's row (term or
   * operator) queues its retirement; the reconciler retires it only when it
   * was vouched for. Re-adding a vouched chat (term or operator) queues a
   * reopen of a seat retirement. Host writers (retention, rotation) keep their
   * own lineage, and a chat's own write never retires or reopens it.
   */
  private noteWorkerEffect(
    seatId: string,
    revision: number,
    entry: { key: string; op: 'upsert' | 'close' },
    writer: { chatId: string; operator?: boolean; system?: string },
    at: number,
    created = false,
  ) {
    const self = entry.key === writer.chatId;
    if (entry.op === 'upsert') {
      const via = writer.operator
        ? 'operator'
        : writer.system === ROTATION_AUTHOR
          ? 'rotation'
          : self && !writer.system
            ? 'self'
            : null;
      if (via)
        this.db
          .prepare(
            'INSERT OR IGNORE INTO seat_worker_vouches (seat_id, chat_id, via, at) VALUES (?,?,?,?)',
          )
          .run(seatId, entry.key, via, at);
      if (!created || self || writer.system) return;
    } else if (self || writer.system) return;
    this.db
      .prepare(
        `INSERT INTO seat_worker_effects (seat_id, revision, chat_id, kind, written_by, at, state)
         VALUES (?,?,?,?,?,?,'pending')`,
      )
      .run(
        seatId,
        revision,
        entry.key,
        entry.op === 'close' ? 'retire' : 'reopen',
        writer.chatId,
        at,
      );
  }

  /** Whether this chat consented to work for the seat (see seat_worker_vouches). */
  workerVouched(seatId: string, chatId: string): boolean {
    return !!this.db
      .prepare('SELECT 1 FROM seat_worker_vouches WHERE seat_id=? AND chat_id=?')
      .get(seatId, chatId);
  }

  /** Chat retirement effects of Workers writes still to apply, oldest first. */
  pendingWorkerEffects(now: number): SeatWorkerEffect[] {
    return (
      this.db
        .prepare(
          `SELECT id, seat_id, revision, chat_id, kind, written_by, attempts FROM seat_worker_effects
            WHERE state='pending' AND (next_attempt_at IS NULL OR next_attempt_at<=?) ORDER BY id`,
        )
        .all(now) as Array<{
        id: number;
        seat_id: string;
        revision: number;
        chat_id: string;
        kind: 'retire' | 'reopen';
        written_by: string;
        attempts: number;
      }>
    ).map((row) => ({
      id: row.id,
      seatId: row.seat_id,
      revision: row.revision,
      chatId: row.chat_id,
      kind: row.kind,
      writtenBy: row.written_by,
      attempts: row.attempts,
    }));
  }

  /** The earliest retry of a pending effect, or null when none waits. */
  nextWorkerEffectAttempt(): number | null {
    const row = this.db
      .prepare(
        "SELECT MIN(next_attempt_at) AS at FROM seat_worker_effects WHERE state='pending' AND next_attempt_at IS NOT NULL",
      )
      .get() as { at: number | null };
    return row.at;
  }

  /** Settle an effect (done/skipped/abandoned), or count a failed attempt
   * and keep it pending until `retryAt`. */
  settleWorkerEffect(
    id: number,
    outcome:
      | { state: 'done' | 'skipped' | 'abandoned'; code: string }
      | { state: 'retry'; code: string; retryAt: number },
  ) {
    if (outcome.state === 'retry')
      this.db
        .prepare(
          "UPDATE seat_worker_effects SET attempts=attempts+1, code=?, next_attempt_at=? WHERE id=? AND state='pending'",
        )
        .run(outcome.code, outcome.retryAt, id);
    else
      this.db
        .prepare(
          `UPDATE seat_worker_effects SET state=?, code=?, settled_at=?,
             attempts=attempts+(CASE WHEN ?='abandoned' THEN 1 ELSE 0 END)
           WHERE id=? AND state='pending'`,
        )
        .run(outcome.state, outcome.code, this.now(), outcome.state, id);
  }

  private recordJoin(seatId: string, chatId: string, at: number) {
    this.db
      .prepare(
        'INSERT OR IGNORE INTO seat_chat_history (seat_id, chat_id, joined_at) VALUES (?,?,?)',
      )
      .run(seatId, chatId, at);
  }

  /**
   * Label policy for joining a seat (permanent-seats.md, 28 Nov). A personal
   * seat must never see work data, and a chat in both classes could carry work
   * ledgers into personal ones. So a chat stays in one class for life: once it
   * has joined a work seat it can't join a personal seat, and the reverse.
   * Work seats may still hold personal-labelled entries. History is durable,
   * so removing a worker doesn't clear it. One chat holds one current term.
   */
  assertCanJoin(id: string, chatId: string, role: 'term' | 'worker'): void {
    const seat = this.seat(id);
    this.assertActive(seat);
    const memberships = this.memberships(chatId);
    const other = this.joinedSeats(chatId).find(
      (joined) => joined !== seat.id && this.seat(joined).seatClass !== seat.seatClass,
    );
    if (other)
      throw new SeatError(
        'seat_label_conflict',
        seat.seatClass === 'personal'
          ? 'A chat that has seen work data cannot join a personal seat'
          : 'A chat that has been part of a personal seat cannot join a work seat',
        { seat: seat.id, chatId, conflictingSeat: other },
      );
    if (seat.currentTerm?.chatId === chatId)
      throw new SeatError('seat_already_member', 'This chat already holds the seat', {
        seat: seat.id,
        chatId,
      });
    if (role === 'worker') this.assertSingleWorkerSeat(seat.id, chatId);
    if (role === 'term') {
      const held = memberships.find((entry) => entry.seat !== seat.id && entry.role === 'term');
      if (held)
        throw new SeatError('seat_term_held_elsewhere', 'This chat already holds another seat', {
          seat: seat.id,
          chatId,
          heldSeat: held.seat,
        });
    }
  }

  /** Archived seats are read-only history: no terms, workers, requests or writes. */
  private assertActive(seat: SeatRecord) {
    if (seat.archivedAt !== null)
      throw new SeatError('seat_archived', 'This seat is archived; its history is read-only', {
        seat: seat.id,
      });
  }

  /**
   * A worker registers to one seat: its PRs and reports feed exactly one Merge
   * queue and Workers ledger. Remove it from the other seat first.
   */
  private assertSingleWorkerSeat(seatId: string, chatId: string) {
    const other = this.memberships(chatId).find(
      (entry) =>
        entry.seat !== seatId &&
        entry.role === 'worker' &&
        this.seat(entry.seat).archivedAt === null,
    );
    if (other)
      throw new SeatError(
        'seat_worker_elsewhere',
        'This chat is already a worker of another seat',
        {
          seat: seatId,
          chatId,
          workerSeat: other.seat,
        },
      );
  }

  /** Whether this chat is the current term or a registered worker of an
   * active (not archived) seat. Former terms are history, not members. */
  isActiveMember(chatId: string): boolean {
    return this.memberships(chatId).some(
      (entry) =>
        (entry.role === 'term' || entry.role === 'worker') &&
        this.seat(entry.seat).archivedAt === null,
    );
  }

  /** The seat whose Merge queue receives this chat's PRs: the seat it holds
   * the current term of, else the one seat it works for. */
  feedSeat(chatId: string): string | null {
    // An archived seat is read-only history: it receives no new PRs.
    const memberships = this.memberships(chatId).filter(
      (entry) => this.seat(entry.seat).archivedAt === null,
    );
    const term = memberships.find((entry) => entry.role === 'term');
    if (term) return term.seat;
    const workers = memberships.filter((entry) => entry.role === 'worker');
    if (workers.length) return workers.length === 1 ? workers[0]!.seat : null;
    // A former term still feeds its seat (routing's rule: it resolves to the
    // seat's current term) until its PR Watch moves with the rotation, so its
    // Merge queue rows and their hand-set fields are kept, not closed.
    const former = this.chatRole(chatId);
    return former?.role === 'former_term' &&
      former.currentChatId &&
      this.seat(former.seat).archivedAt === null
      ? former.seat
      : null;
  }

  /**
   * An agent asks to become a seat's term or worker. Nothing changes until the
   * operator decides. An exact retry returns the original request with its
   * current status; the same id for different content is refused.
   */
  requestBinding(input: {
    id: string;
    seatId: string;
    chatId: string;
    role: 'term' | 'worker';
    workerRole?: string;
    reason: string;
    predecessors?: SeatPredecessorInput[];
  }): { request: SeatBindingRequest; replayed: boolean } {
    const predecessors = input.predecessors ?? [];
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          input.seatId,
          input.chatId,
          input.role,
          input.workerRole?.trim() ?? null,
          input.reason.trim(),
          predecessors,
        ]),
      )
      .digest('hex');
    return this.db
      .transaction(() => {
        const prior = this.db
          .prepare('SELECT * FROM seat_binding_requests WHERE id=?')
          .get(input.id) as (BindingRow & { fingerprint: string }) | undefined;
        if (prior) {
          if (prior.fingerprint !== fingerprint)
            throw new SeatError(
              'binding_request_conflict',
              'requestId was already used for a different binding request',
              { requestId: input.id },
            );
          return { request: binding(prior), replayed: true };
        }
        // A chat that already holds the binding (seat-proposed, or registered by
        // the operator) gets a receipt, not an approval card nobody can resolve.
        const alreadyBound = this.holdsBinding(input.seatId, input.chatId, input.role);
        if (!alreadyBound) this.assertCanJoin(input.seatId, input.chatId, input.role);
        // As an approval would: the term's predecessor notes are still recorded.
        else if (input.role === 'term' && predecessors.length)
          this.addPredecessors(input.seatId, predecessors);
        const at = this.now();
        this.db
          .prepare(
            `INSERT INTO seat_binding_requests (id, seat_id, chat_id, role, worker_role, reason,
               predecessors, fingerprint, requested_at, status, decided_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            input.id,
            input.seatId,
            input.chatId,
            input.role,
            input.workerRole?.trim() || null,
            input.reason.trim().slice(0, 500),
            JSON.stringify(predecessors),
            fingerprint,
            at,
            alreadyBound ? 'already_bound' : 'pending',
            alreadyBound ? at : null,
          );
        return { request: this.bindingRequest(input.id), replayed: false };
      })
      .immediate();
  }

  /**
   * Whether the chat already holds what a binding request asks for: the seat's
   * current term, or (for a worker request) any current role in the seat. A
   * former term holds nothing, and an archived seat binds nobody (its requests
   * are refused or declined).
   */
  holdsBinding(seatId: string, chatId: string, role: 'term' | 'worker'): boolean {
    const seat = this.seat(seatId);
    if (seat.archivedAt !== null) return false;
    if (role === 'term') return seat.currentTerm?.chatId === chatId;
    return this.memberships(chatId).some(
      (entry) => entry.seat === seatId && (entry.role === 'term' || entry.role === 'worker'),
    );
  }

  /**
   * Close pending requests whose chat now holds the binding another way (a
   * seat proposal, an operator registration, a handover), including cards left
   * by earlier releases. Returns them so the caller settles their notices.
   */
  supersedeBoundBindingRequests(): SeatBindingRequest[] {
    return this.db
      .transaction(() => {
        const pending = this.db
          .prepare("SELECT * FROM seat_binding_requests WHERE status='pending'")
          .all() as BindingRow[];
        const bound = pending.filter((row) =>
          this.holdsBinding(row.seat_id, row.chat_id, row.role),
        );
        for (const row of bound) this.resolveAlreadyBound(row.id);
        return bound.map((row) => this.bindingRequest(row.id));
      })
      .immediate();
  }

  /**
   * Close one pending request as `already_bound`, recording a term request's
   * predecessors as its approval would have.
   */
  resolveAlreadyBound(id: string): SeatBindingRequest {
    return this.db.transaction(() => {
      const request = this.decideBinding(id, 'already_bound');
      if (request.role === 'term' && request.predecessors.length)
        this.addPredecessors(request.seat, request.predecessors);
      return request;
    })();
  }

  /**
   * Return an `already_bound` request to pending when its approval card could
   * not be settled, so the next sweep settles it again rather than leaving the
   * card open with nothing to act on.
   */
  reopenAlreadyBound(id: string): void {
    this.db
      .prepare(
        "UPDATE seat_binding_requests SET status='pending', decided_at=NULL WHERE id=? AND status='already_bound'",
      )
      .run(id);
  }

  bindingRequest(id: string): SeatBindingRequest {
    const row = this.db.prepare('SELECT * FROM seat_binding_requests WHERE id=?').get(id) as
      BindingRow | undefined;
    if (!row) throw new SeatError('binding_not_found', 'Binding request not found', { id });
    return binding(row);
  }

  /** Newest first, at most 50. */
  bindingRequests(filter: {
    seatId?: string;
    chatId?: string;
    pending?: boolean;
  }): SeatBindingRequest[] {
    const where: string[] = [];
    const args: string[] = [];
    if (filter.seatId) {
      where.push('seat_id=?');
      args.push(filter.seatId);
    }
    if (filter.chatId) {
      where.push('chat_id=?');
      args.push(filter.chatId);
    }
    if (filter.pending) where.push("status='pending'");
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    return (
      this.db
        .prepare(
          `SELECT * FROM seat_binding_requests ${clause} ORDER BY requested_at DESC LIMIT 50`,
        )
        .all(...args) as BindingRow[]
    ).map(binding);
  }

  /** Record the operator's decision. The caller applies an approval's effect first. */
  decideBinding(
    id: string,
    status: 'approved' | 'declined' | 'already_bound',
    result: SeatBindingRequest['result'] = null,
  ): SeatBindingRequest {
    const changed = this.db
      .prepare(
        "UPDATE seat_binding_requests SET status=?, decided_at=?, result=? WHERE id=? AND status='pending'",
      )
      .run(status, this.now(), result ? JSON.stringify(result) : null, id).changes;
    if (!changed)
      throw new SeatError('binding_not_pending', 'This request was already decided', {
        id,
        status: this.bindingRequest(id).status,
      });
    return this.bindingRequest(id);
  }

  /** The chat's seats and roles plus its binding requests (seat row, ⋯ menu). */
  chatMembership(chatId: string): SeatChatMembership {
    const memberships = this.memberships(chatId).map((entry) => {
      if (entry.role === 'worker') return entry;
      const row = this.db
        .prepare('SELECT MAX(term) AS term FROM seat_terms WHERE seat_id=? AND chat_id=?')
        .get(entry.seat, chatId) as { term: number | null };
      return row.term ? { ...entry, term: row.term } : entry;
    });
    return { chatId, memberships, requests: this.bindingRequests({ chatId }) };
  }

  close() {
    this.db.close();
  }

  /** Run a read-then-append as one write transaction (host feeds only). */
  transact<T>(work: () => T): T {
    return this.db.transaction(work).immediate();
  }

  /**
   * Create a seat. The id derives from the title when omitted and is made
   * unique (`health-cos`, `health-cos-2`); an explicit id that exists is
   * refused. New seats go last.
   */
  createSeat(input: {
    id?: string;
    title: string;
    telosItemId?: string | null;
    scope?: string;
    seatClass?: SeatClass;
    readableLabels?: SeatCreateInput['readableLabels'];
    rotation?: SeatRotationPolicy;
    workerRotation?: SeatWorkerRotationPolicy;
    workerRetirement?: SeatWorkerRetirementPolicy;
    reviewerAutoStart?: SeatReviewerAutoStartPolicy | null;
    symposiumProfileId?: string | null;
    charter?: string | null;
    workerCharter?: string | null;
    repositories?: SeatRepository[];
  }): SeatRecord {
    // Validated before the transaction, like the other policies.
    const reviewerAutoStart =
      input.reviewerAutoStart === undefined
        ? null
        : this.reviewerAutoStartColumn(input.reviewerAutoStart);
    const seatClass = input.seatClass ?? 'work';
    const repositories = this.repositoriesFor(input.repositories ?? []);
    const labels = this.labelPolicy(seatClass, input.readableLabels);
    const rotation = input.rotation ? this.rotationPolicy(input.rotation) : null;
    const workerRotation = input.workerRotation
      ? this.workerRotationColumn(input.workerRotation)
      : null;
    const workerRetirement = input.workerRetirement
      ? this.workerRetirementColumn(input.workerRetirement)
      : null;
    const title = input.title.trim();
    if (!title || title.length > 200)
      throw new SeatError('seat_invalid', 'A seat needs a title of up to 200 characters');
    if (input.id !== undefined && !seatId.test(input.id))
      throw new SeatError('seat_invalid', 'Seat id must be lowercase letters, digits or -');
    if (input.id !== undefined && RESERVED_SEAT_IDS.has(input.id))
      throw new SeatError('seat_invalid', `“${input.id}” is reserved; choose another seat id`);
    return this.db
      .transaction(() => {
        let id = input.id;
        if (id === undefined) {
          const base = seatIdFromTitle(title);
          id = base;
          for (let n = 2; this.db.prepare('SELECT 1 FROM seats WHERE id=?').get(id); n += 1)
            id = `${base}-${n}`;
        }
        this.assertMergeOrder(id, repositories);
        const created = this.db
          .prepare(
            `INSERT OR IGNORE INTO seats (id, title, telos_item_id, created_at, scope, seat_class,
               sort, readable_labels, rotation, symposium_profile_id, charter, worker_charter,
               repositories, worker_rotation, worker_retirement)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            id,
            title,
            input.telosItemId ?? '',
            this.now(),
            input.scope?.trim() ?? '',
            seatClass,
            this.nextSort(),
            JSON.stringify(labels),
            this.rotationColumn(rotation),
            input.symposiumProfileId ?? null,
            input.charter?.trim() || null,
            input.workerCharter?.trim() || null,
            JSON.stringify(repositories),
            workerRotation,
            workerRetirement,
          ).changes;
        if (!created) throw new SeatError('seat_exists', 'Seat already exists', { seat: id });
        if (reviewerAutoStart !== null)
          this.db
            .prepare('UPDATE seats SET reviewer_auto_start=? WHERE id=?')
            .run(reviewerAutoStart, id);
        return this.seat(id);
      })
      .immediate();
  }

  private nextSort(): number {
    return (
      this.db.prepare('SELECT COALESCE(MAX(sort), -1) + 1 AS next FROM seats').get() as {
        next: number;
      }
    ).next;
  }

  private labelPolicy(seatClass: SeatClass, labels?: readonly SeatLabel[] | null): SeatLabel[] {
    const policy = seatLabelPolicy(seatClass, labels);
    if (!policy)
      throw new SeatError(
        'seat_invalid',
        seatClass === 'personal'
          ? 'A personal seat reads personal data only'
          : 'A work seat reads work data, and may also read personal data',
        { seatClass },
      );
    return policy;
  }

  private rotationPolicy(input: unknown): SeatRotationPolicy {
    const parsed = SeatRotationPolicy.safeParse(input);
    if (!parsed.success)
      throw new SeatError('seat_invalid', 'Rotation is auto or manual, at 50–90% context');
    return parsed.data;
  }

  /** Rows that make up the seat's history (terms, writes, chats, requests). */
  historyCounts(id: string): SeatHistoryCounts {
    this.seat(id);
    return Object.fromEntries(
      HISTORY_TABLES.map(([table, key]) => [
        key,
        (
          this.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE seat_id=?`).get(id) as {
            n: number;
          }
        ).n,
      ]),
    ) as unknown as SeatHistoryCounts;
  }

  /**
   * Rename or edit a seat. The class changes only while the seat has no
   * history: a seat that has held work data must never become personal, and
   * chats that joined it keep the class they joined. The label policy stays
   * within the class ceiling. A stale `expectedRevision` is refused.
   */
  updateSeat(id: string, input: SeatUpdateInput): SeatRecord {
    return this.db
      .transaction(() => {
        const seat = this.seat(id);
        if (input.expectedRevision !== undefined && input.expectedRevision !== seat.revision)
          throw new SeatError('seat_revision_conflict', 'The seat changed; reread it', {
            seat: id,
            revision: seat.revision,
          });
        const seatClass = input.seatClass ?? seat.seatClass;
        if (
          seatClass !== seat.seatClass &&
          Object.values(this.historyCounts(id)).some((count) => count > 0)
        )
          throw new SeatError(
            'seat_class_locked',
            'This seat already has history, so its class (work or personal) can’t change. Create a new seat instead',
            { seat: id, seatClass: seat.seatClass },
          );
        const labels = this.labelPolicy(
          seatClass,
          input.readableLabels ?? (seatClass === seat.seatClass ? seat.readableLabels : null),
        );
        const title = input.title?.trim() ?? seat.title;
        if (!title || title.length > 200)
          throw new SeatError('seat_invalid', 'A seat needs a title of up to 200 characters');
        const repositories =
          input.repositories === undefined
            ? seat.repositories
            : this.repositoriesFor(input.repositories);
        if (seat.archivedAt === null) this.assertMergeOrder(id, repositories);
        // Supplied: an object replaces, null turns it off; omitted keeps it.
        if (input.reviewerAutoStart !== undefined)
          this.db
            .prepare('UPDATE seats SET reviewer_auto_start=? WHERE id=?')
            .run(this.reviewerAutoStartColumn(input.reviewerAutoStart), id);
        this.db
          .prepare(
            `UPDATE seats SET title=?, scope=?, seat_class=?, readable_labels=?, rotation=?,
               symposium_profile_id=?, telos_item_id=?, charter=?, worker_charter=?,
               repositories=?, worker_rotation=?, worker_retirement=?, revision=revision+1 WHERE id=?`,
          )
          .run(
            title,
            input.scope?.trim() ?? seat.scope,
            seatClass,
            JSON.stringify(labels),
            // Only a supplied policy is written; otherwise the stored column
            // (null = follow the default) is kept, so editing a title or the
            // Telos item never pins today's default.
            input.rotation
              ? this.rotationColumn(this.rotationPolicy(input.rotation))
              : (
                  this.db.prepare('SELECT rotation FROM seats WHERE id=?').get(id) as {
                    rotation: string | null;
                  }
                ).rotation,
            input.symposiumProfileId === undefined
              ? seat.symposiumProfileId
              : input.symposiumProfileId,
            input.telosItemId === undefined ? (seat.telosItemId ?? '') : (input.telosItemId ?? ''),
            // Charters: a string replaces, null restores the default, omitted keeps.
            input.charter === undefined ? seat.charter : (input.charter?.trim() ?? null),
            input.workerCharter === undefined
              ? seat.workerCharter
              : (input.workerCharter?.trim() ?? null),
            JSON.stringify(repositories),
            // As for the term policy: only a supplied policy is written.
            input.workerRotation
              ? this.workerRotationColumn(input.workerRotation)
              : (
                  this.db.prepare('SELECT worker_rotation FROM seats WHERE id=?').get(id) as {
                    worker_rotation: string | null;
                  }
                ).worker_rotation,
            input.workerRetirement
              ? this.workerRetirementColumn(input.workerRetirement)
              : (
                  this.db.prepare('SELECT worker_retirement FROM seats WHERE id=?').get(id) as {
                    worker_retirement: string | null;
                  }
                ).worker_retirement,
            id,
          );
        return this.seat(id);
      })
      .immediate();
  }

  /**
   * Archive a seat: its current term ends (read-only history, ledger revisions
   * recorded), pending binding requests are declined, and it leaves the active
   * list. Ledgers stay readable to its former terms and workers. Idempotent.
   */
  archiveSeat(id: string): { seat: SeatRecord; declined: SeatBindingRequest[] } {
    return this.db
      .transaction(() => {
        const seat = this.seat(id);
        if (seat.archivedAt !== null) return { seat, declined: [] };
        const at = this.now();
        if (seat.currentTerm)
          this.db
            .prepare(
              'UPDATE seat_terms SET ended_at=?, ledger_revisions=? WHERE seat_id=? AND term=?',
            )
            .run(at, JSON.stringify(this.ledgerRevisions(id)), id, seat.currentTerm.term);
        const pending = this.bindingRequests({ seatId: id, pending: true });
        this.db
          .prepare(
            "UPDATE seat_binding_requests SET status='declined', decided_at=?, result=NULL WHERE seat_id=? AND status='pending'",
          )
          .run(at, id);
        this.db
          .prepare('UPDATE seats SET archived_at=?, revision=revision+1 WHERE id=?')
          .run(at, id);
        return {
          seat: this.seat(id),
          declined: pending.map((request) => this.bindingRequest(request.id)),
        };
      })
      .immediate();
  }

  /** Restore an archived seat to the end of the active list, without a term. */
  unarchiveSeat(id: string): SeatRecord {
    return this.db
      .transaction(() => {
        const seat = this.seat(id);
        if (seat.archivedAt === null) return seat;
        // A worker of an archived seat may have joined another seat since.
        // Restoring would put it in two active seats, so its PRs would feed
        // neither Merge queue: refuse until it is removed from one of them.
        for (const row of this.ledger(id, 'workers').entries) {
          const other = this.memberships(row.key).find(
            (entry) =>
              entry.seat !== id &&
              entry.role === 'worker' &&
              this.seat(entry.seat).archivedAt === null,
          );
          if (other)
            throw new SeatError(
              'seat_worker_elsewhere',
              'A worker of this seat now works for another seat; remove it from one seat first',
              { seat: id, chatId: row.key, workerSeat: other.seat },
            );
        }
        // An archived seat releases its merge order; another seat may hold it now.
        this.assertMergeOrder(id, seat.repositories);
        this.db
          .prepare('UPDATE seats SET archived_at=NULL, sort=?, revision=revision+1 WHERE id=?')
          .run(this.nextSort(), id);
        return this.seat(id);
      })
      .immediate();
  }

  /**
   * Delete a seat that never held anything. Any term, ledger write, joined
   * chat, predecessor or binding request is history: the seat is refused and
   * should be archived instead.
   */
  deleteSeat(id: string): void {
    this.db
      .transaction(() => {
        const history = this.historyCounts(id);
        const inUse = () =>
          new SeatError(
            'seat_in_use',
            history.terms
              ? `This seat has ${history.terms} term${history.terms === 1 ? '' : 's'}. Archive it instead to keep its history`
              : 'This seat has history. Archive it instead to keep it',
            { seat: id, history },
          );
        if (Object.values(history).some((count) => count > 0)) throw inUse();
        try {
          // Rotation consent and check-in counters are settings, not history:
          // a seat that never held a term is deleted with them.
          this.db.prepare('DELETE FROM seat_rotation_authority WHERE seat_id=?').run(id);
          this.db.prepare('DELETE FROM seat_checkins WHERE seat_id=?').run(id);
          this.db.prepare('DELETE FROM seat_worker_starts WHERE seat_id=?').run(id);
          this.db.prepare('DELETE FROM seat_worker_vouches WHERE seat_id=?').run(id);
          this.db.prepare('DELETE FROM seat_worker_effects WHERE seat_id=?').run(id);
          // Compaction outcomes are status, not history (a seat with compacted
          // writes has terms, so it never reaches here).
          this.db.prepare('DELETE FROM seat_compactions WHERE seat_id=?').run(id);
          this.db.prepare('DELETE FROM seats WHERE id=?').run(id);
        } catch (error) {
          // A table added later (for example rotation state) still references it.
          if ((error as { code?: string }).code === 'SQLITE_CONSTRAINT_FOREIGNKEY') throw inUse();
          throw error;
        }
      })
      .immediate();
  }

  /**
   * Reorder the active seats. `order` must name every active seat exactly
   * once, so a list read before another change is refused rather than applied
   * partially. Archived seats keep their relative order after the active ones.
   */
  reorderSeats(order: readonly string[]): SeatRecord[] {
    return this.db
      .transaction(() => {
        const active = this.seats().map((seat) => seat.id);
        const archived = this.seats({ includeArchived: true })
          .filter((seat) => seat.archivedAt !== null)
          .map((seat) => seat.id);
        if (
          new Set(order).size !== order.length ||
          order.length !== active.length ||
          order.some((id) => !active.includes(id))
        )
          throw new SeatError('seat_order_conflict', 'The seat list changed; reread and reorder', {
            seats: active,
          });
        const update = this.db.prepare('UPDATE seats SET sort=? WHERE id=?');
        [...order, ...archived].forEach((id, index) => update.run(index, id));
        return this.seats();
      })
      .immediate();
  }

  /** Active seats in order; `includeArchived` appends archived seats (Manage seats). */
  seats(options: { includeArchived?: boolean } = {}): SeatRecord[] {
    const where = options.includeArchived ? '' : 'WHERE archived_at IS NULL';
    return (
      this.db
        .prepare(
          `SELECT id FROM seats ${where} ORDER BY archived_at IS NOT NULL, sort, created_at, id`,
        )
        .all() as { id: string }[]
    ).map((row) => this.seat(row.id));
  }

  seat(id: string): SeatRecord {
    const row = this.db.prepare('SELECT * FROM seats WHERE id=?').get(id) as SeatRow | undefined;
    if (!row) throw new SeatError('seat_not_found', 'Seat not found', { seat: id });
    const current = this.db
      .prepare(
        'SELECT * FROM seat_terms WHERE seat_id=? AND ended_at IS NULL ORDER BY term DESC LIMIT 1',
      )
      .get(id) as TermRow | undefined;
    const stored = row.readable_labels ? (JSON.parse(row.readable_labels) as SeatLabel[]) : null;
    const rotation = row.rotation
      ? SeatRotationPolicy.safeParse(JSON.parse(row.rotation))
      : undefined;
    // An unreadable stored policy reads as the default, like the term policy.
    const workerRotation = row.worker_rotation
      ? SeatWorkerRotationPolicy.safeParse(JSON.parse(row.worker_rotation))
      : undefined;
    const workerRetirement = row.worker_retirement
      ? SeatWorkerRetirementPolicy.safeParse(JSON.parse(row.worker_retirement))
      : undefined;
    // An unreadable reviewer policy reads as off: it fails closed to the card.
    const reviewerAutoStart = row.reviewer_auto_start
      ? SeatReviewerAutoStartPolicy.safeParse(JSON.parse(row.reviewer_auto_start))
      : undefined;
    return {
      id: row.id,
      title: row.title,
      scope: row.scope,
      seatClass: row.seat_class,
      // A stored policy outside the class ceiling reads as the class alone.
      readableLabels:
        seatLabelPolicy(row.seat_class, stored) ??
        seatLabelPolicy(row.seat_class, [row.seat_class])!,
      rotation: rotation?.success ? rotation.data : { ...DEFAULT_SEAT_ROTATION_POLICY },
      workerRotation: workerRotation?.success
        ? workerRotation.data
        : { ...DEFAULT_SEAT_WORKER_ROTATION_POLICY },
      workerRetirement: workerRetirement?.success
        ? workerRetirement.data
        : { ...DEFAULT_SEAT_WORKER_RETIREMENT_POLICY },
      reviewerAutoStart: reviewerAutoStart?.success ? reviewerAutoStart.data : null,
      symposiumProfileId: row.symposium_profile_id || null,
      order: row.sort,
      archivedAt: row.archived_at ?? null,
      revision: row.revision ?? 0,
      telosItemId: row.telos_item_id || null,
      charter: row.charter ?? null,
      workerCharter: row.worker_charter ?? null,
      repositories: this.readRepositories(row.id, row.repositories),
      createdAt: row.created_at,
      currentTerm: current ? term(current) : null,
    };
  }

  terms(id: string): SeatTerm[] {
    this.seat(id);
    return (
      this.db.prepare('SELECT * FROM seat_terms WHERE seat_id=? ORDER BY term').all(id) as TermRow[]
    ).map(term);
  }

  /**
   * The current revision of each ledger: its newest write, or its checkpoint
   * when every write up to it was compacted. Revisions never move backwards.
   */
  ledgerRevisions(id: string): LedgerRevisions {
    const rows = this.db
      .prepare(
        `SELECT ledger, MAX(revision) AS revision FROM (
           SELECT ledger, revision FROM seat_ledger_writes WHERE seat_id=?
           UNION ALL SELECT ledger, through_revision FROM seat_ledger_checkpoints WHERE seat_id=?
         ) GROUP BY ledger`,
      )
      .all(id, id) as { ledger: StoredSeatLedgerName; revision: number }[];
    const result = Object.fromEntries(
      STORED_SEAT_LEDGERS.map((name) => [name, 0]),
    ) as LedgerRevisions;
    for (const row of rows) result[row.ledger] = row.revision;
    return result;
  }

  /**
   * The term a start request created, with the term it replaced. Used to replay
   * an exact retry; a different chat under the same requestId is refused.
   */
  termRequest(
    seatId: string,
    requestId: string,
    chatId: string,
  ): { term: SeatTerm; previous: SeatTerm | null } | undefined {
    const row = this.db
      .prepare('SELECT * FROM seat_terms WHERE seat_id=? AND request_id=?')
      .get(seatId, requestId) as TermRow | undefined;
    if (!row) return undefined;
    if (row.chat_id !== chatId)
      throw new SeatError(
        'seat_term_request_conflict',
        'requestId was already used to start a different term',
        { seat: seatId, requestId },
      );
    // The replaced term ended in the same transaction. A term that ended
    // earlier (at archive, before a restore) was not replaced by this one.
    const previous = this.db
      .prepare('SELECT * FROM seat_terms WHERE seat_id=? AND term=? AND ended_at=?')
      .get(seatId, row.term - 1, row.started_at) as TermRow | undefined;
    return { term: term(row), previous: previous ? term(previous) : null };
  }

  /**
   * Start a new term. `expectedTerm` is the term the caller believes is current
   * (0 for none); a mismatch is rejected so two rotations cannot both win. The
   * ending term records the ledger revisions it handed over and, when given,
   * the snapshot receipt. `expectedRevisions` (from the snapshot) must still be
   * current, otherwise the snapshot would not describe the handed-over state.
   * `requestId` makes the start idempotent: an exact retry returns the same term.
   */
  startTerm(input: {
    seatId: string;
    chatId: string;
    reason: string;
    expectedTerm: number;
    requestId: string;
    expectedRevisions?: LedgerRevisions;
    snapshot?: SeatSnapshotReceipt;
    /** Telos couldn't take the snapshot: keep it on the ending term for retry. */
    pendingSnapshot?: { markdown: string; requestId: string; sessionId: string; code: string };
  }): SeatTerm {
    return this.db
      .transaction(() => {
        const seat = this.seat(input.seatId);
        const replay = this.termRequest(seat.id, input.requestId, input.chatId);
        if (replay) return replay.term;
        this.assertCanJoin(seat.id, input.chatId, 'term');
        const current = seat.currentTerm?.term ?? 0;
        if (current !== input.expectedTerm)
          throw new SeatError('seat_term_conflict', 'The seat term changed; reread the seat', {
            seat: seat.id,
            currentTerm: current,
          });
        const revisions = this.ledgerRevisions(seat.id);
        if (
          input.expectedRevisions &&
          STORED_SEAT_LEDGERS.some((name) => revisions[name] !== input.expectedRevisions![name])
        )
          throw new SeatError(
            'handover_ledgers_changed',
            'Ledgers changed after the snapshot; take a new snapshot',
            { seat: seat.id, ledgerRevisions: revisions },
          );
        const at = this.now();
        const pending: StoredPendingSnapshot | null =
          input.pendingSnapshot && !input.snapshot
            ? {
                markdown: input.pendingSnapshot.markdown,
                requestId: input.pendingSnapshot.requestId,
                sessionId: input.pendingSnapshot.sessionId,
                since: at,
                attempts: 1,
                lastAttemptAt: at,
                code: input.pendingSnapshot.code,
              }
            : null;
        if (seat.currentTerm)
          this.db
            .prepare(
              'UPDATE seat_terms SET ended_at=?, ledger_revisions=?, snapshot=?, pending_snapshot=? WHERE seat_id=? AND term=?',
            )
            .run(
              at,
              JSON.stringify(revisions),
              input.snapshot ? JSON.stringify(input.snapshot) : null,
              pending ? JSON.stringify(pending) : null,
              seat.id,
              current,
            );
        // Number from the last term ever held, not the current one: a restored
        // archived seat has no current term but keeps its earlier terms.
        const next =
          (
            this.db
              .prepare('SELECT COALESCE(MAX(term), 0) AS last FROM seat_terms WHERE seat_id=?')
              .get(seat.id) as { last: number }
          ).last + 1;
        this.db
          .prepare(
            'INSERT INTO seat_terms (seat_id, term, chat_id, started_at, reason, request_id) VALUES (?,?,?,?,?,?)',
          )
          .run(seat.id, next, input.chatId, at, input.reason.trim().slice(0, 500), input.requestId);
        this.recordJoin(seat.id, input.chatId, at);
        return this.seat(seat.id).currentTerm!;
      })
      .immediate();
  }

  /** Every seat this chat belongs to, with its role. */
  memberships(chatId: string): Array<{ seat: string; role: SeatRole }> {
    const result = new Map<string, SeatRole>();
    const terms = this.db
      .prepare('SELECT seat_id, ended_at FROM seat_terms WHERE chat_id=? ORDER BY term')
      .all(chatId) as { seat_id: string; ended_at: number | null }[];
    for (const row of terms)
      result.set(row.seat_id, row.ended_at === null ? 'term' : 'former_term');
    const workers = this.db
      .prepare("SELECT seat_id FROM seat_ledger_rows WHERE ledger='workers' AND key=?")
      .all(chatId) as { seat_id: string }[];
    for (const row of workers)
      if (result.get(row.seat_id) !== 'term') result.set(row.seat_id, 'worker');
    return [...result].map(([seat, role]) => ({ seat, role }));
  }

  /** Resolve the seat for a chat; refuses non-members with a structured diagnostic. */
  resolveMembership(chatId: string, requested?: string): { seat: string; role: SeatRole } {
    const all = this.memberships(chatId);
    if (requested) {
      this.seat(requested);
      const found = all.find((entry) => entry.seat === requested);
      if (!found)
        throw new SeatError(
          'seat_membership_missing',
          'This chat is not a term or worker of the seat',
          {
            seat: requested,
            chatId,
          },
        );
      return found;
    }
    if (all.length === 1) return all[0];
    if (all.length === 0)
      throw new SeatError(
        'seat_membership_missing',
        'This chat is not a term or worker of any seat',
        {
          chatId,
        },
      );
    throw new SeatError('seat_ambiguous', 'This chat belongs to several seats; pass seatId', {
      seats: all.map((entry) => entry.seat),
    });
  }

  /**
   * Operator registration of a worker chat (Seat info or the chat's ⋯ menu).
   * The label policy applies; the write is attributed to `operator`.
   */
  registerWorker(input: {
    seatId: string;
    chatId: string;
    role: string;
    requestId: string;
    source?: string;
  }): AppendReceipt {
    const prior = this.db
      .prepare('SELECT 1 FROM seat_ledger_writes WHERE seat_id=? AND request_id=?')
      .get(input.seatId, input.requestId);
    if (!prior) {
      this.assertCanJoin(input.seatId, input.chatId, 'worker');
      if (this.ledger(input.seatId, 'workers').entries.some((row) => row.key === input.chatId))
        throw new SeatError('seat_already_member', 'This chat is already a worker of the seat', {
          seat: input.seatId,
          chatId: input.chatId,
        });
    }
    return this.append({
      seatId: input.seatId,
      ledger: 'workers',
      chatId: OPERATOR_AUTHOR,
      operator: true,
      expectedRevision: prior
        ? this.priorExpectedRevision(input.seatId, input.requestId)
        : this.ledgerRevisions(input.seatId).workers,
      requestId: input.requestId,
      source: input.source ?? 'Registered by the operator in Mitzo',
      entries: [
        {
          key: input.chatId,
          data: {
            chatId: input.chatId,
            role: input.role,
            owns: [],
            state: 'idle',
            reportsTo: this.seat(input.seatId).currentTerm?.chatId,
          },
        },
      ],
    });
  }

  /** Operator removal of a worker row; history keeps every earlier report. */
  removeWorker(input: { seatId: string; chatId: string; requestId: string }): AppendReceipt {
    const prior = this.db
      .prepare('SELECT 1 FROM seat_ledger_writes WHERE seat_id=? AND request_id=?')
      .get(input.seatId, input.requestId);
    return this.append({
      seatId: input.seatId,
      ledger: 'workers',
      chatId: OPERATOR_AUTHOR,
      operator: true,
      expectedRevision: prior
        ? this.priorExpectedRevision(input.seatId, input.requestId)
        : this.ledgerRevisions(input.seatId).workers,
      requestId: input.requestId,
      source: 'Removed by the operator in Mitzo',
      entries: [{ key: input.chatId, op: 'close' }],
    });
  }

  /** The expectedRevision an earlier write used, so its exact retry replays. */
  private priorExpectedRevision(seatId: string, requestId: string): number {
    const row = this.db
      .prepare('SELECT revision FROM seat_ledger_writes WHERE seat_id=? AND request_id=?')
      .get(seatId, requestId) as { revision: number };
    return row.revision - 1;
  }

  /** The newest write of a ledger, or its checkpoint when all writes were compacted. */
  private head(
    id: string,
    ledger: StoredSeatLedgerName,
  ): { revision: number; updated_by: string; updated_at: number } | undefined {
    return (
      (this.db
        .prepare(
          'SELECT revision, updated_by, updated_at FROM seat_ledger_writes WHERE seat_id=? AND ledger=? ORDER BY revision DESC LIMIT 1',
        )
        .get(id, ledger) as
        { revision: number; updated_by: string; updated_at: number } | undefined) ??
      (this.db
        .prepare(
          'SELECT through_revision AS revision, last_updated_by AS updated_by, last_updated_at AS updated_at FROM seat_ledger_checkpoints WHERE seat_id=? AND ledger=?',
        )
        .get(id, ledger) as
        { revision: number; updated_by: string; updated_at: number } | undefined)
    );
  }

  ledger<L extends StoredSeatLedgerName>(id: string, ledger: L): SeatLedgerView<L> {
    this.seat(id);
    const head = this.head(id, ledger);
    const entries = (
      this.db
        .prepare('SELECT * FROM seat_ledger_rows WHERE seat_id=? AND ledger=? ORDER BY key')
        .all(id, ledger) as Array<{
        key: string;
        revision: number;
        updated_by: string;
        updated_at: number;
        source: string;
        label: SeatLabel;
        data: string;
      }>
    ).map((row): SeatLedgerEntry<L> => ({
      key: row.key,
      revision: row.revision,
      updatedBy: row.updated_by,
      updatedAt: row.updated_at,
      source: row.source,
      label: row.label,
      data: JSON.parse(row.data),
    }));
    return {
      ledger,
      seat: id,
      revision: head?.revision ?? 0,
      updatedBy: head?.updated_by ?? null,
      updatedAt: head?.updated_at ?? null,
      entries,
    };
  }

  history(id: string, ledger: StoredSeatLedgerName, afterRevision = 0, limit = HISTORY_LIMIT) {
    this.seat(id);
    const rows = this.db
      .prepare(
        'SELECT * FROM seat_ledger_writes WHERE seat_id=? AND ledger=? AND revision>? ORDER BY revision LIMIT ?',
      )
      .all(
        id,
        ledger,
        afterRevision,
        Math.min(HISTORY_LIMIT, Math.max(1, limit)) + 1,
      ) as WriteRow[];
    const more = rows.length > Math.min(HISTORY_LIMIT, Math.max(1, limit));
    const page = rows.slice(0, rows.length - (more ? 1 : 0)).map(write);
    // Writes up to the checkpoint were compacted into a Telos archive. A read
    // that starts before it says so and where they are, never returns silence.
    const checkpoint = this.checkpoint(id, ledger);
    return {
      writes: page,
      nextAfterRevision: more ? page[page.length - 1].revision : null,
      ...(checkpoint && afterRevision < checkpoint.throughRevision
        ? {
            compacted: {
              status: 'compacted' as const,
              message: `Writes through revision ${checkpoint.throughRevision} were compacted at a checkpoint after term ${checkpoint.throughTerm}; read them in the Telos archive`,
              ...checkpoint,
            },
          }
        : {}),
    };
  }

  /** The checkpoint that replaced this ledger's compacted writes, if any. */
  checkpoint(id: string, ledger: StoredSeatLedgerName): SeatLedgerCheckpoint | null {
    const row = this.db
      .prepare('SELECT * FROM seat_ledger_checkpoints WHERE seat_id=? AND ledger=?')
      .get(id, ledger) as
      | {
          through_revision: number;
          through_term: number;
          compacted_at: number;
          writes: number;
          bytes: number;
          archive: string;
        }
      | undefined;
    if (!row) return null;
    return {
      ledger,
      throughRevision: row.through_revision,
      throughTerm: row.through_term,
      compactedAt: row.compacted_at,
      writes: row.writes,
      bytes: row.bytes,
      archive: JSON.parse(row.archive),
    };
  }

  /** Read authority: current and former terms, and registered workers. */
  assertCanRead(id: string, chatId: string): SeatRole {
    const role = this.memberships(chatId).find((entry) => entry.seat === id)?.role;
    if (!role)
      throw new SeatError(
        'ledger_reader_unauthorized',
        'Only seat terms and its workers read ledgers',
        {
          seat: id,
          chatId,
        },
      );
    return role;
  }

  /**
   * Append one revision. The current term writes any stored ledger. A worker
   * writes only its own Workers row (key and data.chatId equal its chat id).
   * The operator (Mitzo UI, `chatId` = OPERATOR_AUTHOR with `operator: true`)
   * registers and removes workers only. Former terms are read-only history.
   * Everyone else is refused. Each entry's label must be readable by the seat.
   */
  append(input: {
    seatId: string;
    ledger: StoredSeatLedgerName | 'needs_you';
    chatId: string;
    expectedRevision: number;
    requestId: string;
    source: string;
    entries: SeatLedgerEntryInput[];
    /** Set only by operator-authenticated routes, never from tool input. */
    operator?: boolean;
    /** Set only by host composition (PR Watch feed, retention, rotation), never from tool input. */
    system?: typeof PR_WATCH_AUTHOR | typeof LIFECYCLE_AUTHOR | typeof ROTATION_AUTHOR;
  }): AppendReceipt {
    if (input.ledger === 'needs_you')
      throw new SeatError(
        'ledger_derived',
        'Needs you is derived from Inbox and cannot be written',
        {
          ledger: 'needs_you',
        },
      );
    const ledger = input.ledger;
    const target = this.seat(input.seatId);
    this.assertActive(target);
    const seatClass = target.seatClass;
    const readable = target.readableLabels;
    const entries = input.entries.map((entry, index) => {
      const op = entry.op ?? 'upsert';
      if (op === 'close') {
        if (entry.data !== undefined || entry.label !== undefined)
          throw new SeatError('ledger_entry_invalid', 'close entries carry no data', { index });
        return { key: entry.key, op, data: undefined };
      }
      if (entry.label && !readable.includes(entry.label))
        throw new SeatError(
          'ledger_label_forbidden',
          entry.label === 'confidential'
            ? 'Confidential data needs a per-grant record, which Mitzo does not have yet'
            : seatClass === 'personal'
              ? 'A personal seat never holds work data'
              : `This seat's label policy doesn't include ${entry.label} data`,
          { ledger, index, label: entry.label, seatClass },
        );
      const parsed = seatLedgerEntrySchemas[ledger].safeParse(entry.data ?? {});
      if (!parsed.success)
        throw new SeatError('ledger_entry_invalid', 'Entry does not match the ledger schema', {
          ledger,
          index,
          path: parsed.error.issues[0]?.path.join('.') ?? '',
          issue: parsed.error.issues[0]?.message ?? 'invalid',
          // Every failing field, the expected shape and a valid example, so
          // the caller can fix the write without reading the source.
          issues: parsed.error.issues.slice(0, 10).map((item) => ({
            path: item.path.join('.'),
            issue: item.message,
          })),
          expected: describeSeatLedgerEntry(ledger),
          example: SEAT_LEDGER_ENTRY_EXAMPLES[ledger],
        });
      // One worker identity: membership, own-report checks and Needs you all read it.
      if (ledger === 'workers' && (parsed.data as { chatId: string }).chatId !== entry.key)
        throw new SeatError('ledger_entry_invalid', 'A workers row key must equal its chatId', {
          ledger,
          index,
          path: 'chatId',
          example: SEAT_LEDGER_ENTRY_EXAMPLES.workers,
        });
      // An explicit label is part of the write record; the seat class is the default.
      return {
        key: entry.key,
        op,
        data: parsed.data as unknown,
        ...(entry.label ? { label: entry.label } : {}),
      };
    });
    // The operator registers and removes workers, and closes a decision it
    // promoted to the charter (promoteDecision).
    const operatorScope =
      ledger === 'workers' ||
      (ledger === 'decisions' &&
        entries.length > 0 &&
        entries.every((entry) => entry.op === 'close'));
    if (input.operator && (input.chatId !== OPERATOR_AUTHOR || !operatorScope))
      throw new SeatError('ledger_writer_unauthorized', 'The operator manages workers only', {
        seat: input.seatId,
        ledger,
      });
    if (
      input.system === LIFECYCLE_AUTHOR &&
      (input.operator ||
        input.chatId !== LIFECYCLE_AUTHOR ||
        entries.some((entry) => entry.op !== 'close'))
    )
      throw new SeatError('ledger_writer_unauthorized', 'Retention only closes rows', {
        seat: input.seatId,
        ledger,
      });
    if (
      input.system === PR_WATCH_AUTHOR &&
      (input.operator ||
        input.chatId !== PR_WATCH_AUTHOR ||
        ledger !== 'merge_queue' ||
        entries.some((entry) =>
          entry.op === 'close'
            ? !/^[\w.-]+\/[\w.-]+#[1-9][0-9]*$/.test(entry.key)
            : entry.key !==
              mergeQueueKey(
                (entry.data as SeatLedgerEntryData['merge_queue']).pr.repo,
                (entry.data as SeatLedgerEntryData['merge_queue']).pr.number,
              ),
        ))
    )
      throw new SeatError(
        'ledger_writer_unauthorized',
        'PR Watch writes only Merge queue rows keyed by their own pull request',
        { seat: input.seatId, ledger },
      );
    // Rotation closes or reopens Workers rows and moves Merge queue owners;
    // nothing else (its store methods decide which rows).
    if (
      input.system === ROTATION_AUTHOR &&
      (input.operator ||
        input.chatId !== ROTATION_AUTHOR ||
        !(
          ledger === 'workers' ||
          (ledger === 'merge_queue' && entries.every((entry) => entry.op === 'upsert'))
        ))
    )
      throw new SeatError(
        'ledger_writer_unauthorized',
        'Rotation writes Workers rows and moves Merge queue owners only',
        { seat: input.seatId, ledger },
      );
    if (new Set(entries.map((entry) => entry.key)).size !== entries.length)
      throw new SeatError('ledger_entry_invalid', 'A write may change each key once', { ledger });
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          input.seatId,
          ledger,
          input.chatId,
          input.expectedRevision,
          input.source,
          entries,
        ]),
      )
      .digest('hex');
    return this.db
      .transaction((): AppendReceipt => {
        const seat = this.seat(input.seatId);
        this.assertActive(seat);
        const prior = this.db
          .prepare('SELECT * FROM seat_ledger_writes WHERE seat_id=? AND request_id=?')
          .get(seat.id, input.requestId) as (WriteRow & { fingerprint: string }) | undefined;
        if (prior) {
          if (prior.fingerprint !== fingerprint)
            throw new SeatError(
              'ledger_request_conflict',
              'requestId was already used for a different write',
              {
                seat: seat.id,
                requestId: input.requestId,
              },
            );
          return {
            status: 'replayed',
            seat: seat.id,
            ledger: prior.ledger,
            revision: prior.revision,
            term: prior.term,
            updatedBy: prior.updated_by,
            updatedAt: prior.updated_at,
            entries: JSON.parse(prior.entries).length,
          };
        }
        const role = this.memberships(input.chatId).find((entry) => entry.seat === seat.id)?.role;
        const ownShape =
          ledger === 'workers' &&
          entries.every(
            (entry) =>
              entry.op === 'upsert' &&
              entry.key === input.chatId &&
              (entry.data as { chatId: string }).chatId === input.chatId,
          );
        const retirement = role ? null : this.retiredWorker(input.chatId);
        const retired = retirement?.seat === seat.id;
        // A worker retired while idle that reports its own row is at work
        // again: the report reopens its row (the turn that wrote it was admitted).
        const resuming =
          retired &&
          retirement!.reason === 'idle' &&
          !retirement!.successorChatId &&
          ownShape &&
          !input.operator &&
          !input.system;
        const ownReport = (role === 'worker' || resuming) && ownShape;
        if (role !== 'term' && !ownReport && !input.operator && !input.system) {
          throw new SeatError(
            'ledger_writer_unauthorized',
            role === 'worker'
              ? 'Workers may append only their own Workers report'
              : role === 'former_term'
                ? 'A former term is read-only history'
                : retired
                  ? retirement!.successorChatId
                    ? 'This chat was a worker of the seat and was rotated; it is read-only history'
                    : 'A retired worker may report only its own Workers row, which brings it back'
                  : 'Only the seat term and its workers write ledgers',
            {
              seat: seat.id,
              ledger,
              chatId: input.chatId,
              role: role ?? (retired ? 'former_worker' : null),
            },
          );
        }
        // A rotation write moves only the owner of a row the old owner held.
        if (input.system === ROTATION_AUTHOR && ledger === 'merge_queue')
          for (const entry of entries) {
            const stored = this.db
              .prepare(
                "SELECT data FROM seat_ledger_rows WHERE seat_id=? AND ledger='merge_queue' AND key=?",
              )
              .get(seat.id, entry.key) as { data: string } | undefined;
            const before = stored ? (JSON.parse(stored.data) as Record<string, unknown>) : null;
            const after = entry.data as Record<string, unknown>;
            if (
              !before ||
              typeof before.ownerChatId !== 'string' ||
              typeof after.ownerChatId !== 'string' ||
              !isDeepStrictEqual(
                { ...before, ownerChatId: null },
                JSON.parse(JSON.stringify({ ...after, ownerChatId: null })),
              )
            )
              throw new SeatError(
                'ledger_writer_unauthorized',
                'Rotation moves only the owner of an existing Merge queue row',
                { seat: seat.id, ledger, key: entry.key },
              );
          }
        // A term adding worker rows is held to the same class rule as the operator.
        if (ledger === 'workers')
          for (const entry of entries) {
            if (entry.op !== 'upsert') continue;
            const other = this.joinedSeats(entry.key).find(
              (joined) => joined !== seat.id && this.seat(joined).seatClass !== seat.seatClass,
            );
            if (other)
              throw new SeatError(
                'seat_label_conflict',
                'This worker chat belongs to a seat of the other class',
                { seat: seat.id, chatId: entry.key, conflictingSeat: other },
              );
            // A new worker row: the chat may work for one seat only.
            if (!this.memberships(entry.key).some((m) => m.seat === seat.id && m.role === 'worker'))
              this.assertSingleWorkerSeat(seat.id, entry.key);
          }
        const current = this.ledgerRevisions(seat.id)[ledger];
        const checkpoint = this.checkpoint(seat.id, ledger);
        // A read from before the checkpoint (or a retry whose receipt was
        // compacted): the caller gets the checkpoint, not a bare conflict.
        if (
          current !== input.expectedRevision &&
          checkpoint &&
          input.expectedRevision < checkpoint.throughRevision
        )
          throw new SeatError(
            'ledger_revision_compacted',
            'expectedRevision is older than the ledger checkpoint; reread the ledger and reapply',
            {
              seat: seat.id,
              ledger,
              expectedRevision: input.expectedRevision,
              currentRevision: current,
              checkpoint: {
                throughRevision: checkpoint.throughRevision,
                throughTerm: checkpoint.throughTerm,
                archive: checkpoint.archive,
              },
            },
          );
        if (current !== input.expectedRevision)
          throw new SeatError(
            'ledger_revision_conflict',
            'Ledger revision changed; reread and reapply',
            {
              seat: seat.id,
              ledger,
              expectedRevision: input.expectedRevision,
              currentRevision: current,
            },
          );
        // The ready signal must reflect observed evidence: only PR Watch sets
        // its fields. Anyone else's write keeps the row's current values (so a
        // term can annotate order or a note on a copy of the row) or drops them.
        if (ledger === 'merge_queue' && !input.system)
          for (const entry of entries) {
            if (entry.op !== 'upsert') continue;
            const data = entry.data as Record<string, unknown>;
            const prior = this.db
              .prepare(
                "SELECT data FROM seat_ledger_rows WHERE seat_id=? AND ledger='merge_queue' AND key=?",
              )
              .get(seat.id, entry.key) as { data: string } | undefined;
            const kept = prior ? (JSON.parse(prior.data) as Record<string, unknown>) : {};
            for (const field of PR_WATCH_FIELDS)
              if (kept[field] === undefined) delete data[field];
              else data[field] = kept[field];
            // A row PR Watch has observed (it always sets gateReady) also keeps
            // its observed head, CI, verdict, gate and title, so a term's order
            // or note annotation never resets them to defaults or hand values.
            if (kept.gateReady !== undefined)
              for (const field of MERGE_QUEUE_PR_WATCH_FIELDS)
                if (kept[field] !== undefined) data[field] = kept[field];
          }
        // Only entries that change the current rows are written. A write that
        // changes nothing appends no revision (no write amplification).
        const rowOf = this.db.prepare(
          'SELECT data, label FROM seat_ledger_rows WHERE seat_id=? AND ledger=? AND key=?',
        );
        const existing = (key: string) =>
          rowOf.get(seat.id, ledger, key) as { data: string; label: SeatLabel } | undefined;
        const changed: typeof entries = entries.filter((entry) => {
          const row = existing(entry.key);
          if (entry.op === 'close') return !!row;
          if (!row) return true;
          const label = ('label' in entry && entry.label) || seat.seatClass;
          return !(
            row.label === label &&
            isDeepStrictEqual(JSON.parse(row.data), JSON.parse(JSON.stringify(entry.data)))
          );
        });
        // A decision that names the one it replaces closes it in the same revision.
        if (ledger === 'decisions')
          for (const entry of entries) {
            const replaced =
              entry.op === 'upsert'
                ? (entry.data as SeatLedgerEntryData['decisions']).supersedes
                : undefined;
            if (
              replaced &&
              replaced !== entry.key &&
              !entries.some((other) => other.key === replaced) &&
              !changed.some((other) => other.key === replaced) &&
              existing(replaced)
            )
              changed.push({ key: replaced, op: 'close', data: undefined });
          }
        if (!changed.length) {
          const head = this.head(seat.id, ledger);
          return {
            status: 'unchanged',
            seat: seat.id,
            ledger,
            revision: current,
            term: seat.currentTerm?.term ?? 0,
            updatedBy: head?.updated_by ?? input.chatId,
            updatedAt: head?.updated_at ?? this.now(),
            entries: 0,
          };
        }
        // Open rows are capped so the per-turn context stays bounded. A write
        // that would grow a ledger past its cap is refused (PR Watch evidence
        // is exempt and shows as over cap); writes that update or close pass.
        if (!input.system) {
          const open = (
            this.db
              .prepare('SELECT COUNT(*) AS n FROM seat_ledger_rows WHERE seat_id=? AND ledger=?')
              .get(seat.id, ledger) as { n: number }
          ).n;
          const after =
            open +
            changed.filter((entry) => entry.op === 'upsert' && !existing(entry.key)).length -
            changed.filter((entry) => entry.op === 'close').length;
          const cap = SEAT_LEDGER_ROW_CAPS[ledger];
          if (after > cap && after > open)
            throw new SeatError(
              'ledger_row_cap',
              ledger === 'decisions'
                ? `Decisions holds at most ${cap} open rows. Close decisions that no longer apply, or ask the operator to promote lasting ones to the charter (Seat info), then reapply`
                : `${ledger} holds at most ${cap} open rows. Close finished rows (merged or dropped PRs, finished workers, resolved incidents), then reapply`,
              { seat: seat.id, ledger, cap, openRows: open, afterWrite: after },
            );
        }
        const revision = current + 1;
        const at = this.now();
        const termNumber = seat.currentTerm?.term ?? 0;
        const source = input.source.trim().slice(0, 500);
        this.db
          .prepare(
            'INSERT INTO seat_ledger_writes (seat_id, ledger, revision, term, updated_by, updated_at, source, entries, request_id, fingerprint) VALUES (?,?,?,?,?,?,?,?,?,?)',
          )
          .run(
            seat.id,
            ledger,
            revision,
            termNumber,
            input.chatId,
            at,
            source,
            JSON.stringify(changed),
            input.requestId,
            fingerprint,
          );
        const upsert = this.db.prepare(
          'INSERT INTO seat_ledger_rows (seat_id, ledger, key, revision, updated_by, updated_at, source, data, label) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(seat_id, ledger, key) DO UPDATE SET revision=excluded.revision, updated_by=excluded.updated_by, updated_at=excluded.updated_at, source=excluded.source, data=excluded.data, label=excluded.label',
        );
        const remove = this.db.prepare(
          'DELETE FROM seat_ledger_rows WHERE seat_id=? AND ledger=? AND key=?',
        );
        for (const entry of changed)
          if (entry.op === 'close') {
            if (ledger === 'workers') this.noteWorkerEffect(seat.id, revision, entry, input, at);
            remove.run(seat.id, ledger, entry.key);
          } else {
            if (ledger === 'workers') {
              this.noteWorkerEffect(seat.id, revision, entry, input, at, !existing(entry.key));
              this.recordJoin(seat.id, entry.key, at);
              this.recordWorkerStart(seat.id, entry.key, at);
            }
            upsert.run(
              seat.id,
              ledger,
              entry.key,
              revision,
              input.chatId,
              at,
              source,
              JSON.stringify(entry.data),
              ('label' in entry && entry.label) || seat.seatClass,
            );
          }
        if (resuming)
          this.db
            .prepare(
              "UPDATE seat_worker_lineage SET resumed_at=?, resumed_by='report' WHERE from_chat_id=?",
            )
            .run(at, input.chatId);
        return {
          status: 'appended',
          seat: seat.id,
          ledger,
          revision,
          term: termNumber,
          updatedBy: input.chatId,
          updatedAt: at,
          entries: changed.length,
        };
      })
      .immediate();
  }

  /** This chat's term in a seat (workers excluded), preferring a current term. */
  chatRole(chatId: string): SeatChatRole | null {
    // Built on the slice 3 membership read (one current term per chat). A chat
    // that is a term or a worker anywhere is live: never routed, held or made
    // read-only as a former term of another seat.
    const memberships = this.chatMembership(chatId).memberships;
    const live = memberships.find((item) => item.role === 'term');
    if (!live && memberships.some((item) => item.role === 'worker')) return null;
    const entry = live ?? memberships.find((item) => item.role === 'former_term');
    if (entry && entry.role !== 'worker' && entry.term) {
      const seat = this.seat(entry.seat);
      return {
        seat: seat.id,
        title: seat.title,
        role: entry.role,
        term: entry.term,
        currentTerm: seat.currentTerm?.term ?? null,
        currentChatId: seat.currentTerm?.chatId ?? null,
      };
    }
    const retirement = this.retiredWorker(chatId);
    if (!retirement) return null;
    const seat = this.seat(retirement.seat);
    return {
      seat: seat.id,
      title: seat.title,
      role: 'former_worker',
      retirement,
      currentTerm: seat.currentTerm?.term ?? null,
      currentChatId: seat.currentTerm?.chatId ?? null,
    };
  }

  /**
   * The chat's lineage record while it is retired: it left the seat's Workers
   * ledger through a rotation or retirement and is no member of that seat
   * now. A chat registered again is a worker, not retired (its record stays
   * as history).
   */
  retiredWorker(chatId: string): SeatWorkerRetirement | null {
    const row = this.lineageRow(chatId);
    if (!row) return null;
    if (
      this.memberships(chatId).some(
        (entry) => entry.seat === row.seat && entry.role !== 'former_term',
      )
    )
      return null;
    return row;
  }

  private lineageRow(chatId: string): SeatWorkerRetirement | null {
    const row = this.workerLineage(chatId);
    if (!row) return null;
    return {
      seat: row.seat,
      chatId: row.chatId,
      successorChatId: row.successorChatId,
      rotationId: row.rotationId,
      reason: row.reason,
      at: row.at,
    };
  }

  /** The chat's lineage record as stored, with its latest resume (history). */
  workerLineage(
    chatId: string,
  ):
    | (SeatWorkerRetirement & { resumedAt: number | null; resumedBy: SeatWorkerResumeCause | null })
    | null {
    const row = this.db
      .prepare('SELECT * FROM seat_worker_lineage WHERE from_chat_id=?')
      .get(chatId) as
      | {
          seat_id: string;
          from_chat_id: string;
          to_chat_id: string | null;
          rotation_id: string | null;
          reason: SeatWorkerRetirementReason;
          at: number;
          resumed_at: number | null;
          resumed_by: SeatWorkerResumeCause | null;
        }
      | undefined;
    return row
      ? {
          seat: row.seat_id,
          chatId: row.from_chat_id,
          successorChatId: row.to_chat_id,
          rotationId: row.rotation_id,
          reason: row.reason,
          at: row.at,
          resumedAt: row.resumed_at,
          resumedBy: row.resumed_by,
        }
      : null;
  }

  /** Workers of this seat retired while idle and not back yet (the sweep's resume check). */
  idleRetiredWorkers(seatId: string): SeatWorkerRetirement[] {
    return (
      this.db
        .prepare(
          "SELECT from_chat_id FROM seat_worker_lineage WHERE seat_id=? AND reason='idle' AND to_chat_id IS NULL",
        )
        .all(seatId) as { from_chat_id: string }[]
    ).flatMap((row) => this.retiredWorker(row.from_chat_id) ?? []);
  }

  /**
   * A worker retired while idle stays resumable. Once it is used again (it ran
   * a turn, seen by the retirement sweep, or it reports its own row), its
   * Workers row reopens as it was at retirement (reporting to the current
   * term) and its lineage records the resume. Nothing happens before that, so
   * a message refused before admission has no seat effect. Returns null, and
   * changes nothing, for a member, a chat that never retired, a rotated
   * predecessor (its successor continues the work) or an archived seat.
   */
  resumeRetiredWorker(input: {
    chatId: string;
    by: SeatWorkerResumeCause;
  }): SeatWorkerRetirement | null {
    return this.db
      .transaction(() => {
        const retirement = this.retiredWorker(input.chatId);
        if (!retirement || retirement.successorChatId || retirement.reason !== 'idle') return null;
        const seat = this.seat(retirement.seat);
        if (seat.archivedAt !== null) return null;
        const stored = this.db
          .prepare('SELECT row FROM seat_worker_lineage WHERE from_chat_id=?')
          .get(input.chatId) as { row: string | null };
        const snapshot = stored.row
          ? (JSON.parse(stored.row) as { data: Record<string, unknown>; label?: SeatLabel })
          : null;
        this.append({
          seatId: seat.id,
          ledger: 'workers',
          chatId: ROTATION_AUTHOR,
          system: ROTATION_AUTHOR,
          expectedRevision: this.ledgerRevisions(seat.id).workers,
          // One resume per retirement: a repeated message replays it.
          requestId: derivedRequestId(`worker-resume:${input.chatId}:${retirement.at}`),
          source: `Worker ${input.chatId} resumed after its idle retirement: it ${input.by === 'activity' ? 'ran a turn' : 'reported'}`,
          entries: [
            {
              key: input.chatId,
              ...(snapshot?.label ? { label: snapshot.label } : {}),
              data: {
                role: 'worker',
                owns: [],
                ...snapshot?.data,
                chatId: input.chatId,
                state: 'idle',
                ...(seat.currentTerm ? { reportsTo: seat.currentTerm.chatId } : {}),
              },
            },
          ],
        });
        this.db
          .prepare('UPDATE seat_worker_lineage SET resumed_at=?, resumed_by=? WHERE from_chat_id=?')
          .run(this.now(), input.by, input.chatId);
        return retirement;
      })
      .immediate();
  }

  /**
   * The newest successor of a rotated worker (cycle-guarded, 20 hops at most),
   * or null when it has none. A cycle or an over-long chain is logged and
   * resolves to null, so the message is delivered to the original address.
   */
  private lineageEnd(chatId: string): string | null {
    const seen = new Set([chatId]);
    let current = this.workerSuccessor(chatId);
    if (!current) return null;
    for (let hops = 1; ; hops++) {
      const next = this.workerSuccessor(current);
      if (!next) return current;
      if (seen.has(next) || hops >= 20) {
        repositoryLog.warn('Worker lineage is cyclic or too long; delivering unchanged', {
          stage: 'seat_route',
          code: 'worker_lineage_unroutable',
          chatId,
          hops,
        });
        return null;
      }
      seen.add(current);
      current = next;
    }
  }

  /** The chat that continues this worker after a rotation, or null. */
  workerSuccessor(chatId: string): string | null {
    return this.lineageRow(chatId)?.successorChatId ?? null;
  }

  /** The chats this worker continues, nearest first (cycle-guarded, 20 at most). */
  workerPredecessors(chatId: string): string[] {
    const chain: string[] = [];
    const before = this.db.prepare(
      'SELECT from_chat_id FROM seat_worker_lineage WHERE to_chat_id=? ORDER BY at DESC LIMIT 1',
    );
    let current = chatId;
    while (chain.length < 20) {
      const row = before.get(current) as { from_chat_id: string } | undefined;
      if (!row || row.from_chat_id === chatId || chain.includes(row.from_chat_id)) break;
      chain.push(row.from_chat_id);
      current = row.from_chat_id;
    }
    return chain;
  }

  /**
   * Retire an idle worker (docs/features/worker-rotation.md, retirement): its
   * row closes and a lineage record without a successor is kept. Refused
   * (`worker_retire_conflict`) while it owns an open Merge queue row or is
   * being rotated; merged rows awaiting their deploy pass to the seat's term
   * with every hand field. Writes are attributed to the `rotation` author. An
   * exact retry replays.
   */
  retireWorker(input: {
    seatId: string;
    chatId: string;
    reason: Extract<SeatWorkerRetirementReason, 'idle'>;
    requestId: string;
    source?: string;
  }): {
    status: 'retired' | 'replayed';
    retirement: SeatWorkerRetirement;
    handedToTerm: string[];
  } {
    return this.db
      .transaction(() => {
        const seat = this.seat(input.seatId);
        const replay = this.db
          .prepare('SELECT 1 FROM seat_ledger_writes WHERE seat_id=? AND request_id=?')
          .get(seat.id, input.requestId);
        const prior = this.lineageRow(input.chatId);
        if (replay && prior?.seat === seat.id)
          return { status: 'replayed' as const, retirement: prior, handedToTerm: [] };
        this.assertActive(seat);
        const retiring = this.ledger(seat.id, 'workers').entries.find(
          (row) => row.key === input.chatId,
        );
        if (!retiring)
          throw new SeatError('seat_membership_missing', 'This chat is not a worker of the seat', {
            seat: seat.id,
            chatId: input.chatId,
          });
        const conflict = (message: string, details: Record<string, unknown> = {}) =>
          new SeatError('worker_retire_conflict', message, {
            seat: seat.id,
            chatId: input.chatId,
            ...details,
          });
        if (this.memberships(input.chatId).some((entry) => entry.role === 'term'))
          throw conflict('This worker holds a seat term');
        if (this.openWorkerRotation(input.chatId)) throw conflict('This worker is being rotated');
        const owned = this.ledger(seat.id, 'merge_queue').entries.filter(
          (row) => row.data.ownerChatId === input.chatId,
        );
        const open = owned.filter((row) => !['merged', 'dropped'].includes(row.data.gate));
        if (open.length)
          throw conflict('This worker still owns open pull requests', {
            prs: open.map((row) => row.key),
          });
        // Merged rows wait for their deploy (retention closes them then); the
        // term keeps them so leaving the seat does not close them early.
        const merged = owned.filter((row) => row.data.gate === 'merged');
        const term = seat.currentTerm?.chatId;
        if (merged.length && !term)
          throw conflict('No term holds the seat to keep its merged pull requests');
        if (merged.length)
          this.append({
            seatId: seat.id,
            ledger: 'merge_queue',
            chatId: ROTATION_AUTHOR,
            system: ROTATION_AUTHOR,
            expectedRevision: this.ledgerRevisions(seat.id).merge_queue,
            requestId: derivedRequestId(`${input.requestId}:merge_queue`),
            source: `Worker ${input.chatId} retired; the term keeps its merged PRs until deploy`,
            entries: merged.map((row) => ({
              key: row.key,
              data: { ...row.data, ownerChatId: term },
            })),
          });
        const at = this.now();
        this.append({
          seatId: seat.id,
          ledger: 'workers',
          chatId: ROTATION_AUTHOR,
          system: ROTATION_AUTHOR,
          expectedRevision: this.ledgerRevisions(seat.id).workers,
          requestId: input.requestId,
          source: input.source ?? `Worker ${input.chatId} retired: ${input.reason}`,
          entries: [{ key: input.chatId, op: 'close' }],
        });
        this.db
          .prepare(
            `INSERT INTO seat_worker_lineage
               (seat_id, from_chat_id, to_chat_id, rotation_id, reason, at, row, resumed_at, resumed_by)
             VALUES (?,?,NULL,NULL,?,?,?,NULL,NULL)
             ON CONFLICT(from_chat_id) DO UPDATE SET seat_id=excluded.seat_id, to_chat_id=NULL,
               rotation_id=NULL, reason=excluded.reason, at=excluded.at, row=excluded.row,
               resumed_at=NULL, resumed_by=NULL
             -- A rotation record (it has a successor) is kept: the chat stays a
             -- former worker that routes to its successor (CEN-A32AFC47D46F).
             WHERE seat_worker_lineage.to_chat_id IS NULL`,
          )
          .run(
            seat.id,
            input.chatId,
            input.reason,
            at,
            JSON.stringify({ data: retiring.data, label: retiring.label }),
          );
        return {
          status: 'retired' as const,
          retirement: this.lineageRow(input.chatId)!,
          handedToTerm: merged.map((row) => row.key),
        };
      })
      .immediate();
  }

  /**
   * Commit a worker rotation (docs/features/worker-rotation.md, "Commit:
   * SeatStore.succeedWorker"), in one transaction, synchronously before the
   * successor's first command: the successor's Workers row (the predecessor's
   * as of now, reporting to the seat's current term), the predecessor's row
   * closed, lineage, and every Merge queue row it owned re-owned with its hand
   * fields. Written by the `rotation` author under the rotation's request id.
   *
   * Refused with `worker_rotation_conflict`, writing nothing, only when who
   * the worker is changed: the predecessor is no worker of the seat any more,
   * it already has a successor, or the successor is already a seat member.
   * An exact repeat (a launcher resume calling onPrepared again) replays.
   */
  succeedWorker(input: { rotationId: string; successorChatId: string }): {
    status: 'committed' | 'replayed';
    rotation: SeatRotation;
  } {
    return this.db
      .transaction(() => {
        const rotation = this.rotation(input.rotationId);
        const { seat: seatId, fromChatId: from } = rotation;
        const to = input.successorChatId;
        if (
          rotation.subject === 'worker' &&
          ['worker_committed', 'completed'].includes(rotation.state) &&
          rotation.newChatId === to
        )
          return { status: 'replayed' as const, rotation };
        if (rotation.subject !== 'worker' || rotation.state !== 'launching')
          throw new SeatError('seat_rotation_conflict', 'The rotation is not launching', {
            rotationId: rotation.id,
            state: rotation.state,
          });
        const seat = this.seat(seatId);
        this.assertActive(seat);
        const conflict = (message: string) =>
          new SeatError('worker_rotation_conflict', message, {
            seat: seat.id,
            chatId: from,
            rotationId: rotation.id,
          });
        const predecessor = this.ledger(seat.id, 'workers').entries.find((row) => row.key === from);
        if (!predecessor) throw conflict('The worker left the seat before its successor started');
        if (this.workerSuccessor(from)) throw conflict('This worker already has a successor');
        if (this.memberships(to).some((entry) => entry.role !== 'former_term'))
          throw conflict('The successor chat is already a seat member');
        // The commit's request id (term_request_id holds it for workers).
        const requestId = this.rotationPlan(rotation.id).termRequestId;
        const kept = predecessor.data;
        this.append({
          seatId: seat.id,
          ledger: 'workers',
          chatId: ROTATION_AUTHOR,
          system: ROTATION_AUTHOR,
          expectedRevision: this.ledgerRevisions(seat.id).workers,
          requestId,
          source: `Worker rotation ${rotation.handoverId}: ${from} → ${to}`,
          entries: [
            {
              key: to,
              ...(predecessor.label ? { label: predecessor.label } : {}),
              data: {
                chatId: to,
                role: kept.role,
                owns: kept.owns,
                ...(kept.task !== undefined ? { task: kept.task } : {}),
                ...(kept.telosItemId !== undefined ? { telosItemId: kept.telosItemId } : {}),
                ...(kept.prs !== undefined ? { prs: kept.prs } : {}),
                ...(kept.nextStep !== undefined ? { nextStep: kept.nextStep } : {}),
                ...(kept.branches !== undefined ? { branches: kept.branches } : {}),
                ...(kept.landing !== undefined ? { landing: kept.landing } : {}),
                ...(kept.openFindings !== undefined ? { openFindings: kept.openFindings } : {}),
                state: 'busy',
                ...(seat.currentTerm ? { reportsTo: seat.currentTerm.chatId } : {}),
                lastReport: `Successor of ${from} (handover ${rotation.handoverId})`,
              },
            },
            { key: from, op: 'close' },
          ],
        });
        // Re-owned with the row close, so membership reconciliation never
        // closes them (9 Dec 13:03Z: seven rows lost their hand fields).
        const owned = this.ledger(seat.id, 'merge_queue').entries.filter(
          (row) => row.data.ownerChatId === from,
        );
        if (owned.length)
          this.append({
            seatId: seat.id,
            ledger: 'merge_queue',
            chatId: ROTATION_AUTHOR,
            system: ROTATION_AUTHOR,
            expectedRevision: this.ledgerRevisions(seat.id).merge_queue,
            requestId: derivedRequestId(`${requestId}:merge_queue`),
            source: `Worker rotation ${rotation.handoverId}: PRs follow ${to}`,
            entries: owned.map((row) => ({ key: row.key, data: { ...row.data, ownerChatId: to } })),
          });
        this.db
          .prepare(
            `INSERT INTO seat_worker_lineage
               (seat_id, from_chat_id, to_chat_id, rotation_id, reason, at, row, resumed_at, resumed_by)
             VALUES (?,?,?,?,'rotation',?,?,NULL,NULL)
             ON CONFLICT(from_chat_id) DO UPDATE SET seat_id=excluded.seat_id,
               to_chat_id=excluded.to_chat_id, rotation_id=excluded.rotation_id,
               reason='rotation', at=excluded.at, row=excluded.row, resumed_at=NULL, resumed_by=NULL
             WHERE seat_worker_lineage.to_chat_id IS NULL`,
          )
          .run(
            seat.id,
            from,
            to,
            rotation.id,
            this.now(),
            JSON.stringify({ data: predecessor.data, label: predecessor.label }),
          );
        return {
          status: 'committed' as const,
          rotation: this.updateRotation(rotation.id, 'launching', {
            state: 'worker_committed',
            newChatId: to,
          }),
        };
      })
      .immediate();
  }

  /**
   * Hand Merge queue rows a worker owns to another member of the seat (a
   * worker or its term), keeping every hand-set field. Used when the owner is
   * offline past the seat's idle period and a live member watches the PR.
   */
  handOverWorkerPrs(input: {
    seatId: string;
    fromChatId: string;
    rows: Array<{ key: string; toChatId: string }>;
    requestId: string;
    source: string;
  }): AppendReceipt {
    return this.db
      .transaction(() => {
        const seat = this.seat(input.seatId);
        const current = new Map(
          this.ledger(seat.id, 'merge_queue').entries.map((row) => [row.key, row]),
        );
        const entries = input.rows.map(({ key, toChatId }) => {
          const row = current.get(key);
          if (!row || row.data.ownerChatId !== input.fromChatId)
            throw new SeatError(
              'ledger_writer_unauthorized',
              'Only rows the worker owns can be handed over',
              { seat: seat.id, key, chatId: input.fromChatId },
            );
          if (
            !this.memberships(toChatId).some((m) => m.seat === seat.id && m.role !== 'former_term')
          )
            throw new SeatError(
              'seat_membership_missing',
              'The new owner is not a member of the seat',
              {
                seat: seat.id,
                chatId: toChatId,
              },
            );
          return { key, data: { ...row.data, ownerChatId: toChatId } };
        });
        return this.append({
          seatId: seat.id,
          ledger: 'merge_queue',
          chatId: ROTATION_AUTHOR,
          system: ROTATION_AUTHOR,
          expectedRevision: this.ledgerRevisions(seat.id).merge_queue,
          requestId: input.requestId,
          source: input.source,
          entries,
        });
      })
      .immediate();
  }

  /**
   * Route a peer address to the seat's current term. `seat:<id>` names the seat;
   * a former term's chat id forwards to whoever holds the seat now. Returns null
   * for every other address (including the current term itself), which callers
   * deliver unchanged. A seat without a current term is refused.
   */
  routeRecipient(address: string): {
    seat: string;
    term: number;
    chatId: string;
    forwardedFrom: string;
  } | null {
    let seatId: string;
    const named = address.startsWith(SEAT_ADDRESS_PREFIX);
    if (named) seatId = address.slice(SEAT_ADDRESS_PREFIX.length);
    else {
      const role = this.chatRole(address);
      // A rotated worker forwards to the live end of its lineage; one retired
      // while idle has no successor and is delivered unchanged.
      if (role?.role === 'former_worker') {
        const end = this.lineageEnd(address);
        return end
          ? {
              seat: role.seat,
              term: role.currentTerm ?? 0,
              chatId: end,
              forwardedFrom: address,
            }
          : null;
      }
      // A former term forwards to the seat's term.
      if (role?.role !== 'former_term') return null;
      seatId = role.seat;
    }
    const seat = this.seat(seatId);
    if (!seat.currentTerm) {
      // A former term of a seat nobody holds (for example an archived seat) is
      // just a chat: deliver to it unchanged. Only a seat address is refused.
      if (!named) return null;
      throw new SeatError('seat_term_missing', 'No chat holds this seat yet', { seat: seat.id });
    }
    return {
      seat: seat.id,
      term: seat.currentTerm.term,
      chatId: seat.currentTerm.chatId,
      forwardedFrom: address,
    };
  }

  /**
   * Plan a rotation from the current term. Idempotent: an open rotation for the
   * seat is returned unchanged (a restart, a second trigger or a second tap never
   * creates another). Refused if `fromTerm` is no longer current.
   */
  planRotation(input: {
    id: string;
    seatId: string;
    fromTerm: number;
    trigger: SeatRotationTrigger;
    reason: string;
    termRequestId: string;
    plan: Record<string, unknown>;
  }): { rotation: SeatRotation; created: boolean } {
    return this.db
      .transaction(() => {
        const open = this.openRotation(input.seatId);
        if (open) return { rotation: open, created: false };
        const seat = this.seat(input.seatId);
        if (!seat.currentTerm || seat.currentTerm.term !== input.fromTerm)
          throw new SeatError('seat_term_conflict', 'The seat term changed; reread the seat', {
            seat: seat.id,
            currentTerm: seat.currentTerm?.term ?? 0,
          });
        const prior = this.db
          .prepare(
            "SELECT id FROM seat_rotations WHERE subject='term' AND seat_id=? AND from_term=? AND state <> 'superseded'",
          )
          .get(seat.id, input.fromTerm) as { id: string } | undefined;
        if (prior)
          throw new SeatError('seat_rotation_conflict', 'This term already rotated', {
            seat: seat.id,
            rotationId: prior.id,
          });
        const at = this.now();
        this.db
          .prepare(
            'INSERT INTO seat_rotations (id, seat_id, from_term, from_chat_id, trigger, reason, state, term_request_id, plan, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
          )
          .run(
            input.id,
            seat.id,
            input.fromTerm,
            seat.currentTerm.chatId,
            input.trigger,
            input.reason.trim().slice(0, 500),
            'planned',
            input.termRequestId,
            JSON.stringify(input.plan),
            at,
            at,
          );
        return { rotation: this.rotation(input.id), created: true };
      })
      .immediate();
  }

  rotation(id: string): SeatRotation {
    const row = this.db.prepare('SELECT * FROM seat_rotations WHERE id=?').get(id) as
      RotationRow | undefined;
    if (!row) throw new SeatError('seat_not_found', 'Rotation not found', { rotationId: id });
    return rotation(row);
  }

  /** The rotation's opaque plan (launch identity), retained for restart recovery. */
  rotationPlan<T>(id: string): {
    plan: T;
    termRequestId: string;
    moves: SeatRotationMoves;
  } {
    const row = this.db
      .prepare('SELECT plan, term_request_id, moves FROM seat_rotations WHERE id=?')
      .get(id) as { plan: string; term_request_id: string; moves: string | null } | undefined;
    if (!row) throw new SeatError('seat_not_found', 'Rotation not found', { rotationId: id });
    return {
      plan: JSON.parse(row.plan) as T,
      termRequestId: row.term_request_id,
      moves: row.moves
        ? (JSON.parse(row.moves) as SeatRotationMoves)
        : { timers: [], queuedMessages: 0, prSubscriptions: [], autoFixRevoked: [], prSkipped: [] },
    };
  }

  /** Freeze the launch plan. Only before the first launch attempt: every retry
   * and restart must reuse the identity it was launched with. */
  updateRotationPlan(id: string, plan: Record<string, unknown>) {
    const changed = this.db
      .prepare("UPDATE seat_rotations SET plan=?, updated_at=? WHERE id=? AND state='planned'")
      .run(JSON.stringify(plan), this.now(), id).changes;
    if (!changed)
      throw new SeatError('seat_rotation_conflict', 'The rotation already launched', {
        rotationId: id,
      });
  }

  /** Accumulate what moved (each move step is idempotent; repeats add nothing). */
  recordRotationMoves(id: string, add: Partial<SeatRotationMoves>) {
    this.db
      .transaction(() => {
        const { moves } = this.rotationPlan(id);
        const union = (a: string[], b: string[] = []) => [...new Set([...a, ...b])];
        const next: SeatRotationMoves = {
          timers: union(moves.timers, add.timers),
          queuedMessages: moves.queuedMessages + (add.queuedMessages ?? 0),
          prSubscriptions: union(moves.prSubscriptions, add.prSubscriptions),
          autoFixRevoked: union(moves.autoFixRevoked, add.autoFixRevoked),
          prSkipped: [
            ...moves.prSkipped,
            ...(add.prSkipped ?? []).filter(
              (entry) => !moves.prSkipped.some((prior) => prior.id === entry.id),
            ),
          ],
          prPendingSince:
            add.prPendingSince !== undefined ? add.prPendingSince : (moves.prPendingSince ?? null),
          prIncident: add.prIncident ?? moves.prIncident ?? false,
          ...((add.flushResolved ?? moves.flushResolved) ? { flushResolved: true } : {}),
        };
        this.db
          .prepare('UPDATE seat_rotations SET moves=?, updated_at=? WHERE id=?')
          .run(JSON.stringify(next), this.now(), id);
      })
      .immediate();
  }

  // Term rotations. Every seat-scoped read filters subject='term', so an open
  // worker rotation never blocks, answers for or mixes into the term's.

  openRotation(seatId: string): SeatRotation | null {
    const row = this.db
      .prepare(
        "SELECT * FROM seat_rotations WHERE subject='term' AND seat_id=? AND state NOT IN ('completed','superseded')",
      )
      .get(seatId) as RotationRow | undefined;
    return row ? rotation(row) : null;
  }

  latestRotation(seatId: string): SeatRotation | null {
    const row = this.db
      .prepare(
        "SELECT * FROM seat_rotations WHERE subject='term' AND seat_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1",
      )
      .get(seatId) as RotationRow | undefined;
    return row ? rotation(row) : null;
  }

  /**
   * Completed worker rotations whose flush was not fresh and whose Incident
   * the successor's first report has not resolved yet.
   */
  workerRotationsAwaitingReport(): SeatRotation[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM seat_rotations WHERE subject='worker' AND state='completed' AND json_extract(flush, '$.outcome') IN ('stale','skipped') AND coalesce(json_extract(moves, '$.flushResolved'), 0) = 0",
        )
        .all() as RotationRow[]
    ).map(rotation);
  }

  /**
   * Defer an open worker rotation (its hold ends): the frozen plan and any
   * prepared chat are discarded, and the next attempt starts from flushing.
   */
  deferWorkerRotation(
    id: string,
    patch: { lastError: { code: string; message: string }; nextAttemptAt: number },
  ): SeatRotation {
    return this.db
      .transaction(() => {
        const current = this.rotation(id);
        if (current.subject !== 'worker' || !['planned', 'launching'].includes(current.state))
          throw new SeatError('seat_rotation_conflict', 'The rotation cannot be deferred now', {
            rotationId: id,
            state: current.state,
          });
        const at = this.now();
        this.db
          .prepare(
            `UPDATE seat_rotations SET state='deferred', plan='{}', new_chat_id=NULL,
               last_error=?, next_attempt_at=?, updated_at=? WHERE id=?`,
          )
          .run(JSON.stringify({ ...patch.lastError, at }), patch.nextAttemptAt, at, id);
        return this.rotation(id);
      })
      .immediate();
  }

  /** Completed rotations (term or worker) whose PR Watch has not bound the new chat yet. */
  prWatchPendingRotations(): SeatRotation[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM seat_rotations WHERE state='completed' AND json_extract(moves, '$.prPendingSince') IS NOT NULL",
        )
        .all() as RotationRow[]
    ).map(rotation);
  }

  /** Open term rotations (restart recovery); worker rotations have their own read. */
  openRotations(): SeatRotation[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM seat_rotations WHERE subject='term' AND state NOT IN ('completed','superseded')",
        )
        .all() as RotationRow[]
    ).map(rotation);
  }

  /** Every receipt for the seat's term history (oldest first). */
  rotationReceipts(seatId: string): SeatRotationReceipt[] {
    return (
      this.db
        .prepare(
          "SELECT receipt FROM seat_rotations WHERE subject='term' AND seat_id=? AND state='completed' AND receipt IS NOT NULL ORDER BY from_term",
        )
        .all(seatId) as { receipt: string }[]
    ).map((row) => JSON.parse(row.receipt) as SeatRotationReceipt);
  }

  // Worker rotations, keyed by the worker chat they replace.

  /**
   * Plan a worker rotation; idempotent per worker (its open rotation is
   * reused). A predecessor gets at most one successor: a non-superseded
   * rotation from the same chat refuses (`worker_rotation_conflict`), backed by
   * the `seat_worker_rotations_from` index. `generation` is stored in
   * `from_term` and `requestId` (the successor commit's request) in
   * `term_request_id`.
   */
  planWorkerRotation(input: {
    id: string;
    seatId: string;
    chatId: string;
    generation: number;
    trigger: SeatRotationTrigger;
    reason: string;
    requestId: string;
    plan: Record<string, unknown>;
  }): { rotation: SeatRotation; created: boolean } {
    return this.db
      .transaction(() => {
        const open = this.openWorkerRotation(input.chatId);
        if (open) return { rotation: open, created: false };
        const seat = this.seat(input.seatId);
        // Archiving keeps Workers rows as history, so membership alone would pass.
        this.assertActive(seat);
        const isWorker = this.ledger(seat.id, 'workers').entries.some(
          (row) => row.key === input.chatId,
        );
        if (!isWorker)
          throw new SeatError('seat_membership_missing', 'This chat is not a worker of the seat', {
            seat: seat.id,
            chatId: input.chatId,
          });
        const prior = this.db
          .prepare(
            "SELECT id FROM seat_rotations WHERE subject='worker' AND from_chat_id=? AND state <> 'superseded'",
          )
          .get(input.chatId) as { id: string } | undefined;
        if (prior)
          throw new SeatError('worker_rotation_conflict', 'This worker already has a successor', {
            seat: seat.id,
            chatId: input.chatId,
            rotationId: prior.id,
          });
        const at = this.now();
        this.db
          .prepare(
            "INSERT INTO seat_rotations (id, seat_id, subject, subject_chat_id, from_term, from_chat_id, trigger, reason, state, term_request_id, plan, created_at, updated_at) VALUES (?,?,'worker',?,?,?,?,?,?,?,?,?,?)",
          )
          .run(
            input.id,
            seat.id,
            input.chatId,
            input.generation,
            input.chatId,
            input.trigger,
            input.reason.trim().slice(0, 500),
            // Workers flush (write their row, push) before anything is frozen.
            'flushing',
            input.requestId,
            JSON.stringify(input.plan),
            at,
            at,
          );
        return { rotation: this.rotation(input.id), created: true };
      })
      .immediate();
  }

  openWorkerRotation(chatId: string): SeatRotation | null {
    const row = this.db
      .prepare(
        "SELECT * FROM seat_rotations WHERE subject='worker' AND subject_chat_id=? AND state NOT IN ('completed','superseded')",
      )
      .get(chatId) as RotationRow | undefined;
    return row ? rotation(row) : null;
  }

  openWorkerRotations(seatId: string): SeatRotation[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM seat_rotations WHERE subject='worker' AND seat_id=? AND state NOT IN ('completed','superseded') ORDER BY created_at, rowid",
        )
        .all(seatId) as RotationRow[]
    ).map(rotation);
  }

  /**
   * The worker's current generation: 1 from its (latest) registration, or the
   * committed rotation that made it a successor. Compactions before
   * `startedAt` never count, so enabling rotation does not rotate every
   * already-compacted worker at once. Later reports do not restart it.
   */
  workerGeneration(seatId: string, chatId: string): { generation: number; startedAt: number } {
    // The commit time is the lineage record's, which later writes to the
    // rotation (PR Watch retries, Incident flags) never move.
    const successor = this.db
      .prepare(
        `SELECT r.from_term, l.at AS updated_at FROM seat_worker_lineage l
           JOIN seat_rotations r ON r.id = l.rotation_id
          WHERE l.seat_id=? AND l.to_chat_id=? AND r.subject='worker'
            AND r.state IN ('worker_committed','completed')
          ORDER BY l.at DESC LIMIT 1`,
      )
      .get(seatId, chatId) as { from_term: number; updated_at: number } | undefined;
    // Durable state only: ledger compaction prunes the write history.
    const row = this.db
      .prepare(
        `SELECT r.updated_at AS updatedAt, s.started_at AS startedAt, h.joined_at AS joinedAt
           FROM seat_ledger_rows r
           LEFT JOIN seat_worker_starts s ON s.seat_id=r.seat_id AND s.chat_id=r.key
           LEFT JOIN seat_chat_history h ON h.seat_id=r.seat_id AND h.chat_id=r.key
          WHERE r.seat_id=? AND r.ledger='workers' AND r.key=?`,
      )
      .get(seatId, chatId) as
      { updatedAt: number; startedAt: number | null; joinedAt: number | null } | undefined;
    if (!row)
      throw new SeatError('seat_membership_missing', 'This chat is not a worker of the seat', {
        seat: seatId,
        chatId,
      });
    // Rows created before worker starts were recorded fall back to the chat's
    // first join of the seat, then to the row's latest write.
    const registeredAt = row.startedAt ?? row.joinedAt ?? row.updatedAt;
    if (successor && successor.updated_at >= registeredAt)
      return { generation: successor.from_term + 1, startedAt: successor.updated_at };
    return { generation: 1, startedAt: registeredAt };
  }

  /** The flush step's record for a worker rotation (null before the step ran). */
  workerFlush(id: string): WorkerFlushRecord | null {
    const row = this.db.prepare('SELECT flush FROM seat_rotations WHERE id=?').get(id) as
      { flush: string | null } | undefined;
    if (!row) throw new SeatError('seat_not_found', 'Rotation not found', { rotationId: id });
    return row.flush ? (JSON.parse(row.flush) as WorkerFlushRecord) : null;
  }

  /**
   * Record the flush step, only while the rotation is flushing. A new
   * `attempt` (with its delivery id, set before the prompt is delivered)
   * starts a clean record; an outcome settles the current attempt.
   */
  recordWorkerFlush(
    id: string,
    patch:
      | { attempt: number; deliveryId: string; requestedAt: number; rowRevision: number | null }
      | { outcome: SeatWorkerFlushOutcome; settledAt: number },
  ): WorkerFlushRecord {
    return this.db
      .transaction(() => {
        const current = this.rotation(id);
        if (current.subject !== 'worker' || current.state !== 'flushing')
          throw new SeatError('seat_rotation_conflict', 'The rotation is not flushing', {
            rotationId: id,
            state: current.state,
          });
        const prior = this.workerFlush(id);
        let next: WorkerFlushRecord;
        if ('attempt' in patch) next = { ...patch, outcome: null, settledAt: null };
        else if (prior) next = { ...prior, ...patch };
        else
          throw new SeatError('seat_rotation_conflict', 'No flush prompt was recorded', {
            rotationId: id,
          });
        this.db
          .prepare('UPDATE seat_rotations SET flush=?, updated_at=? WHERE id=?')
          .run(JSON.stringify(next), this.now(), id);
        return next;
      })
      .immediate();
  }

  /**
   * A worker held for its rotation: from the recorded flush prompt until the
   * rotation commits, is deferred or is superseded. Nothing but that prompt
   * may start a turn in it, so a frozen `landing` cannot go stale.
   */
  workerHold(chatId: string): {
    seat: string;
    rotationId: string;
    handoverId: string;
    /** The flush prompt exempt from the hold; null once its outcome is recorded. */
    flushDeliveryId: string | null;
    since: number;
  } | null {
    const open = this.openWorkerRotation(chatId);
    if (!open || !['flushing', 'planned', 'launching'].includes(open.state)) return null;
    const flush = this.workerFlush(open.id);
    if (!flush) return null;
    return {
      seat: open.seat,
      rotationId: open.id,
      handoverId: open.handoverId,
      // Only an unsettled flush prompt may still run; once its outcome is
      // recorded (for example stale after 20 min) it is held like any other.
      flushDeliveryId: flush.outcome === null ? flush.deliveryId : null,
      since: flush.requestedAt,
    };
  }

  /** Open worker rotations of every seat, archived ones included (restart
   * recovery; an archived seat's are superseded by the service). */
  openWorkerRotationsAll(): SeatRotation[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM seat_rotations WHERE subject='worker' AND state NOT IN ('completed','superseded') ORDER BY created_at, rowid",
        )
        .all() as RotationRow[]
    ).map(rotation);
  }

  latestWorkerRotation(chatId: string): SeatRotation | null {
    const row = this.db
      .prepare(
        "SELECT * FROM seat_rotations WHERE subject='worker' AND subject_chat_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1",
      )
      .get(chatId) as RotationRow | undefined;
    return row ? rotation(row) : null;
  }

  /** Completed worker rotations' receipts for the seat (oldest first). */
  workerRotationReceipts(seatId: string): SeatRotationReceipt[] {
    return (
      this.db
        .prepare(
          "SELECT receipt FROM seat_rotations WHERE subject='worker' AND seat_id=? AND state='completed' AND receipt IS NOT NULL ORDER BY created_at, rowid",
        )
        .all(seatId) as { receipt: string }[]
    ).map((row) => JSON.parse(row.receipt) as SeatRotationReceipt);
  }

  /**
   * Advance a rotation from an expected state. A stale caller (another tick or
   * a restart that already advanced it) is refused, never overwrites.
   */
  updateRotation(
    id: string,
    from: SeatRotationState | SeatRotationState[],
    patch: {
      state?: SeatRotationState;
      newChatId?: string;
      termRequestId?: string;
      attempt?: boolean;
      lastError?: { code: string; message: string } | null;
      nextAttemptAt?: number | null;
      receipt?: SeatRotationReceipt;
    },
  ): SeatRotation {
    return this.db
      .transaction(() => {
        const current = this.rotation(id);
        const allowed = Array.isArray(from) ? from : [from];
        if (!allowed.includes(current.state))
          throw new SeatError('seat_rotation_conflict', 'The rotation changed; reread it', {
            rotationId: id,
            state: current.state,
          });
        if (patch.newChatId && current.newChatId && current.newChatId !== patch.newChatId)
          throw new SeatError('seat_rotation_conflict', 'The rotation already has its new chat', {
            rotationId: id,
          });
        const at = this.now();
        this.db
          .prepare(
            `UPDATE seat_rotations SET state=coalesce(?, state), new_chat_id=coalesce(?, new_chat_id),
             term_request_id=coalesce(?, term_request_id), attempts=attempts+?,
             last_error=CASE WHEN ? THEN ? ELSE last_error END,
             next_attempt_at=CASE WHEN ? THEN ? ELSE next_attempt_at END,
             receipt=coalesce(?, receipt), updated_at=? WHERE id=?`,
          )
          .run(
            patch.state ?? null,
            patch.newChatId ?? null,
            patch.termRequestId ?? null,
            patch.attempt ? 1 : 0,
            patch.lastError !== undefined ? 1 : 0,
            patch.lastError ? JSON.stringify({ ...patch.lastError, at }) : null,
            patch.nextAttemptAt !== undefined ? 1 : 0,
            patch.nextAttemptAt ?? null,
            patch.receipt ? JSON.stringify(patch.receipt) : null,
            at,
            id,
          );
        return this.rotation(id);
      })
      .immediate();
  }

  /**
   * The operator login under which this seat's automatic rotation runs. Set by
   * an interactive operator action on the seat (create, bind or rotate); the
   * rotation never invents authority. Not a credential: an id and its expiry.
   */
  setRotationAuthority(seatId: string, auth: { id: string; expiresAt: number }) {
    this.seat(seatId);
    this.db
      .prepare(
        'INSERT INTO seat_rotation_authority VALUES (?,?,?) ON CONFLICT(seat_id) DO UPDATE SET auth=excluded.auth, updated_at=excluded.updated_at',
      )
      .run(seatId, JSON.stringify({ id: auth.id, expiresAt: auth.expiresAt }), this.now());
  }

  rotationAuthority(seatId: string): { id: string; expiresAt: number } | null {
    const row = this.db
      .prepare('SELECT auth FROM seat_rotation_authority WHERE seat_id=?')
      .get(seatId) as { auth: string } | undefined;
    return row ? (JSON.parse(row.auth) as { id: string; expiresAt: number }) : null;
  }

  /** The ledger fingerprint the last delivered check-in for this timer saw. */
  checkIn(seatId: string, timerId: string): { fingerprint: string; deliveryId: string } | null {
    const row = this.db
      .prepare('SELECT fingerprint, delivery_id FROM seat_checkins WHERE seat_id=? AND timer_id=?')
      .get(seatId, timerId) as { fingerprint: string; delivery_id: string } | undefined;
    return row ? { fingerprint: row.fingerprint, deliveryId: row.delivery_id } : null;
  }

  /** A check-in is about to be delivered with this fingerprint. Recorded once
   * per delivery, so a retried delivery is not counted (or skipped) twice. */
  recordCheckIn(seatId: string, timerId: string, fingerprint: string, deliveryId: string) {
    this.db
      .prepare(
        `INSERT INTO seat_checkins (seat_id, timer_id, fingerprint, delivery_id, updated_at, delivered)
         VALUES (?,?,?,?,?,1) ON CONFLICT(seat_id, timer_id) DO UPDATE SET
         delivered=delivered + (delivery_id <> excluded.delivery_id),
         fingerprint=excluded.fingerprint, delivery_id=excluded.delivery_id, updated_at=excluded.updated_at`,
      )
      .run(seatId, timerId, fingerprint, deliveryId, this.now());
  }

  recordCheckInSkipped(seatId: string, timerId: string) {
    this.db
      .prepare(
        'UPDATE seat_checkins SET skipped=skipped+1, updated_at=? WHERE seat_id=? AND timer_id=?',
      )
      .run(this.now(), seatId, timerId);
  }

  /** Measured check-in cost: delivered check-ins used a model turn, skipped did not. */
  checkInCounts(seatId: string): { delivered: number; skipped: number } {
    const row = this.db
      .prepare(
        'SELECT coalesce(sum(delivered),0) AS delivered, coalesce(sum(skipped),0) AS skipped FROM seat_checkins WHERE seat_id=?',
      )
      .get(seatId) as { delivered: number; skipped: number };
    return row;
  }

  /**
   * Ledger revisions written by anyone other than `chatId` (the term itself).
   * A check-in compares these: the seat's own writes are not news to it.
   */
  externalRevisions(seatId: string, chatId: string): LedgerRevisions {
    // Compacted writes are summarized by their checkpoint, which counts as
    // already-seen news: compaction may cause at most one extra check-in.
    const rows = this.db
      .prepare(
        `SELECT ledger, MAX(revision) AS revision FROM (
           SELECT ledger, revision FROM seat_ledger_writes WHERE seat_id=? AND updated_by<>?
           UNION ALL SELECT ledger, through_revision FROM seat_ledger_checkpoints WHERE seat_id=?
         ) GROUP BY ledger`,
      )
      .all(seatId, chatId, seatId) as { ledger: StoredSeatLedgerName; revision: number }[];
    const result = Object.fromEntries(
      STORED_SEAT_LEDGERS.map((name) => [name, 0]),
    ) as LedgerRevisions;
    for (const row of rows) result[row.ledger] = row.revision;
    return result;
  }

  /** Ledger storage for Seat info and health: open rows, retained writes, compaction. */
  storage(seatId: string): SeatLedgerStorage {
    this.seat(seatId);
    const revisions = this.ledgerRevisions(seatId);
    const ledgers = STORED_SEAT_LEDGERS.map((ledger) => {
      const open = this.db
        .prepare('SELECT COUNT(*) AS n FROM seat_ledger_rows WHERE seat_id=? AND ledger=?')
        .get(seatId, ledger) as { n: number };
      const retained = this.db
        .prepare(
          'SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(entries)), 0) AS bytes FROM seat_ledger_writes WHERE seat_id=? AND ledger=?',
        )
        .get(seatId, ledger) as { n: number; bytes: number };
      return {
        ledger,
        revision: revisions[ledger],
        openRows: open.n,
        cap: SEAT_LEDGER_ROW_CAPS[ledger],
        retainedWrites: retained.n,
        retainedBytes: retained.bytes,
        checkpoint: this.checkpoint(seatId, ledger),
      };
    });
    const now = this.now();
    const decisionsToReview = this.ledger(seatId, 'decisions')
      .entries.filter((row) => {
        const decided = Date.parse(row.data.at);
        return (
          now - (Number.isFinite(decided) ? decided : row.updatedAt) >=
          SEAT_RETENTION.decisionReviewMs
        );
      })
      .map((row) => row.key);
    const last = this.db
      .prepare(
        'SELECT at, status, code, writes FROM seat_compactions WHERE seat_id=? ORDER BY id DESC LIMIT 1',
      )
      .get(seatId) as
      | {
          at: number;
          status: NonNullable<SeatLedgerStorage['lastCompaction']>['status'];
          code: string | null;
          writes: number;
        }
      | undefined;
    return {
      seat: seatId,
      ledgers,
      decisionsToReview,
      lastCompaction: last
        ? {
            at: last.at,
            status: last.status,
            ...(last.code ? { code: last.code } : {}),
            ...(last.writes ? { writes: last.writes } : {}),
          }
        : null,
    };
  }

  /**
   * What compaction may remove now. Writes are kept for the current and the
   * previous term, and for at least SEAT_RETENTION.writeRetentionMs. Older
   * writes are due only up to the newest ended term whose handover snapshot is
   * in Telos, and only through the revision that snapshot recorded, so their
   * resulting state is already retained. The caller archives the returned
   * JSONL to the seat's own Telos item and applies the plan only after a
   * confirmed receipt (applyCompaction).
   */
  compactionPlan(seatId: string, maxBytes = COMPACTION_BATCH_BYTES): CompactionPlan {
    const seat = this.seat(seatId);
    const lastTerm =
      seat.currentTerm?.term ??
      (
        this.db
          .prepare('SELECT COALESCE(MAX(term), 0) AS last FROM seat_terms WHERE seat_id=?')
          .get(seatId) as { last: number }
      ).last;
    // Current and previous term stay in full.
    const oldest = lastTerm - 2;
    if (oldest < 1) return { status: 'nothing_due' };
    const handover = this.db
      .prepare(
        'SELECT term, ended_at, ledger_revisions, snapshot FROM seat_terms WHERE seat_id=? AND term<=? AND ended_at IS NOT NULL AND snapshot IS NOT NULL AND ledger_revisions IS NOT NULL ORDER BY term DESC LIMIT 1',
      )
      .get(seatId, oldest) as
      { term: number; ended_at: number; ledger_revisions: string; snapshot: string } | undefined;
    const cutoff = this.now() - SEAT_RETENTION.writeRetentionMs;
    const old = (
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM seat_ledger_writes w WHERE w.seat_id=? AND w.updated_at<=?
             AND w.term<=?`,
        )
        .get(seatId, cutoff, oldest) as { n: number }
    ).n;
    if (!handover)
      return old ? { status: 'blocked', code: 'no_snapshot' } : { status: 'nothing_due' };
    const handedOver = JSON.parse(handover.ledger_revisions) as LedgerRevisions;
    const ledgers: CompactionLedgerPlan[] = [];
    const lines: string[] = [];
    let bytes = 0;
    let jsonlBytes = 0;
    for (const ledger of STORED_SEAT_LEDGERS) {
      // Through the revision the snapshot recorded, and only writes past retention.
      const through = (
        this.db
          .prepare(
            'SELECT MAX(revision) AS through FROM seat_ledger_writes WHERE seat_id=? AND ledger=? AND revision<=? AND updated_at<=?',
          )
          .get(seatId, ledger, handedOver[ledger] ?? 0, cutoff) as { through: number | null }
      ).through;
      if (!through) continue;
      const rows = this.db
        .prepare(
          'SELECT * FROM seat_ledger_writes WHERE seat_id=? AND ledger=? AND revision<=? ORDER BY revision',
        )
        .all(seatId, ledger, through) as Array<WriteRow & { request_id: string }>;
      let ledgerBytes = 0;
      const included: typeof rows = [];
      for (const row of rows) {
        const entries = JSON.parse(row.entries) as SeatLedgerWrite['entries'];
        // Confidential data is refused at write; never move any to an archive.
        if (entries.some((entry) => entry.label === 'confidential'))
          return { status: 'blocked', code: 'confidential_entries' };
        // One archive revision stays under Telos's artifact limit; the rest
        // compacts on the next run, oldest first.
        const line = JSON.stringify({
          seat: seatId,
          ledger,
          revision: row.revision,
          term: row.term,
          updatedBy: row.updated_by,
          updatedAt: row.updated_at,
          source: row.source,
          requestId: row.request_id,
          entries,
        });
        // UTF-8 bytes, as the artifact store measures them.
        const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
        if (jsonlBytes + lineBytes > maxBytes) break;
        jsonlBytes += lineBytes;
        included.push(row);
        ledgerBytes += row.entries.length;
        lines.push(line);
      }
      if (!included.length) continue;
      const last = included[included.length - 1];
      ledgers.push({
        ledger,
        throughRevision: last.revision,
        count: included.length,
        bytes: ledgerBytes,
        lastUpdatedBy: last.updated_by,
        lastUpdatedAt: last.updated_at,
      });
      bytes += ledgerBytes;
    }
    if (!ledgers.length) return { status: 'nothing_due' };
    // Each seat archives only to its own Telos item (labels never cross seats).
    if (!seat.telosItemId) return { status: 'blocked', code: 'no_telos_item' };
    return {
      status: 'due',
      seat: seatId,
      itemId: seat.telosItemId,
      throughTerm: handover.term,
      ledgers,
      bytes,
      jsonl: `${lines.join('\n')}\n`,
    };
  }

  /**
   * Replace the planned writes with checkpoints, after the archive receipt.
   * Refused (nothing deleted) if the writes changed since the plan.
   */
  applyCompaction(
    plan: Extract<CompactionPlan, { status: 'due' }>,
    archive: SeatLedgerCheckpoint['archive'],
  ): { writes: number } {
    return this.db
      .transaction(() => {
        const at = this.now();
        let total = 0;
        for (const item of plan.ledgers) {
          const found = this.db
            .prepare(
              'SELECT COUNT(*) AS n, MAX(revision) AS through FROM seat_ledger_writes WHERE seat_id=? AND ledger=? AND revision<=?',
            )
            .get(plan.seat, item.ledger, item.throughRevision) as {
            n: number;
            through: number | null;
          };
          if (found.n !== item.count || found.through !== item.throughRevision)
            throw new SeatError(
              'seat_compaction_conflict',
              'The writes changed after the compaction plan; plan again',
              { seat: plan.seat, ledger: item.ledger },
            );
        }
        for (const item of plan.ledgers) {
          const prior = this.checkpoint(plan.seat, item.ledger);
          this.db
            .prepare(
              `INSERT INTO seat_ledger_checkpoints (seat_id, ledger, through_revision, through_term,
                 last_updated_by, last_updated_at, compacted_at, writes, bytes, archive)
               VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(seat_id, ledger) DO UPDATE SET
                 through_revision=excluded.through_revision, through_term=excluded.through_term,
                 last_updated_by=excluded.last_updated_by, last_updated_at=excluded.last_updated_at,
                 compacted_at=excluded.compacted_at, writes=excluded.writes, bytes=excluded.bytes,
                 archive=excluded.archive`,
            )
            .run(
              plan.seat,
              item.ledger,
              item.throughRevision,
              plan.throughTerm,
              item.lastUpdatedBy,
              item.lastUpdatedAt,
              at,
              (prior?.writes ?? 0) + item.count,
              (prior?.bytes ?? 0) + item.bytes,
              JSON.stringify(archive),
            );
          this.db
            .prepare('DELETE FROM seat_ledger_writes WHERE seat_id=? AND ledger=? AND revision<=?')
            .run(plan.seat, item.ledger, item.throughRevision);
          total += item.count;
        }
        this.recordCompaction(plan.seat, 'compacted', undefined, total);
        return { writes: total };
      })
      .immediate();
  }

  /** One compaction outcome for Seat info and health; the newest 50 per seat are kept. */
  recordCompaction(
    seatId: string,
    status: NonNullable<SeatLedgerStorage['lastCompaction']>['status'],
    code?: string,
    writes = 0,
  ) {
    this.db
      .prepare(
        'INSERT INTO seat_compactions (seat_id, at, status, code, writes) VALUES (?,?,?,?,?)',
      )
      .run(seatId, this.now(), status, code ?? null, writes);
    this.db
      .prepare(
        'DELETE FROM seat_compactions WHERE seat_id=? AND id NOT IN (SELECT id FROM seat_compactions WHERE seat_id=? ORDER BY id DESC LIMIT ?)',
      )
      .run(seatId, seatId, COMPACTION_LOG_LIMIT);
  }

  /**
   * Operator: promote a decision to the seat charter (the durable rule store)
   * and close its row, in one transaction. A default charter is materialized
   * first, so the term keeps its built-in instructions. `requestId` makes an
   * exact retry return the same result.
   */
  promoteDecision(input: { seatId: string; key: string; requestId: string }): {
    seat: SeatRecord;
    receipt: AppendReceipt;
  } {
    return this.db
      .transaction(() => {
        const seat = this.seat(input.seatId);
        this.assertActive(seat);
        const prior = this.db
          .prepare('SELECT 1 FROM seat_ledger_writes WHERE seat_id=? AND request_id=?')
          .get(seat.id, input.requestId);
        const close = (expectedRevision: number) =>
          this.append({
            seatId: seat.id,
            ledger: 'decisions',
            chatId: OPERATOR_AUTHOR,
            operator: true,
            expectedRevision,
            requestId: input.requestId,
            source: 'Promoted to the seat charter by the operator in Mitzo',
            entries: [{ key: input.key, op: 'close' }],
          });
        if (prior)
          return {
            seat,
            receipt: close(this.priorExpectedRevision(seat.id, input.requestId)),
          };
        const row = this.ledger(seat.id, 'decisions').entries.find(
          (entry) => entry.key === input.key,
        );
        if (!row)
          throw new SeatError('decision_not_found', 'That decision is not open in this seat', {
            seat: seat.id,
            key: input.key,
          });
        const charter = resolveSeatCharter(seat).text;
        // A rejected approach becomes a durable lesson ("don't retry"), kept
        // apart from the standing rules; each carries its stated why.
        const heading =
          row.data.outcome === 'rejected'
            ? REJECTED_CHARTER_HEADING
            : 'Standing decisions (promoted from the decisions ledger):';
        const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
        const line = `- ${flat(row.data.decision)}${row.data.why ? ` Why: ${flat(row.data.why)}.` : ''} (${row.data.by}, ${row.data.at})`;
        const next = addUnderHeading(charter, heading, line);
        if (next.length > SEAT_CHARTER_MAX_CHARS)
          throw new SeatError(
            'seat_charter_full',
            `The charter would exceed ${SEAT_CHARTER_MAX_CHARS} characters; edit it in Seat info first`,
            { seat: seat.id, length: next.length },
          );
        this.db
          .prepare('UPDATE seats SET charter=?, revision=revision+1 WHERE id=?')
          .run(next, seat.id);
        const receipt = close(this.ledgerRevisions(seat.id).decisions);
        return { seat: this.seat(seat.id), receipt };
      })
      .immediate();
  }
}

/** Charter heading for promoted rejected approaches (failed attempts). */
export const REJECTED_CHARTER_HEADING = "Rejected approaches (don't retry):";
/** Add a line at the end of a heading's paragraph, creating the heading last if absent. */
function addUnderHeading(charter: string, heading: string, line: string): string {
  const at = charter.indexOf(heading);
  if (at < 0) return `${charter}\n\n${heading}\n${line}`;
  const end = charter.indexOf('\n\n', at);
  return end < 0 ? `${charter}\n${line}` : `${charter.slice(0, end)}\n${line}${charter.slice(end)}`;
}

export interface CompactionLedgerPlan {
  ledger: StoredSeatLedgerName;
  throughRevision: number;
  count: number;
  bytes: number;
  lastUpdatedBy: string;
  lastUpdatedAt: number;
}
export type CompactionPlan =
  | { status: 'nothing_due' }
  | { status: 'blocked'; code: 'no_snapshot' | 'no_telos_item' | 'confidential_entries' }
  | {
      status: 'due';
      seat: string;
      itemId: string;
      throughTerm: number;
      ledgers: CompactionLedgerPlan[];
      bytes: number;
      /** One JSON write per line, the archive's exact bytes. */
      jsonl: string;
    };

interface RotationRow {
  id: string;
  seat_id: string;
  subject: SeatRotation['subject'];
  subject_chat_id: string | null;
  from_term: number;
  from_chat_id: string;
  trigger: SeatRotationTrigger;
  reason: string;
  state: SeatRotationState;
  new_chat_id: string | null;
  attempts: number;
  last_error: string | null;
  next_attempt_at: number | null;
  created_at: number;
  updated_at: number;
  receipt: string | null;
}
function rotation(row: RotationRow): SeatRotation {
  return {
    id: row.id,
    handoverId: seatHandoverId(row.id),
    seat: row.seat_id,
    subject: row.subject,
    subjectChatId: row.subject_chat_id,
    fromTerm: row.from_term,
    fromChatId: row.from_chat_id,
    trigger: row.trigger,
    reason: row.reason,
    state: row.state,
    newChatId: row.new_chat_id,
    attempts: row.attempts,
    lastError: row.last_error ? JSON.parse(row.last_error) : null,
    nextAttemptAt: row.next_attempt_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    receipt: row.receipt ? JSON.parse(row.receipt) : null,
  };
}

const repositoryLog = createLogger('seat-store');
