import type Database from 'better-sqlite3';
import type {
  StoredEvent,
  SessionMeta,
  SessionState,
  ClientSessionState,
  ExecutionToken,
} from './types.js';
import type { ProviderAttemptRecord } from './execution-ledger.js';
import {
  ordinaryRetractionEventSql,
  validateOrdinaryRetractions,
} from './message-retraction-store.js';

interface HistoryRow {
  seq: number;
  type: string;
  created_at: number;
  qualified: number;
  message_id: string | null;
  block_id: string | number | null;
  block_type: string | null;
  text: Buffer | null;
  text_truncated: number | null;
}
// The same audience/type projection serves forward, reverse and query context
// reads. Never select arbitrary payloads into a history consumer.
const HISTORY_COLUMNS = (visibleText = '1') => `seq, type, created_at,
  seat_id IS NOT NULL OR symposium_provenance IS NOT NULL
    OR CASE WHEN type IN ('user_message','block_delta','message_start','message_end','block_start','block_end')
      THEN json_extract(payload,'$.seatId') IS NOT NULL
        OR json_extract(payload,'$.symposiumProvenance') IS NOT NULL
      ELSE 0 END AS qualified,
  CASE WHEN type IN ('user_message','block_delta','message_start','message_end','block_start','block_end') AND json_type(payload,'$.messageId')='text'
    AND length(CAST(json_extract(payload,'$.messageId') AS BLOB)) <= 512
    THEN json_extract(payload,'$.messageId') END AS message_id,
  CASE WHEN type IN ('block_delta','block_start','block_end') AND json_type(payload,'$.blockId') IN ('text','integer')
    AND length(CAST(json_extract(payload,'$.blockId') AS BLOB)) <= 256
    THEN json_extract(payload,'$.blockId') END AS block_id,
  CASE WHEN type IN ('block_delta','block_start','block_end') AND json_type(payload,'$.blockType')='text'
    AND length(CAST(json_extract(payload,'$.blockType') AS BLOB)) <= 32
    THEN json_extract(payload,'$.blockType') END AS block_type,
  CASE
    WHEN type='user_message' AND json_type(payload,'$.text')='text'
      THEN substr(CAST(json_extract(payload,'$.text') AS BLOB),:textStart,:textLength)
    WHEN type='block_delta' AND json_extract(payload,'$.blockType')='text'
      AND json_type(payload,'$.delta')='text'
      AND ${visibleText}
      THEN substr(CAST(json_extract(payload,'$.delta') AS BLOB),:textStart,:textLength)
  END AS text,
  CASE
    WHEN type='user_message' AND json_type(payload,'$.text')='text'
      THEN length(CAST(json_extract(payload,'$.text') AS BLOB))>:textLength
    WHEN type='block_delta' AND json_extract(payload,'$.blockType')='text'
      AND json_type(payload,'$.delta')='text'
      AND ${visibleText}
      THEN length(CAST(json_extract(payload,'$.delta') AS BLOB))>:textLength
  END AS text_truncated`;

// Public history is a projection at the caller's immutable highwater. Keep the
// original event rows/cursors and byte/scan bounds, but never hydrate withdrawn
// text. A later-page receipt applies to earlier pages and query look-behind.
const VISIBLE_HISTORY_TEXT = `NOT EXISTS (
  SELECT 1 FROM events r WHERE r.session_id=events.session_id AND r.seq<=:historyThrough
  AND r.type='message_retracted' AND ${ordinaryRetractionEventSql('r')}
  AND json_extract(r.payload,'$.messageId')=json_extract(events.payload,'$.messageId')
  AND json_type(r.payload,'$.toolId') IS NULL)`;

function historyEvent(sessionId: string, row: HistoryRow): StoredEvent {
  const text = row.text?.toString('utf8') ?? null;
  return {
    seq: row.seq,
    sessionId,
    type: row.type,
    createdAt: row.created_at,
    ...(row.qualified ? { seatId: 'unsupported-history-audience' } : {}),
    payload: {
      ...(row.text_truncated ? { historyTextTruncated: true } : {}),
      messageId: row.message_id ?? undefined,
      blockId: row.block_id ?? undefined,
      ...(row.type === 'block_delta' ? { blockType: row.block_type, delta: text } : {}),
      ...(['block_start', 'block_end'].includes(row.type) ? { blockType: row.block_type } : {}),
      ...(row.type === 'user_message' ? { text } : {}),
    },
  };
}

