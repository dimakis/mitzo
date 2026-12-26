import Database from 'better-sqlite3';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { MessageTurnBinding } from './message-turn-binding.js';

/**
 * Operator reactions on agent messages (S1 capture) and first views as their
 * denominator. Host-only evidence: no module on a prompt or context path may
 * read it (see message-reactions-guardrail.test.ts). Reaction events are
 * append-only; the current reaction is the latest event per message/operator.
 */
export const ReactionLevel = z.union([z.literal(2), z.literal(1), z.literal(-1), z.literal(-2)]);
export type ReactionLevel = z.infer<typeof ReactionLevel>;
export const ReactionTag = z.enum([
  'concise',
  'caught_it',
  'decision_ready',
  'insight',
  'wrong',
  'lazy',
  'sycophantic',
]);
export type ReactionTag = z.infer<typeof ReactionTag>;
export const DataLabel = z.enum(['work', 'personal']);
export type DataLabel = z.infer<typeof DataLabel>;
/** One line, optional, only for negative reactions. */
export const ReactionWhy = z
  .string()
  .trim()
  .min(1)
  .max(280)
  .refine((text) => !/[\r\n]/.test(text), 'why must be one line');

/** The chat's label and seat at reaction time; reactions inherit them. */
export interface ReactionContext {
  label: DataLabel;
  seatId: string | null;
}

export interface ReactionEvent {
  requestId: string;
  action: 'set' | 'clear';
  conversationId: string;
  messageId: string;
  operatorId: string;
  level: ReactionLevel | null;
  tags: ReactionTag[];
  why: string | null;
  label: DataLabel;
  seatId: string | null;
  agentProfile: string | null;
  model: string | null;
  accountId: string | null;
  traceId: string | null;
  messageAt: number | null;
  createdAt: number;
}

export interface MessageView {
  conversationId: string;
  messageId: string;
  operatorId: string;
  label: DataLabel;
  seatId: string | null;
  agentProfile: string | null;
  model: string | null;
  accountId: string | null;
  traceId: string | null;
  firstViewedAt: number;
}

export class ReactionError extends Error {
  constructor(
    readonly code: 'invalid_reaction' | 'request_conflict',
    message: string,
  ) {
    super(message);
    this.name = 'ReactionError';
  }
}

const WINDOW_LIMIT = 10_000;
type Row = Record<string, unknown>;
const str = (value: unknown) => (typeof value === 'string' ? value : null);
const num = (value: unknown) => (typeof value === 'number' ? value : null);

