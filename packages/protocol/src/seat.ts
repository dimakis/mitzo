import { z } from 'zod';

/**
 * Chief of Staff seat contract (slice 1).
 *
 * A seat is a durable Mitzo object that owns five ledgers and a term history.
 * Each term is an ordinary chat bound to the seat. Four ledgers are stored as
 * append-only, revision-checked writes; "Needs you" is derived from the
 * notification Inbox at read time and is never stored.
 *
 * See docs/features/cos-seat.md for the HTTP API, Ledger tool and Needs you
 * aggregation contract consumed by the Today card and seat chat UI.
 */
export const SEAT_LEDGERS = [
  'needs_you',
  'merge_queue',
  'workers',
  'decisions',
  'incidents',
] as const;
export const SeatLedgerName = z.enum(SEAT_LEDGERS);
export type SeatLedgerName = z.infer<typeof SeatLedgerName>;
/** Ledgers with stored entries. Needs you is a derived Inbox view. */
export const STORED_SEAT_LEDGERS = [
  'merge_queue',
  'workers',
  'decisions',
  'incidents',
] as const satisfies readonly SeatLedgerName[];
export const StoredSeatLedgerName = z.enum(STORED_SEAT_LEDGERS);
export type StoredSeatLedgerName = z.infer<typeof StoredSeatLedgerName>;

const text = (max: number) => z.string().trim().min(1).max(max);
const sha = z.string().regex(/^[a-f0-9]{7,64}$/);
const pr = z.strictObject({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  number: z.number().int().positive(),
});

/** Merge queue: one row per PR, keyed by the caller (for example "dimakis/mitzo#1496"). */
export const MergeQueueEntryData = z.strictObject({
  pr,
  title: text(240).optional(),
  deploy: text(80).optional(),
  order: z.number().int().nonnegative().optional(),
  head: sha.optional(),
  ci: z.enum(['unknown', 'pending', 'green', 'red']).default('unknown'),
  centaurOnHead: z.enum(['none', 'pending', 'merge', 'fix', 'human_decision']).default('none'),
  gate: z.enum(['waiting', 'blocked', 'ready', 'merged', 'dropped']).default('waiting'),
  deployReadySha: sha.optional(),
  postDeployChecks: z.array(text(240)).max(20).optional(),
  note: text(1000).optional(),
});
/** Workers roster. A worker's own report must use its own chat id. */
export const WorkerEntryData = z.strictObject({
  chatId: text(200),
  role: text(120),
  owns: z.array(text(200)).max(40).default([]),
  state: z.enum(['live', 'busy', 'idle', 'stuck', 'offline']),
  lastReport: text(2000).optional(),
  reportsTo: text(200).optional(),
});
/** Decisions always link to the user's source message. */
export const DecisionEntryData = z.strictObject({
  decision: text(2000),
  by: text(120),
  at: z.iso.datetime({ offset: true }),
  source: z.strictObject({ chatId: text(200), messageId: text(200).optional() }),
  supersedes: text(120).optional(),
});
export const IncidentEntryData = z.strictObject({
  incident: text(1000),
  cause: text(2000).optional(),
  action: text(2000).optional(),
  status: z.enum(['open', 'mitigated', 'resolved']),
});
export const seatLedgerEntrySchemas = {
  merge_queue: MergeQueueEntryData,
  workers: WorkerEntryData,
  decisions: DecisionEntryData,
  incidents: IncidentEntryData,
} as const satisfies Record<StoredSeatLedgerName, z.ZodType>;
export type SeatLedgerEntryData = {
  merge_queue: z.infer<typeof MergeQueueEntryData>;
  workers: z.infer<typeof WorkerEntryData>;
  decisions: z.infer<typeof DecisionEntryData>;
  incidents: z.infer<typeof IncidentEntryData>;
};

/**
 * One entry in a write. `key` identifies the logical row ("dimakis/mitzo#12",
 * a worker chat id, "incident-disk-full"). `upsert` replaces that row's data in
 * the current view; `close` removes it from the current view. History retains both.
 */