export interface ConversationTextEvent {
  seq: number;
  kind: 'user' | 'assistant_delta' | 'assistant_end';
  messageId: string;
  text: string;
}

/** One transactionally consistent durable boundary used by reconnect delivery. */
export interface ReconnectState {
  session: SessionMeta | null;
  clientState: ClientSessionState | null;
  events: StoredEvent[];
  /** Highest event sequence included in the durable boundary. */
  cursor: number;
  /** False when the client claims a sequence beyond this boundary. */
  cursorValid: boolean;
  providerAttempts: ProviderAttemptRecord[];
}

/** Borrow the EventStore connection, prepared reads and public dispatch hooks.
 * EventStore alone owns schema, migration, event decoding and close. */
export interface ConversationReplayOwner<Row> {
  database(): Database.Database | null;
  statements: {
    eventsAfter: Database.Statement;
    eventsAfterLimited: Database.Statement;
    sessionEvents: Database.Statement;
    recentConversationText: Database.Statement;
  };
  eventFromRow(row: Row): StoredEvent;
  getSession(id: string): SessionMeta | null;
  getSessionClientState(id: string): ClientSessionState | null;
  getProviderAttempts(token: ExecutionToken): ProviderAttemptRecord[];
  toClientState(state: SessionState): ClientSessionState;
}

/** Read projections and one transactionally consistent reconnect boundary. */
export class ConversationReplayStore<Row> {
  constructor(private readonly owner: ConversationReplayOwner<Row>) {}
  private get db() {
    return this.owner.database();
  }
  private get stmts() {
    return this.owner.statements;
  }

  getEventsAfter(sessionId: string, afterSeq: number, limit?: number): StoredEvent[] {
    const rows =
      limit != null
        ? this.stmts.eventsAfterLimited.all(sessionId, afterSeq, limit)
        : this.stmts.eventsAfter.all(sessionId, afterSeq);
    return (rows as Row[]).map((row) => this.owner.eventFromRow(row));
  }

  /** Bounded raw-event traversal with a narrow text projection. Large tool,
   * reasoning and configuration payloads never enter JavaScript. A byte budget
   * can end a page before its event budget; neither implies complete coverage.
   * The original caller owns authorization and the immutable highwater. */
  getHistoryEventPage(
    sessionId: string,
    afterSeq: number,
    throughSeq: number,
    limit: number,
    beforeSeq?: number,
    recent = false,
  ): { events: StoredEvent[]; hasMore: boolean } {
    if (
      ![afterSeq, throughSeq, ...(beforeSeq === undefined ? [] : [beforeSeq])].every(
        (seq) => Number.isSafeInteger(seq) && seq >= 0,
      ) ||
      afterSeq > throughSeq ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 8192
    )
      throw Error('Invalid history event page bounds');
    validateOrdinaryRetractions(this.db!, sessionId, throughSeq);
    const rows = this.db!.prepare(
      `SELECT ${HISTORY_COLUMNS(VISIBLE_HISTORY_TEXT)}
       FROM events WHERE session_id=? AND seq>? AND seq<=?
       ORDER BY seq ${recent ? 'DESC' : 'ASC'} LIMIT ?`,
    ).iterate(
      { textStart: 1, textLength: 32769, historyThrough: throughSeq },
      sessionId,
      afterSeq,
      Math.min(throughSeq, beforeSeq === undefined ? throughSeq : beforeSeq - 1),
      limit + 1,
    );
    const events: StoredEvent[] = [];
    let bytes = 0;
    for (const value of rows) {
      const row = value as HistoryRow;
      const size = row.text === null ? 0 : Buffer.byteLength(row.text);
      if (events.length >= limit || (events.length > 0 && bytes + size > 131072))
        return { events, hasMore: true };
      bytes += size;
      events.push(historyEvent(sessionId, row));
    }
    return { events, hasMore: false };
  }

