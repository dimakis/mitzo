import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import {
  STORED_SEAT_LEDGERS,
  seatLedgerEntrySchemas,
  type SeatLedgerEntry,
  type SeatLedgerEntryInput,
  type SeatLedgerView,
  type SeatLedgerWrite,
  type SeatRecord,
  type SeatSnapshotReceipt,
  type SeatTerm,
  type StoredSeatLedgerName,
} from '@mitzo/protocol';

/** Stable, user-safe refusal codes. Messages never echo entry payloads. */
export type SeatErrorCode =
  | 'seat_not_found'
  | 'seat_invalid'
  | 'seat_exists'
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
  | 'handover_ledgers_changed';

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
export type LedgerRevisions = Record<StoredSeatLedgerName, number>;

export interface AppendReceipt {
  status: 'appended' | 'replayed';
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
}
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

const seatId = /^[a-z0-9][a-z0-9-]{0,79}$/;
const HISTORY_LIMIT = 50;

function term(row: TermRow): SeatTerm {
  return {
    term: row.term,
    chatId: row.chat_id,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    reason: row.reason,
    ledgerRevisions: row.ledger_revisions ? JSON.parse(row.ledger_revisions) : null,
    snapshot: row.snapshot ? JSON.parse(row.snapshot) : null,
  };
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
    `);
  }

  close() {
    this.db.close();
  }

  createSeat(input: { id: string; title: string; telosItemId: string }): SeatRecord {
    if (!seatId.test(input.id))
      throw new SeatError('seat_invalid', 'Seat id must be lowercase letters, digits or -');
    const created = this.db
      .prepare(
        'INSERT OR IGNORE INTO seats (id, title, telos_item_id, created_at) VALUES (?,?,?,?)',
      )
      .run(input.id, input.title.trim(), input.telosItemId, this.now()).changes;
    if (!created) throw new SeatError('seat_exists', 'Seat already exists', { seat: input.id });
    return this.seat(input.id);
  }

  seats(): SeatRecord[] {
    return (
      this.db.prepare('SELECT id FROM seats ORDER BY created_at, id').all() as { id: string }[]
    ).map((row) => this.seat(row.id));
  }

  seat(id: string): SeatRecord {
    const row = this.db.prepare('SELECT * FROM seats WHERE id=?').get(id) as
      { id: string; title: string; telos_item_id: string; created_at: number } | undefined;
    if (!row) throw new SeatError('seat_not_found', 'Seat not found', { seat: id });
    const current = this.db
      .prepare(
        'SELECT * FROM seat_terms WHERE seat_id=? AND ended_at IS NULL ORDER BY term DESC LIMIT 1',
      )
      .get(id) as TermRow | undefined;
    return {
      id: row.id,
      title: row.title,
      telosItemId: row.telos_item_id,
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

  ledgerRevisions(id: string): LedgerRevisions {
    const rows = this.db
      .prepare(
        'SELECT ledger, MAX(revision) AS revision FROM seat_ledger_writes WHERE seat_id=? GROUP BY ledger',
      )
      .all(id) as { ledger: StoredSeatLedgerName; revision: number }[];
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
    const previous = this.db
      .prepare('SELECT * FROM seat_terms WHERE seat_id=? AND term=?')
      .get(seatId, row.term - 1) as TermRow | undefined;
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
  }): SeatTerm {
    return this.db
      .transaction(() => {
        const seat = this.seat(input.seatId);
        const replay = this.termRequest(seat.id, input.requestId, input.chatId);
        if (replay) return replay.term;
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
        if (seat.currentTerm)
          this.db
            .prepare(
              'UPDATE seat_terms SET ended_at=?, ledger_revisions=?, snapshot=? WHERE seat_id=? AND term=?',
            )
            .run(
              at,
              JSON.stringify(revisions),
              input.snapshot ? JSON.stringify(input.snapshot) : null,
              seat.id,
              current,
            );
        this.db
          .prepare(
            'INSERT INTO seat_terms (seat_id, term, chat_id, started_at, reason, request_id) VALUES (?,?,?,?,?,?)',
          )
          .run(
            seat.id,
            current + 1,
            input.chatId,
            at,
            input.reason.trim().slice(0, 500),
            input.requestId,
          );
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

  ledger<L extends StoredSeatLedgerName>(id: string, ledger: L): SeatLedgerView<L> {
    this.seat(id);
    const head = this.db
      .prepare(
        'SELECT revision, updated_by, updated_at FROM seat_ledger_writes WHERE seat_id=? AND ledger=? ORDER BY revision DESC LIMIT 1',
      )
      .get(id, ledger) as { revision: number; updated_by: string; updated_at: number } | undefined;
    const entries = (
      this.db
        .prepare('SELECT * FROM seat_ledger_rows WHERE seat_id=? AND ledger=? ORDER BY key')
        .all(id, ledger) as Array<{
        key: string;
        revision: number;
        updated_by: string;
        updated_at: number;
        source: string;
        data: string;
      }>
    ).map((row): SeatLedgerEntry<L> => ({
      key: row.key,
      revision: row.revision,
      updatedBy: row.updated_by,
      updatedAt: row.updated_at,
      source: row.source,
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
    return { writes: page, nextAfterRevision: more ? page[page.length - 1].revision : null };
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
   * Former terms are read-only history. Everyone else is refused.
   */
  append(input: {
    seatId: string;
    ledger: StoredSeatLedgerName | 'needs_you';
    chatId: string;
    expectedRevision: number;
    requestId: string;
    source: string;
    entries: SeatLedgerEntryInput[];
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
    const entries = input.entries.map((entry, index) => {
      const op = entry.op ?? 'upsert';
      if (op === 'close') {
        if (entry.data !== undefined)
          throw new SeatError('ledger_entry_invalid', 'close entries carry no data', { index });
        return { key: entry.key, op, data: undefined };
      }
      const parsed = seatLedgerEntrySchemas[ledger].safeParse(entry.data ?? {});
      if (!parsed.success)
        throw new SeatError('ledger_entry_invalid', 'Entry does not match the ledger schema', {
          ledger,
          index,
          path: parsed.error.issues[0]?.path.join('.') ?? '',
          issue: parsed.error.issues[0]?.message ?? 'invalid',
        });
      // One worker identity: membership, own-report checks and Needs you all read it.
      if (ledger === 'workers' && (parsed.data as { chatId: string }).chatId !== entry.key)
        throw new SeatError('ledger_entry_invalid', 'A workers row key must equal its chatId', {
          ledger,
          index,
          path: 'chatId',
        });
      return { key: entry.key, op, data: parsed.data as unknown };
    });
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
        const ownReport =
          role === 'worker' &&
          ledger === 'workers' &&
          entries.every(
            (entry) =>
              entry.op === 'upsert' &&
              entry.key === input.chatId &&
              (entry.data as { chatId: string }).chatId === input.chatId,
          );
        if (role !== 'term' && !ownReport)
          throw new SeatError(
            'ledger_writer_unauthorized',
            role === 'worker'
              ? 'Workers may append only their own Workers report'
              : role === 'former_term'
                ? 'A former term is read-only history'
                : 'Only the seat term and its workers write ledgers',
            { seat: seat.id, ledger, chatId: input.chatId, role: role ?? null },
          );
        const current = this.ledgerRevisions(seat.id)[ledger];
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
            JSON.stringify(entries),
            input.requestId,
            fingerprint,
          );
        const upsert = this.db.prepare(
          'INSERT INTO seat_ledger_rows (seat_id, ledger, key, revision, updated_by, updated_at, source, data) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(seat_id, ledger, key) DO UPDATE SET revision=excluded.revision, updated_by=excluded.updated_by, updated_at=excluded.updated_at, source=excluded.source, data=excluded.data',
        );
        const remove = this.db.prepare(
          'DELETE FROM seat_ledger_rows WHERE seat_id=? AND ledger=? AND key=?',
        );
        for (const entry of entries)
          if (entry.op === 'close') remove.run(seat.id, ledger, entry.key);
          else
            upsert.run(
              seat.id,
              ledger,
              entry.key,
              revision,
              input.chatId,
              at,
              source,
              JSON.stringify(entry.data),
            );
        return {
          status: 'appended',
          seat: seat.id,
          ledger,
          revision,
          term: termNumber,
          updatedBy: input.chatId,
          updatedAt: at,
          entries: entries.length,
        };
      })
      .immediate();
  }
}