export const SeatLedgerEntryInput = z.strictObject({
  key: z
    .string()
    .regex(/^[\w.:#/@-]{1,160}$/)
    .describe('Stable row identity, for example dimakis/mitzo#1496 or a worker chat id.'),
  op: z.enum(['upsert', 'close']).default('upsert'),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type SeatLedgerEntryInput = z.input<typeof SeatLedgerEntryInput>;

export interface SeatLedgerEntry<L extends StoredSeatLedgerName = StoredSeatLedgerName> {
  key: string;
  /** Ledger revision of the write that last set this row. */
  revision: number;
  updatedBy: string;
  updatedAt: number;
  source: string;
  data: SeatLedgerEntryData[L];
}
/** Spec record: `{ledger, seat, term, revision, updatedBy, updatedAt, entries[], source}`. */
export interface SeatLedgerWrite {
  ledger: StoredSeatLedgerName;
  seat: string;
  term: number;
  revision: number;
  updatedBy: string;
  updatedAt: number;
  source: string;
  entries: Array<{ key: string; op: 'upsert' | 'close'; data?: unknown }>;
}
export interface SeatLedgerView<L extends StoredSeatLedgerName = StoredSeatLedgerName> {
  ledger: L;
  seat: string;
  /** 0 before the first write. */
  revision: number;
  updatedBy: string | null;
  updatedAt: number | null;
  /** Current rows (latest upsert per key, closed rows removed), ordered by key. */
  entries: SeatLedgerEntry<L>[];
}

export interface SeatTerm {
  term: number;
  chatId: string;
  startedAt: number;
  endedAt: number | null;
  reason: string;
  /** Ledger revisions at handover (set when the term ends). */
  ledgerRevisions: Record<StoredSeatLedgerName, number> | null;
  snapshot: SeatSnapshotReceipt | null;
}
export interface SeatSnapshotReceipt {
  artifactId: string;
  revision: number;
  sha256: string;
  itemId: string;
  savedAt: number;
}
export interface SeatRecord {
  id: string;
  title: string;
  /** Telos item that receives handover snapshots. */
  telosItemId: string;
  createdAt: number;
  currentTerm: SeatTerm | null;
}

/** Needs you: a read-time projection of pending Inbox notifications. */
export const NeedsYouScope = z.enum(['all', 'seat']);
export type NeedsYouScope = z.infer<typeof NeedsYouScope>;
export interface NeedsYouItem {
  /** Notification id (the Inbox row this view is derived from). */
  id: string;
  /** resume: timers Mitzo stopped retrying, offered as one operator resume.
   * disk: free space is below the floor, so new chats, workspaces and sub-agents are refused. */
  kind: 'approval' | 'question' | 'inbox' | 'resume' | 'disk';
  /** What is being asked, e.g. "Approve Bash: gh pr merge 1496". */
  title: string;
  detail: string;
  /** seat: a seat term chat; worker: a chat in the Workers ledger; unlinked: anything else. */
  relation: 'seat' | 'worker' | 'unlinked';
  chat: { id: string; title: string | null; href: string } | null;
  createdAt: number;
  ageMs: number;
  expiresAt: number | null;
  /** Milliseconds left before the card expires; null when it does not expire. */
  expiresInMs: number | null;
  /**
   * Present only when the existing authority model permits answering outside
   * the chat: POST `path` with `{sessionId, decision: 'once' | 'deny', requestId}`.
   * Conversation-scoped approvals and questions must be answered in the chat.
   */
  respond: {
    method: 'POST';
    path: string;
    sessionId: string;
    decisions: Array<'once' | 'deny'>;
  } | null;
  /** Deep link for Inbox-file items without a chat. */
  inboxHref: string | null;
  /**
   * kind `resume` only: POST `path` with `{requestId, timers}` to resume exactly
   * these blocked timers (each an ordinary timer resume at its revision).
   */
  resume?: {
    method: 'POST';
    path: string;
    timers: Array<{ id: string; expectedRevision: number; sessionId: string }>;
  };
  /** kind `disk` only: the live reading and the page showing what can be reclaimed. */
  disk?: { freeBytes: number; floorBytes: number; href: string };
}
export interface NeedsYouView {
  ledger: 'needs_you';
  seat: string;
  scope: NeedsYouScope;
  generatedAt: number;
  count: number;
  /** Soonest-expiring first, then oldest first. */
  items: NeedsYouItem[];
}
export interface SeatSummary {
  seat: SeatRecord;
  ledgerRevisions: Record<StoredSeatLedgerName, number>;
  counts: { needsYou: number; mergeQueue: number; openIncidents: number; workers: number };
}

/**
 * Ledger tool input (agent-facing). A flat object so every runtime can register
 * it; `parseLedgerToolInput` enforces the per-action requirements.
 */
export const LedgerToolInput = z.strictObject({
  action: z.enum(['read', 'append']),
  seatId: text(80).optional().describe('Omit when this chat belongs to exactly one seat.'),
  ledger: z
    .union([SeatLedgerName, z.literal('all')])
    .optional()
    .describe('read: a ledger or all (default). append: a stored ledger (not needs_you).'),
  scope: NeedsYouScope.optional().describe(
    'Needs you (current term only): seat (default, seat-linked chats) or all chats.',
  ),
  historyAfterRevision: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('read a stored ledger: also return writes after this revision (max 50).'),
  expectedRevision: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(
      'append: revision from your latest read. A mismatch is rejected; reread and reapply.',
    ),
  requestId: z
    .uuid()
    .optional()
    .describe('append: new UUID per write; reuse unchanged only to retry this exact write.'),
  source: text(500)
    .optional()
    .describe('append: where this came from (PR Watch event, message link, check-in).'),
  entries: z.array(SeatLedgerEntryInput).min(1).max(50).optional(),
});
export type LedgerToolInput = z.infer<typeof LedgerToolInput>;
export type LedgerReadRequest = {
  action: 'read';
  seatId?: string;
  ledger: SeatLedgerName | 'all';
  /** Omitted means the tool's default (seat-linked chats for agents). */
  scope?: NeedsYouScope;
  historyAfterRevision?: number;
};
export type LedgerAppendRequest = {
  action: 'append';
  seatId?: string;
  ledger: StoredSeatLedgerName;
  expectedRevision: number;
  requestId: string;
  source: string;
  entries: Array<z.infer<typeof SeatLedgerEntryInput>>;
};
export function parseLedgerToolInput(
  input: unknown,
): { ok: true; request: LedgerReadRequest | LedgerAppendRequest } | { ok: false; issue: string } {
  const parsed = LedgerToolInput.safeParse(input);
  if (!parsed.success)
    return { ok: false, issue: parsed.error.issues[0]?.message ?? 'Invalid input' };
  const value = parsed.data;
  if (value.action === 'read') {
    if (value.expectedRevision !== undefined || value.entries || value.requestId)
      return { ok: false, issue: 'read takes no expectedRevision, requestId or entries' };
    return {
      ok: true,
      request: {
        action: 'read',
        seatId: value.seatId,
        ledger: value.ledger ?? 'all',
        scope: value.scope,
        historyAfterRevision: value.historyAfterRevision,
      },
    };
  }
  const ledger = StoredSeatLedgerName.safeParse(value.ledger);
  if (!ledger.success) return { ok: false, issue: 'append needs a stored ledger (not needs_you)' };
  if (value.expectedRevision === undefined || !value.requestId || !value.source || !value.entries)
    return { ok: false, issue: 'append needs expectedRevision, requestId, source and entries' };
  return {
    ok: true,
    request: {
      action: 'append',
      seatId: value.seatId,
      ledger: ledger.data,
      expectedRevision: value.expectedRevision,
      requestId: value.requestId,
      source: value.source,
      entries: value.entries,
    },
  };
}