  /** The existing message-ID index bounds query look-behind even when
   * thousands of excluded tool events separate two visible fragments. */
  getHistoryMessagePrefix(
    sessionId: string,
    messageId: string,
    beforeSeq: number,
    limit: number,
    throughSeq = beforeSeq,
  ): StoredEvent[] {
    if (
      !Number.isSafeInteger(beforeSeq) ||
      beforeSeq < 0 ||
      !Number.isSafeInteger(throughSeq) ||
      throughSeq < beforeSeq ||
      !messageId ||
      messageId.length > 512 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 512
    )
      throw Error('Invalid history context bounds');
    validateOrdinaryRetractions(this.db!, sessionId, throughSeq);
    const rows = this.db!.prepare(
      `SELECT ${HISTORY_COLUMNS(VISIBLE_HISTORY_TEXT)} FROM events
       WHERE session_id=? AND type='block_delta' AND json_extract(payload,'$.messageId')=? AND seq<?
       ORDER BY seq DESC LIMIT ?`,
    ).all(
      { textStart: -2048, textLength: 2048, historyThrough: throughSeq },
      sessionId,
      messageId,
      beforeSeq,
      limit,
    ) as HistoryRow[];
    return rows.reverse().map((row) => historyEvent(sessionId, row));
  }

  /** Session-list naming examines only a small chronological prefix. Preserve
   * message/block and closeout boundaries, never decode arbitrary payloads or
   * continue scanning a long chat merely to repair a generic display title. */
  getSessionNamingEvents(
    sessionId: string,
    options: { includeRecentRequests?: boolean } = {},
  ): StoredEvent[] {
    const rows = this.db!.prepare(
      `SELECT ${HISTORY_COLUMNS()},
        CASE WHEN type='user_message' THEN json_extract(payload,'$.source')='closeout' ELSE 0 END AS closeout
       FROM events WHERE session_id=? ORDER BY seq LIMIT 256`,
    ).iterate({ textStart: 1, textLength: 32769 }, sessionId);
    const events: StoredEvent[] = [];
    let bytes = 0;
    for (const value of rows) {
      const row = value as HistoryRow & { closeout: number | null };
      bytes += row.text?.length ?? 0;
      // A clipped event could contain an unfinished code/closeout boundary.
      // Retain only the complete prefix, then fall back to the stable chat ID.
      if (row.text_truncated || bytes > 32768) break;
      const event = historyEvent(sessionId, row);
      if (row.closeout) event.payload.source = 'closeout';
      events.push(event);
    }
    if (options.includeRecentRequests) {
      // Automatic naming must see a later substantive request even when tools
      // filled the prefix. Project only complete ordinary user text in SQL;
      // neither tool payloads nor other audiences enter this bounded suffix.
      const recent = this.db!.prepare(
        `SELECT ${HISTORY_COLUMNS()} FROM events
         WHERE session_id=? AND type='user_message' AND qualified=0
           AND json_type(payload,'$.text')='text'
           AND length(CAST(json_extract(payload,'$.text') AS BLOB))<=32768
           AND json_extract(payload,'$.source') IS NOT 'closeout'
           AND NOT (
             COALESCE(json_extract(payload,'$.messageId'),'') GLOB 'closeout-*'
             AND length(COALESCE(json_extract(payload,'$.messageId'),''))=73
             AND substr(COALESCE(json_extract(payload,'$.messageId'),''),10) NOT GLOB '*[^a-f0-9]*'
           )
         ORDER BY seq DESC LIMIT 8`,
      ).iterate({ textStart: 1, textLength: 32769 }, sessionId);
      const seen = new Set(events.map((event) => event.seq));
      let recentBytes = 0;
      for (const row of recent as Iterable<HistoryRow>) {
        if (seen.has(row.seq)) continue;
        const size = row.text?.length ?? 0;
        if (row.text_truncated || recentBytes + size > 32768) continue;
        recentBytes += size;
        events.push(historyEvent(sessionId, row));
      }
      events.sort((a, b) => a.seq - b.seq);
    }
    return events;
  }