export class MessageReactionsStore {
  private db: Database.Database;
  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS message_turns (
        conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, trace_id TEXT, model TEXT,
        account_id TEXT, agent_profile TEXT, recorded_at INTEGER NOT NULL,
        PRIMARY KEY (conversation_id, message_id));
      CREATE TABLE IF NOT EXISTS reaction_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL UNIQUE,
        conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, operator_id TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('set','clear')), level INTEGER, tags TEXT NOT NULL,
        why TEXT, label TEXT NOT NULL CHECK (label IN ('work','personal')), seat_id TEXT,
        agent_profile TEXT, model TEXT, account_id TEXT, trace_id TEXT, message_at INTEGER,
        created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_reaction_events_window ON reaction_events (created_at);
      CREATE INDEX IF NOT EXISTS idx_reaction_events_message
        ON reaction_events (conversation_id, operator_id, message_id, seq);
      CREATE TRIGGER IF NOT EXISTS reaction_events_no_update BEFORE UPDATE ON reaction_events
        BEGIN SELECT RAISE(ABORT, 'reaction_events is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS reaction_events_no_delete BEFORE DELETE ON reaction_events
        BEGIN SELECT RAISE(ABORT, 'reaction_events is append-only'); END;
      CREATE TABLE IF NOT EXISTS message_views (
        conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, operator_id TEXT NOT NULL,
        label TEXT NOT NULL CHECK (label IN ('work','personal')), seat_id TEXT,
        first_viewed_at INTEGER NOT NULL,
        PRIMARY KEY (conversation_id, message_id, operator_id));
      CREATE INDEX IF NOT EXISTS idx_message_views_window ON message_views (first_viewed_at);
    `);
  }

  /** First binding wins: a replayed message_start cannot move a message's trace. */
  recordTurn(binding: MessageTurnBinding & { agentProfile: string | null }): void {
    this.db
      .prepare('INSERT OR IGNORE INTO message_turns VALUES (?,?,?,?,?,?,?)')
      .run(
        binding.conversationId,
        binding.messageId,
        binding.traceId,
        binding.model,
        binding.accountId,
        binding.agentProfile,
        binding.at,
      );
  }

  hasTurn(conversationId: string, messageId: string): boolean {
    return (
      this.db
        .prepare('SELECT 1 FROM message_turns WHERE conversation_id=? AND message_id=?')
        .get(conversationId, messageId) !== undefined
    );
  }

  /** level null clears the operator's reaction. Exact retries replay their event. */
  react(input: {
    requestId: string;
    conversationId: string;
    messageId: string;
    operatorId: string;
    level: ReactionLevel | null;
    tags?: ReactionTag[];
    why?: string;
    context: ReactionContext;
    at?: number;
  }): ReactionEvent {
    const tags = [...new Set(input.tags ?? [])];
    if (input.level !== null && !ReactionLevel.safeParse(input.level).success)
      throw new ReactionError('invalid_reaction', 'Unsupported reaction level');
    if (!tags.every((tag) => ReactionTag.safeParse(tag).success))
      throw new ReactionError('invalid_reaction', 'Unsupported reaction tag');
    if (input.level === null && (tags.length || input.why !== undefined))
      throw new ReactionError('invalid_reaction', 'A clear carries no tags or why');
    let why: string | null = null;
    if (input.why !== undefined) {
      const parsed = ReactionWhy.safeParse(input.why);
      if (!parsed.success || input.level === null || input.level > 0)
        throw new ReactionError('invalid_reaction', 'A why is one line on a negative reaction');
      why = parsed.data;
    }
    DataLabel.parse(input.context.label);
    return this.db.transaction(() => {
      const turn = this.db
        .prepare('SELECT * FROM message_turns WHERE conversation_id=? AND message_id=?')
        .get(input.conversationId, input.messageId) as Row | undefined;
      const event: ReactionEvent = {
        requestId: input.requestId,
        action: input.level === null ? 'clear' : 'set',
        conversationId: input.conversationId,
        messageId: input.messageId,
        operatorId: input.operatorId,
        level: input.level,
        tags,
        why,
        label: input.context.label,
        seatId: input.context.seatId,
        agentProfile: str(turn?.agent_profile),
        model: str(turn?.model),
        accountId: str(turn?.account_id),
        traceId: str(turn?.trace_id),
        messageAt: num(turn?.recorded_at),
        createdAt: input.at ?? Date.now(),
      };
      const previous = this.db
        .prepare('SELECT * FROM reaction_events WHERE request_id=?')
        .get(input.requestId) as Row | undefined;
      if (previous) {
        const replay = toEvent(previous);
        // A retry may arrive later; every other field must match exactly.
        if (!isDeepStrictEqual({ ...replay, createdAt: 0 }, { ...event, createdAt: 0 }))
          throw new ReactionError('request_conflict', 'This request id carried another reaction');
        return replay;
      }
      this.db
        .prepare(
          `INSERT INTO reaction_events (request_id, conversation_id, message_id, operator_id, action,
            level, tags, why, label, seat_id, agent_profile, model, account_id, trace_id, message_at,
            created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          event.requestId,
          event.conversationId,
          event.messageId,
          event.operatorId,
          event.action,
          event.level,
          JSON.stringify(event.tags),
          event.why,
          event.label,
          event.seatId,
          event.agentProfile,
          event.model,
          event.accountId,
          event.traceId,
          event.messageAt,
          event.createdAt,
        );
      return event;
    })();
  }

  /** The operator's active reactions in one conversation, keyed by message id. */
  current(
    conversationId: string,
    operatorId: string,
  ): Record<string, { level: ReactionLevel; tags: ReactionTag[]; why: string | null; at: number }> {
    const rows = this.db
      .prepare(
        `SELECT e.* FROM reaction_events e JOIN (
           SELECT message_id, MAX(seq) AS seq FROM reaction_events
           WHERE conversation_id=? AND operator_id=? GROUP BY message_id) latest
         ON e.seq = latest.seq WHERE e.action='set'`,
      )
      .all(conversationId, operatorId) as Row[];
    return Object.fromEntries(
      rows.map((row) => {
        const event = toEvent(row);
        return [
          event.messageId,
          { level: event.level!, tags: event.tags, why: event.why, at: event.createdAt },
        ];
      }),
    );
  }

  /** Batched first-visibility records; repeats are ignored. Returns new rows. */
  recordViews(input: {
    conversationId: string;
    operatorId: string;
    messageIds: string[];
    context: ReactionContext;
    at?: number;
  }): number {
    DataLabel.parse(input.context.label);
    const insert = this.db.prepare('INSERT OR IGNORE INTO message_views VALUES (?,?,?,?,?,?)');
    const at = input.at ?? Date.now();
    return this.db.transaction(() =>
      [...new Set(input.messageIds)].reduce(
        (count, messageId) =>
          count +
          insert.run(
            input.conversationId,
            messageId,
            input.operatorId,
            input.context.label,
            input.context.seatId,
            at,
          ).changes,
        0,
      ),
    )();
  }

  /**
   * S2 read: one label only, never a mixed read. from inclusive, to exclusive.
   * The label is effective at read time: a row is personal if it was written
   * personal or its chat is personal now (a chat can join a personal seat
   * later). labelOf gives the chat's current label; a chat whose label cannot
   * be resolved is left out of every read and listed in unresolved.
   */
  window(input: {
    label: DataLabel;
    from: number;
    to: number;
    labelOf: (conversationId: string) => DataLabel;
  }): {
    reactions: ReactionEvent[];
    views: MessageView[];
    truncated: boolean;
    unresolved: string[];
  } {
    const label = DataLabel.parse(input.label);
    const current = new Map<string, DataLabel | null>();
    const unresolved = new Set<string>();
    const effective = (row: Row): DataLabel | null => {
      const id = row.conversation_id as string;
      if (!current.has(id)) {
        try {
          current.set(id, DataLabel.parse(input.labelOf(id)));
        } catch {
          current.set(id, null);
          unresolved.add(id);
        }
      }
      const now = current.get(id);
      if (!now) return null;
      return row.label === 'personal' || now === 'personal' ? 'personal' : 'work';
    };
    const reactions = this.db
      .prepare(
        `SELECT * FROM reaction_events WHERE created_at>=? AND created_at<?
         ORDER BY seq LIMIT ?`,
      )
      .all(input.from, input.to, WINDOW_LIMIT + 1) as Row[];
    const views = this.db
      .prepare(
        `SELECT v.*, t.trace_id, t.model, t.account_id, t.agent_profile FROM message_views v
         LEFT JOIN message_turns t
           ON t.conversation_id = v.conversation_id AND t.message_id = v.message_id
         WHERE v.first_viewed_at>=? AND v.first_viewed_at<?
         ORDER BY v.first_viewed_at, v.conversation_id, v.message_id LIMIT ?`,
      )
      .all(input.from, input.to, WINDOW_LIMIT + 1) as Row[];
    const keep = (row: Row) => effective(row) === label;
    // Filter before reading `unresolved`: resolution happens while filtering.
    const keptReactions = reactions.slice(0, WINDOW_LIMIT).filter(keep);
    const keptViews = views.slice(0, WINDOW_LIMIT).filter(keep);
    return {
      unresolved: [...unresolved].sort(),
      reactions: keptReactions.map((row) => ({ ...toEvent(row), label })),
      views: keptViews.map((row) => ({
        conversationId: row.conversation_id as string,
        messageId: row.message_id as string,
        operatorId: row.operator_id as string,
        label,
        seatId: str(row.seat_id),
        agentProfile: str(row.agent_profile),
        model: str(row.model),
        accountId: str(row.account_id),
        traceId: str(row.trace_id),
        firstViewedAt: row.first_viewed_at as number,
      })),
      truncated: reactions.length > WINDOW_LIMIT || views.length > WINDOW_LIMIT,
    };
  }

  unsafeDatabaseForTest(): Database.Database {
    return this.db;
  }

  close(): void {
    this.db.close();
  }
}

function toEvent(row: Row): ReactionEvent {
  return {
    requestId: row.request_id as string,
    action: row.action as 'set' | 'clear',
    conversationId: row.conversation_id as string,
    messageId: row.message_id as string,
    operatorId: row.operator_id as string,
    level: num(row.level) as ReactionLevel | null,
    tags: JSON.parse(row.tags as string) as ReactionTag[],
    why: str(row.why),
    label: row.label as DataLabel,
    seatId: str(row.seat_id),
    agentProfile: str(row.agent_profile),
    model: str(row.model),
    accountId: str(row.account_id),
    traceId: str(row.trace_id),
    messageAt: num(row.message_at),
    createdAt: row.created_at as number,
  };
}