  /** Predecessor in this session's durable stream; global IDs need not be contiguous. */
  getSessionPredecessorSeq(sessionId: string, seq: number): number {
    if (!Number.isSafeInteger(seq) || seq < 0)
      throw new Error('Event sequence must be a non-negative safe integer');
    const row = this.db!.prepare(
      'SELECT COALESCE(MAX(seq), 0) AS predecessor FROM events WHERE session_id = ? AND seq < ?',
    ).get(sessionId, seq) as { predecessor: number };
    return row.predecessor;
  }

  getSessionEvents(sessionId: string): StoredEvent[] {
    const rows = this.stmts.sessionEvents.all(sessionId);
    return (rows as Row[]).map((row) => this.owner.eventFromRow(row));
  }

  /** Read the immutable transcript prefix belonging to a reconnect boundary. */
  getSessionEventsThroughCursor(sessionId: string, cursor: number): StoredEvent[] {
    if (!Number.isSafeInteger(cursor) || cursor < 0) {
      throw new Error('Reconnect cursor must be a non-negative safe integer');
    }
    const rows = this.db!.prepare(
      `SELECT seq, session_id, type, payload, created_at, seat_id, symposium_provenance
       FROM events WHERE session_id = ? AND seq <= ? ORDER BY seq`,
    ).all(sessionId, cursor) as Row[];
    return rows.map((row) => this.owner.eventFromRow(row));
  }

  /** One bounded chunk of (afterSeq, throughSeq], so long histories can be read
   * across several event-loop turns and extended without rereading their prefix. */
  getSessionEventsInRange(
    sessionId: string,
    afterSeq: number,
    throughSeq: number,
    limit: number,
  ): StoredEvent[] {
    for (const value of [afterSeq, throughSeq, limit])
      if (!Number.isSafeInteger(value) || value < 0)
        throw new Error('Event range bounds must be non-negative safe integers');
    const rows = this.db!.prepare(
      `SELECT seq, session_id, type, payload, created_at, seat_id, symposium_provenance
       FROM events WHERE session_id = ? AND seq > ? AND seq <= ? ORDER BY seq LIMIT ?`,
    ).all(sessionId, afterSeq, throughSeq, limit) as Row[];
    return rows.map((row) => this.owner.eventFromRow(row));
  }

  /** Return only the bounded text projection needed to rebuild conversation
   * continuity. Images, tool I/O, reasoning and arbitrary event payload fields
   * never leave SQLite. Results are chronological. */
  getRecentConversationText(sessionId: string, limit = 8192): ConversationTextEvent[] {
    const rows = this.stmts.recentConversationText.all(sessionId, limit) as Array<{
      seq: number;
      type: 'user_message' | 'block_delta' | 'message_end';
      message_id: string | null;
      text: string | null;
    }>;
    const events: ConversationTextEvent[] = [];
    for (const row of rows.reverse()) {
      if (!row.message_id) continue;
      if (row.type === 'user_message' && typeof row.text === 'string')
        events.push({ seq: row.seq, kind: 'user', messageId: row.message_id, text: row.text });
      else if (row.type === 'block_delta' && typeof row.text === 'string')
        events.push({
          seq: row.seq,
          kind: 'assistant_delta',
          messageId: row.message_id,
          text: row.text,
        });
      if (row.type === 'message_end')
        events.push({
          seq: row.seq,
          kind: 'assistant_end',
          messageId: row.message_id,
          text: '',
        });
    }
    return events;
  }

  /** Only ordinary user-attached sources, independent of the recent dialogue window.
   * Iterate distinct bounded JSON values rather than hydrating tool/permission payloads. */
  getConversationSourceSnapshots(sessionId: string): unknown[] {
    const metadataBytes = Buffer.byteLength(
      JSON.stringify([
        { kind: 'briefing', date: '0000-00-00', revision: '0'.repeat(64), content: '' },
      ]),
      'utf8',
    );
    const maxRecordBytes = 6 * 2 * 1024 * 1024 + metadataBytes;
    const rows = this.db!.prepare(
      `SELECT CASE WHEN length(CAST(json_extract(payload, '$.sourceSnapshots') AS BLOB)) <= ?
        THEN json_extract(payload, '$.sourceSnapshots') ELSE NULL END AS sources
        FROM events WHERE session_id=? AND type='user_message'
        AND seat_id IS NULL AND symposium_provenance IS NULL
        AND json_type(payload, '$.sourceSnapshots') IS NOT NULL
        GROUP BY sources ORDER BY MIN(seq)`,
    ).iterate(maxRecordBytes, sessionId);
    const snapshots: unknown[] = [];
    let bytes = 0;
    for (const row of rows as Iterable<{ sources: unknown }>) {
      if (typeof row.sources !== 'string') throw new Error('Invalid saved source snapshot');
      bytes += Buffer.byteLength(row.sources, 'utf8');
      // JSON escaping can expand a valid 2 MiB text by at most six times.
      if (bytes > 6 * 2 * 1024 * 1024 + 64 * metadataBytes || snapshots.length >= 64)
        throw new Error('Saved source snapshot projection exceeds bounds');
      snapshots.push(JSON.parse(row.sources));
    }
    return snapshots;
  }

  /** Transport attachment does not start another turn. Recover the last durable turn signal. */
  getSessionClientState(sessionId: string): ClientSessionState | null {
    const session = this.owner.getSession(sessionId);
    if (!session?.state) return null;
    if (!['ACTIVE', 'STARTING', 'DETACHED', 'SUSPENDED'].includes(session.state))
      return this.owner.toClientState(session.state);
    const turn = this.db!.prepare(
      `SELECT type, json_extract(payload, '$.clientState') AS client_state FROM events
       WHERE session_id = ?
         AND type IN ('user_message', 'message_start', 'session_end', 'execution_state_changed')
         AND seat_id IS NULL
         AND json_extract(payload, '$.symposiumProvenance') IS NULL
       ORDER BY seq DESC LIMIT 1`,
    ).get(sessionId) as { type: string; client_state: ClientSessionState | null } | undefined;
    if (turn?.type === 'execution_state_changed' && turn.client_state) return turn.client_state;
    if (turn?.type === 'session_end') return 'idle';
    if (turn) return 'running';
    return this.owner.toClientState(session.state);
  }

  /** Capture aggregate state and its replay suffix in one SQLite read transaction. */
  captureReconnectState(sessionId: string, afterSeq: number, includeEvents = true): ReconnectState {
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
      throw new Error('Reconnect cursor must be a non-negative safe integer');
    }
    return this.db!.transaction((): ReconnectState => {
      const session = this.owner.getSession(sessionId);
      if (!session)
        return {
          session: null,
          clientState: null,
          events: [],
          cursor: 0,
          cursorValid: afterSeq === 0,
          providerAttempts: [],
        };
      const highWater = this.db!.prepare(
        'SELECT COALESCE(MAX(seq), 0) AS cursor FROM events WHERE session_id = ?',
      ).get(sessionId) as { cursor: number };
      const cursor = Number(highWater.cursor);
      const cursorValid = afterSeq <= cursor;
      const events =
        cursorValid && includeEvents
          ? (
              this.db!.prepare(
                `SELECT seq, session_id, type, payload, created_at, seat_id, symposium_provenance
             FROM events WHERE session_id = ? AND seq > ? AND seq <= ? ORDER BY seq`,
              ).all(sessionId, afterSeq, cursor) as Row[]
            ).map((row) => this.owner.eventFromRow(row))
          : [];
      const providerAttempts =
        session?.executionId && session.executionGeneration > 0
          ? this.owner.getProviderAttempts({
              sessionId,
              executionId: session.executionId,
              generation: session.executionGeneration,
            })
          : [];
      return {
        session,
        clientState: this.owner.getSessionClientState(sessionId),
        events,
        cursor,
        cursorValid,
        providerAttempts,
      };
    })();
  }
}
