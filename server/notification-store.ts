import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { NotificationResponseReceipts } from './notification-response-receipts.js';
import { NotificationPreferences } from '@mitzo/protocol';
import type {
  MitzoNotification,
  NotificationFilter,
  NotificationResolution,
  InboxQuery,
} from '@mitzo/protocol';
// Feed predicates read columns derived from `data` by SQLite triggers, so list,
// count and source queries never parse every record's JSON (inbox Markdown
// included). The triggers own consistency: every write of `data` re-derives them.
/** Live requests: pending decisions and Inbox records that still need attention. */
const live = "resolved_at IS NULL AND (kind IN ('approval','question') OR needs_attention=1)";
/** Needs you: live requests plus questions whose card expired unanswered. Those
 * grant nothing; they stay until the operator dismisses (archives) them. */
const needs = `((${live}) OR unanswered=1)`;
/** Leaves out rows the operator dismissed, while the row still says what was
 * dismissed: the digest is compared here, so whatever rewrites a row shows it
 * again. The digest runs only for a dismissed row (primary-key match first).
 * Kept out of `needs`, which also defines a partial index and so cannot hold
 * a subquery. For queries whose outer table is `notifications`, unaliased. */
const notDismissed = `NOT EXISTS (SELECT 1 FROM needs_you_dismissals d
  WHERE d.item_id=notifications.id AND d.fingerprint=row_fingerprint(notifications.data))`;
/** Inbox Markdown without its frontmatter `timestamp` line. */
const undated = (content = '') =>
  content.replace(/^---\n[\s\S]*?\n---\n/, (head) => head.replace(/^timestamp:.*\n/m, ''));
/** Marks the fingerprint of an item backed by a notification row. */
export const ROW_FINGERPRINT_PREFIX = 'row:';
/**
 * The dismiss identity of a notification row: a digest of what it asks. A
 * reworded, re-scoped or re-graded request is a new one and shows again.
 * Timestamps (an Inbox file's frontmatter date included), expiry, read state
 * and a failed answer's message are left out, so an agent that rewrites the
 * same file under a new date does not bring its row back.
 */
export function rowFingerprint(
  row: Pick<MitzoNotification, 'kind' | 'title' | 'body' | 'request' | 'inbox'>,
): string {
  const request = row.request && { ...row.request };
  delete request?.expiresAt;
  delete request?.responseError;
  const inbox = row.inbox;
  const said = [
    row.kind,
    row.title,
    row.body,
    request ?? null,
    inbox ? [inbox.category, inbox.severity, inbox.status, undated(inbox.content)] : null,
  ];
  const digest = createHash('sha256').update(JSON.stringify(said)).digest('hex').slice(0, 16);
  return `${ROW_FINGERPRINT_PREFIX}${digest}`;
}
/** A derived item (orphaned or merge-ready PRs, held worker, timers) still
 * present this long after its dismissal shows again. */
export const DERIVED_DISMISSAL_MS = 14 * 24 * 60 * 60_000;
/** One dismissed Needs-you item, as the reversible Dismissed view lists it. */
export interface NeedsYouDismissal {
  itemId: string;
  fingerprint: string;
  title: string;
  actor: string;
  dismissedAt: number;
}

/** inbox_ref: 0 = no inbox source (visible), 1 = named source (current policy
 * decides), anything else (malformed record or filename, NULL) = never visible.
 * Keep this last in WHERE clauses so the policy runs only on candidate rows. */
const visible =
  '(inbox_ref=0 OR (inbox_ref=1 AND inbox_source_visible(inbox_filename, inbox_source_path)=1))';

const derivedColumns = `inbox_ref=CASE WHEN NOT json_valid(data) THEN 2
    WHEN json_type(data,'$.inboxFilename') IS NULL THEN 0
    WHEN json_type(data,'$.inboxFilename')='text' THEN 1 ELSE 2 END,
  inbox_filename=CASE WHEN json_valid(data) AND json_type(data,'$.inboxFilename')='text'
    THEN json_extract(data,'$.inboxFilename') END,
  inbox_agent=CASE WHEN json_valid(data) THEN json_extract(data,'$.inbox.agent') END,
  inbox_category=CASE WHEN json_valid(data) THEN json_extract(data,'$.inbox.category') END,
  needs_attention=CASE WHEN json_valid(data)
    THEN COALESCE(json_extract(data,'$.inbox.needsAttention'),0)=1 ELSE 0 END`;
type InboxReadPolicy = (filename: string, sourcePath?: string) => boolean;

/** How long a question that expired unanswered stays in Needs you when its
 * chat neither moves on nor goes away (#1619 keeps it so the operator sees it;
 * three days so one expiring on a Friday night survives the weekend). */
export const UNANSWERED_TTL_MS = 72 * 60 * 60_000;
/** Rows retireStale changed, by reason. */
export interface StaleRetirement {
  chatGone: number;
  superseded: number;
  ttl: number;
  /** Chats whose state could not be read this pass; their rows were kept. */
  unavailable: string[];
}
/** A chat's state for Needs-you hygiene: gone (deleted, archived or retired),
 * or when its latest prompt arrived (operator, peer agent or automated; null
 * when none). A later prompt started a later turn: the chat moved on. */
export type ChatProgress = (
  sessionId: string,
) => { gone: true } | { gone: false; lastMessageAt: number | null };

/** A chat stopped mid-turn (Needs you): one row per stopped command. */
export function stoppedChatNotificationId(sessionId: string, commandId: string): string {
  return `stopped:${sessionId}:${commandId}`;
}
export function isStoppedChatNotificationId(id: string): boolean {
  return id.startsWith('stopped:');
}

type Input = Omit<
  MitzoNotification,
  'createdAt' | 'readAt' | 'resolvedAt' | 'resolution' | 'archivedAt'
>;
interface Row {
  data: string;
  read_at: number | null;
  resolved_at: number | null;
  resolution: NotificationResolution | null;
  archived_at: number | null;
  unanswered: number;
}
function item(row: Row): MitzoNotification {
  return {
    ...JSON.parse(row.data),
    readAt: row.read_at,
    resolvedAt: row.resolved_at,
    resolution: row.resolution,
    archivedAt: row.archived_at,
    ...(row.unanswered === 1 ? { unanswered: true } : {}),
  };
}
function withFingerprint(row: Row): MitzoNotification {
  const record = item(row);
  return { ...record, fingerprint: rowFingerprint(record) };
}
/** Local-authoritative shared state; read receipts never grant or resolve permissions. */
export class NotificationStore {
  private db: Database.Database;
  readonly responses: NotificationResponseReceipts;
  private inboxPolicyFactory?: () => InboxReadPolicy;
  private inboxPolicy?: InboxReadPolicy;
  setInboxReadPolicy(factory: () => InboxReadPolicy) {
    this.inboxPolicyFactory = factory;
  }
  /** Capture current authority. One snapshot serves a single read: the page,
   * total and attention count reuse each source's decision, while the next
   * read captures policy and filesystem state afresh. */
  private refreshInboxPolicy() {
    let policy: InboxReadPolicy | undefined;
    try {
      policy = this.inboxPolicyFactory?.();
    } catch {
      this.inboxPolicy = () => false;
      return;
    }
    if (!policy) {
      this.inboxPolicy = undefined;
      return;
    }
    const decisions = new Map<string, boolean>();
    this.inboxPolicy = (filename, sourcePath) => {
      const key = `${filename}\0${sourcePath ?? ''}`;
      let allowed = decisions.get(key);
      if (allowed === undefined) {
        allowed = policy(filename, sourcePath) !== false;
        decisions.set(key, allowed);
      }
      return allowed;
    };
  }
  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.responses = new NotificationResponseReceipts(this.db);
    this.db.exec(`CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, perm_id TEXT, created_at INTEGER NOT NULL,
      expires_at INTEGER, data TEXT NOT NULL, read_at INTEGER, resolved_at INTEGER, resolution TEXT,
      delivery_at INTEGER, delivery_status TEXT, delivery_attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS notifications_created ON notifications(created_at DESC, id);
    CREATE TABLE IF NOT EXISTS notification_preferences (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS needs_you_dismissals (
      item_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, title TEXT NOT NULL,
      actor TEXT NOT NULL, dismissed_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS needs_you_dismissal_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, item_id TEXT NOT NULL, action TEXT NOT NULL,
      fingerprint TEXT, actor TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notification_delivered_devices (
      notification_id TEXT NOT NULL, device TEXT NOT NULL, PRIMARY KEY(notification_id, device)
    );`);
    const columns = this.db.pragma('table_info(notifications)') as { name: string }[];
    if (!columns.some((column) => column.name === 'archived_at'))
      this.db.exec('ALTER TABLE notifications ADD COLUMN archived_at INTEGER');
    if (!columns.some((column) => column.name === 'inbox_source_path'))
      this.db.exec('ALTER TABLE notifications ADD COLUMN inbox_source_path TEXT');
    if (!columns.some((column) => column.name === 'alerted_at'))
      this.db.exec('ALTER TABLE notifications ADD COLUMN alerted_at INTEGER');
    // Existing rows start answered (0): questions that expired before this
    // column existed are history, not new Needs you items.
    if (!columns.some((column) => column.name === 'unanswered'))
      this.db.exec('ALTER TABLE notifications ADD COLUMN unanswered INTEGER NOT NULL DEFAULT 0');
    this.db.transaction(() => {
      const missing = (
        [
          ['inbox_ref', 'INTEGER'],
          ['inbox_filename', 'TEXT'],
          ['inbox_agent', 'TEXT'],
          ['inbox_category', 'TEXT'],
          ['needs_attention', 'INTEGER'],
        ] as const
      ).filter(([name]) => !columns.some((column) => column.name === name));
      for (const [name, type] of missing)
        this.db.exec(`ALTER TABLE notifications ADD COLUMN ${name} ${type}`);
      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS notifications_derive_insert AFTER INSERT ON notifications
        BEGIN UPDATE notifications SET ${derivedColumns} WHERE rowid=NEW.rowid; END;
        CREATE TRIGGER IF NOT EXISTS notifications_derive_update AFTER UPDATE OF data ON notifications
        BEGIN UPDATE notifications SET ${derivedColumns} WHERE rowid=NEW.rowid; END;
        DROP INDEX IF EXISTS notifications_needs_attention;
      `);
      // Backfill existing records once; triggers maintain every later write.
      if (missing.length) this.db.exec(`UPDATE notifications SET ${derivedColumns}`);
    })();
    // The one-second delivery sweep should visit only live candidates. Keep the
    // privacy callback out of indexes: every candidate must use current policy.
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS notifications_delivery_due ON notifications(delivery_at)
        WHERE delivery_status='queued' AND archived_at IS NULL AND resolved_at IS NULL;
      CREATE INDEX IF NOT EXISTS notifications_expiring ON notifications(expires_at)
        WHERE resolved_at IS NULL AND expires_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS notifications_live_permissions ON notifications(perm_id)
        WHERE perm_id IS NOT NULL AND resolved_at IS NULL;
      DROP INDEX IF EXISTS notifications_needs_attention_v2;
      CREATE INDEX IF NOT EXISTS notifications_needs_attention_v3 ON notifications(created_at DESC, id)
        WHERE archived_at IS NULL AND ${needs};
      CREATE INDEX IF NOT EXISTS notifications_inbox_agent ON notifications(inbox_agent)
        WHERE inbox_agent IS NOT NULL;
    `);
    // Only the derived filename and provenance cross into JavaScript: record
    // bodies (inbox Markdown) are never parsed merely to decide visibility.
    this.db.function('row_fingerprint', { deterministic: true }, (data: unknown) => {
      try {
        return rowFingerprint(JSON.parse(String(data)) as MitzoNotification);
      } catch {
        return null; // A malformed record matches no dismissal.
      }
    });
    this.db.function('inbox_source_visible', (filename: unknown, source: string | null) => {
      if (typeof filename !== 'string') return 0;
      try {
        return this.inboxPolicy?.(filename, source ?? undefined) === false ? 0 : 1;
      } catch {
        return 0;
      }
    });
  }
  record(input: Input, now = Date.now()): boolean {
    const data = { ...input, createdAt: now };
    return (
      this.db
        .prepare(
          'INSERT OR IGNORE INTO notifications (id, kind, perm_id, created_at, expires_at, data) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(
          input.id,
          input.kind,
          input.permId ?? null,
          now,
          input.expiresAt ?? null,
          JSON.stringify(data),
        ).changes > 0
    );
  }
  get(id: string): MitzoNotification | undefined {
    // Archive reconciliation probes an alternate ID for every retained file.
    // Missing rows cannot disclose content and need no filesystem policy scan.
    // Positive lookups still refresh authority before the original filtered
    // read, so policy changes (including during refresh) cannot reuse old data.
    if (!this.db.prepare('SELECT 1 FROM notifications WHERE id=?').get(id)) return undefined;
    this.refreshInboxPolicy();
    const row = this.db.prepare(`SELECT * FROM notifications WHERE id=? AND ${visible}`).get(id) as
      Row | undefined;
    return row ? item(row) : undefined;
  }
  syncInbox(input: Input, at: number, archived = false, sourcePath?: string): boolean {
    return this.db.transaction(() => this.syncInboxSource(input, at, archived, sourcePath))();
  }
  private syncInboxSource(
    input: Input,
    at: number,
    archived: boolean,
    sourcePath?: string,
  ): boolean {
    if (input.inbox)
      input = {
        ...input,
        inbox: { ...input.inbox, sourceArchived: archived, sourceUpdatedAt: at },
      };
    // Internal reconciliation can replace stale content with a newly verified public source.
    const oldRow = this.db.prepare('SELECT * FROM notifications WHERE id=?').get(input.id) as
      Row | undefined;
    const old = oldRow ? item(oldRow) : undefined;
    const provenanceChanged =
      sourcePath !== undefined &&
      this.db
        .prepare(
          'UPDATE notifications SET inbox_source_path=? WHERE id=? AND inbox_source_path IS NOT ?',
        )
        .run(sourcePath, input.id, sourcePath).changes > 0;
    if (!old) {
      this.record(input, at);
      if (sourcePath)
        this.db
          .prepare('UPDATE notifications SET inbox_source_path=? WHERE id=?')
          .run(sourcePath, input.id);
      if (archived)
        this.db
          .prepare("UPDATE notifications SET archived_at=?, delivery_status='cancelled' WHERE id=?")
          .run(at, input.id);
    } else {
      const data = JSON.stringify({ ...input, createdAt: old.createdAt });
      const previous = this.db
        .prepare('SELECT data FROM notifications WHERE id=?')
        .get(input.id) as { data: string };
      if (previous.data === data) return provenanceChanged;
      // Update provenance/content while preserving human read/archive state.
      const worse = old.inbox?.severity !== 'critical' && input.inbox?.severity === 'critical';
      const reopened = old.inbox?.status === 'resolved' && input.inbox?.status === 'pending';
      const freshCritical =
        input.inbox?.severity === 'critical' &&
        (old.inbox?.content !== input.inbox.content ||
          (old.inbox?.sourceUpdatedAt !== undefined && old.inbox.sourceUpdatedAt !== at));
      const renewed =
        !archived && !!input.inbox?.needsAttention && (worse || reopened || freshCritical);
      const archiveTransition = archived && old.inbox?.sourceArchived !== true;
      this.db
        .prepare(
          `UPDATE notifications SET data=?, read_at=CASE WHEN ? THEN NULL ELSE read_at END,
        resolved_at=CASE WHEN ? THEN NULL ELSE resolved_at END,
        archived_at=CASE WHEN ? THEN ? WHEN ? THEN NULL ELSE archived_at END,
        delivery_status=CASE WHEN ? THEN 'cancelled' ELSE delivery_status END WHERE id=?`,
        )
        .run(
          data,
          renewed ? 1 : 0,
          renewed ? 1 : 0,
          archiveTransition ? 1 : 0,
          at,
          renewed ? 1 : 0,
          archiveTransition ? 1 : 0,
          input.id,
        );
      // Renewed (reopened, escalated to critical, fresh critical content):
      // a dismissal of the earlier state must not hide the new one.
      if (renewed) this.dropDismissal(input.id, 'renew', 'system', at);
    }
    if (input.inbox?.status === 'resolved') this.resolveInbox(input.id);
    return true;
  }
  archiveMissingSource(id: string): boolean {
    const record = this.get(id);
    if (!record?.inbox || record.inbox.sourceArchived !== false) return false;
    const row = this.db.prepare('SELECT data FROM notifications WHERE id=?').get(id) as {
      data: string;
    };
    const data = JSON.parse(row.data) as Input & { createdAt: number };
    data.inbox = { ...data.inbox!, sourceArchived: true };
    this.db
      .prepare(
        "UPDATE notifications SET data=?, archived_at=COALESCE(archived_at, ?), delivery_status='cancelled' WHERE id=?",
      )
      .run(JSON.stringify(data), Date.now(), id);
    return true;
  }
  resolveInbox(id: string, now = Date.now()): boolean {
    return (
      this.db
        .prepare(
          `UPDATE notifications SET resolved_at=COALESCE(resolved_at, ?), delivery_status='cancelled'
      WHERE id=? AND json_extract(data, '$.inbox') IS NOT NULL`,
        )
        .run(now, id).changes > 0
    );
  }
  inboxFeed(query: InboxQuery, now = Date.now()) {
    this.refreshInboxPolicy();
    this.expire(now);
    const clauses: string[] = [
      query.view === 'archive' ? 'archived_at IS NOT NULL' : 'archived_at IS NULL',
    ];
    const values: (string | number)[] = [];
    // Search intentionally crosses the named views while respecting refinements.
    if (!query.query.trim()) {
      if (query.view === 'needs') clauses.push(needs, notDismissed);
      if (query.view === 'briefings') clauses.push("inbox_category='briefing'");
      if (query.view === 'proposals') clauses.push("inbox_category='proposal'");
    } else {
      clauses.push('instr(lower(data), lower(?)) > 0');
      values.push(query.query.trim());
      // Search covers archived records too; the Archive view remains archive-only.
      if (query.view !== 'archive') clauses[0] = '1=1';
    }
    if (query.source) {
      clauses.push('inbox_agent=?');
      values.push(query.source);
    }
    if (query.type === 'sessions') clauses.push("kind IN ('session','approval','question')");
    else if (query.type === 'updates') clauses.push("kind IN ('update','test')");
    else if (query.type === 'approval' || query.type === 'question') {
      clauses.push('kind=?');
      values.push(query.type);
    } else if (query.type) {
      clauses.push('inbox_category=?');
      values.push(query.type);
    }
    if (query.status === 'unread') clauses.push('read_at IS NULL');
    if (query.status === 'resolved') clauses.push('resolved_at IS NOT NULL');
    if (query.age !== 'any') {
      const today = new Date(now);
      today.setHours(0, 0, 0, 0);
      const since =
        query.age === 'today' ? today.getTime() : now - (query.age === 'week' ? 7 : 30) * 86400000;
      clauses.push('created_at>=?');
      values.push(since);
    }
    // Visibility last: current policy runs only for rows the cheap filters keep.
    const where = [...clauses, visible].join(' AND ');
    const rows = this.db
      .prepare(
        `SELECT * FROM notifications WHERE ${where} ORDER BY created_at DESC, id LIMIT ? OFFSET ?`,
      )
      .all(...values, query.limit, query.offset) as Row[];
    const items = rows.map((row) => {
      const record = item(row);
      // Before the content is left out: the digest covers it.
      if (query.view === 'needs') record.fingerprint = rowFingerprint(record);
      if (record.inbox) {
        record.inbox = { ...record.inbox };
        delete record.inbox.content;
      }
      return record;
    });
    const total = (
      this.db.prepare(`SELECT COUNT(*) AS n FROM notifications WHERE ${where}`).get(...values) as {
        n: number;
      }
    ).n;
    const needsYou = this.countNeedsAttention();
    const sources = (
      this.db
        .prepare(
          // A source is listed when one of its records is visible. The policy
          // stops at the first visible record per source instead of every row.
          `SELECT agent FROM (SELECT DISTINCT inbox_agent AS agent FROM notifications
            WHERE inbox_agent IS NOT NULL) WHERE EXISTS (SELECT 1 FROM notifications
            WHERE inbox_agent=agent AND ${visible}) ORDER BY agent`,
        )
        .all() as { agent: string }[]
    ).map((r) => r.agent);
    return { items, needsYou, total, sources };
  }
  expire(now = Date.now()): number {
    return this.db
      .prepare(
        "UPDATE notifications SET resolved_at=?, resolution='expired', delivery_status='cancelled', unanswered=CASE WHEN kind='question' THEN 1 ELSE unanswered END WHERE (perm_id IS NOT NULL OR id LIKE 'seat-access:%') AND resolved_at IS NULL AND expires_at <= ?",
      )
      .run(now, now).changes;
  }
  reconcilePermissions(isLive: (id: string) => boolean, now = Date.now()): number {
    let count = this.expire(now);
    const rows = this.db
      .prepare(
        'SELECT perm_id FROM notifications WHERE perm_id IS NOT NULL AND resolved_at IS NULL',
      )
      .all() as { perm_id: string }[];
    for (const row of rows)
      if (!isLive(row.perm_id)) count += this.resolvePermission(row.perm_id, 'expired', now);
    return count;
  }
  resolvePermission(
    permId: string,
    resolution: NotificationResolution,
    now = Date.now(),
    options: { cancelled?: boolean } = {},
  ): number {
    // Expiry (including a card lost at restart) leaves a question unanswered.
    // Cancellation is recorded as expired but, like an answer, leaves nothing.
    const unanswered = resolution === 'expired' && !options.cancelled ? 1 : 0;
    return this.db
      .prepare(
        "UPDATE notifications SET resolved_at=?, resolution=?, delivery_status='cancelled', unanswered=CASE WHEN kind='question' AND ?=1 THEN 1 ELSE unanswered END WHERE perm_id=? AND resolved_at IS NULL",
      )
      .run(now, resolution, unanswered, permId).changes;
  }
  /** A chat that is archived or deleted no longer waits on the operator: its
   * unanswered questions leave Needs you (all chats when no ID is given). The
   * records stay in history as expired requests. */
  clearUnanswered(sessionId?: string): number {
    return sessionId === undefined
      ? this.db.prepare('UPDATE notifications SET unanswered=0 WHERE unanswered=1').run().changes
      : this.db
          .prepare(
            "UPDATE notifications SET unanswered=0 WHERE unanswered=1 AND json_extract(data, '$.sessionId')=?",
          )
          .run(sessionId).changes;
  }
  /**
   * Needs-you hygiene, run at reconcile and from the delivery sweep, so rows
   * left by events that already passed clear too. A question that expired
   * unanswered leaves Needs you once its chat is gone, a later prompt
   * superseded it, or UNANSWERED_TTL_MS after its card ended. A stopped-chat
   * notice resolves (expired) once its chat is gone or a later prompt resumed
   * it, whoever sent that prompt: nobody may have checked the uncertain tool
   * calls, which the chat and its requester were told about. Rows stay in
   * history; nothing is answered, and pending approvals or questions are
   * never touched.
   */
  retireStale(chat: ChatProgress, now = Date.now()): StaleRetirement {
    const rows = this.db
      .prepare(
        `SELECT id, unanswered, resolved_at, created_at, json_extract(data, '$.sessionId') AS session_id
         FROM notifications WHERE archived_at IS NULL AND ${needs}
         AND (unanswered=1 OR (id>='stopped:' AND id<'stopped;'))`,
      )
      .all() as {
      id: string;
      unanswered: number;
      resolved_at: number | null;
      created_at: number;
      session_id: unknown;
    }[];
    // Read each chat once, before writing. A chat whose state cannot be read
    // is skipped (only the time limit applies to it); the rest still retire.
    const states = new Map<string, ReturnType<ChatProgress> | undefined>();
    const unavailable: string[] = [];
    for (const row of rows) {
      if (typeof row.session_id !== 'string' || states.has(row.session_id)) continue;
      try {
        states.set(row.session_id, chat(row.session_id));
      } catch {
        states.set(row.session_id, undefined);
        unavailable.push(row.session_id);
      }
    }
    const clear = this.db.prepare(
      'UPDATE notifications SET unanswered=0 WHERE id=? AND unanswered=1',
    );
    const resolve = this.db.prepare(
      "UPDATE notifications SET resolved_at=?, resolution=?, delivery_status='cancelled' WHERE id=? AND resolved_at IS NULL",
    );
    const tally: StaleRetirement = { chatGone: 0, superseded: 0, ttl: 0, unavailable };
    this.db.transaction(() => {
      for (const row of rows) {
        const state = typeof row.session_id === 'string' ? states.get(row.session_id) : undefined;
        const question = row.unanswered === 1;
        // A question waits from when its card ended; a stop from when it was raised.
        const since = question ? (row.resolved_at ?? row.created_at) : row.created_at;
        const reason: 'chatGone' | 'superseded' | 'ttl' | null = state?.gone
          ? 'chatGone'
          : state && (state.lastMessageAt ?? 0) > since
            ? 'superseded'
            : question && now - since >= UNANSWERED_TTL_MS
              ? 'ttl'
              : null;
        if (!reason) continue;
        // Superseded, not handled: a stop resolves as expired, like a gone chat's.
        const changed = question ? clear.run(row.id) : resolve.run(now, 'expired', row.id);
        tally[reason] += changed.changes;
      }
    })();
    return tally;
  }
  resolveSessionNotice(
    id: string,
    sessionId: string,
    resolution: NotificationResolution,
    now = Date.now(),
  ): number {
    return this.db
      .prepare(
        "UPDATE notifications SET resolved_at=?, resolution=?, delivery_status='cancelled' WHERE id=? AND json_extract(data, '$.sessionId')=? AND perm_id IS NULL AND resolved_at IS NULL",
      )
      .run(now, resolution, id, sessionId).changes;
  }
  /** Resolve every open stopped-chat row for this chat (the operator continued
   * it). A primary-key range (';' sorts right after ':') keeps this indexed. */
  resolveStoppedChat(sessionId: string, now = Date.now()): number {
    const prefix = stoppedChatNotificationId(sessionId, '');
    return this.db
      .prepare(
        "UPDATE notifications SET resolved_at=?, resolution='allowed', delivery_status='cancelled' WHERE id>=? AND id<? AND json_extract(data, '$.sessionId')=? AND resolved_at IS NULL",
      )
      .run(now, prefix, `${prefix.slice(0, -1)};`, sessionId).changes;
  }
  markRead(id: string, now = Date.now()): boolean {
    this.refreshInboxPolicy();
    return (
      this.db
        .prepare(`UPDATE notifications SET read_at=COALESCE(read_at, ?) WHERE id=? AND ${visible}`)
        .run(now, id).changes > 0
    );
  }
  markUpdatesRead(now = Date.now()): void {
    this.db
      .prepare(
        "UPDATE notifications SET read_at=COALESCE(read_at, ?) WHERE kind NOT IN ('approval','question')",
      )
      .run(now);
  }
  archive(id: string, now = Date.now()): boolean {
    this.expire(now);
    return (
      this.db
        .prepare(
          `UPDATE notifications SET archived_at=COALESCE(archived_at, ?),
      delivery_status='cancelled' WHERE id=? AND
      NOT (${live})`,
        )
        .run(now, id).changes > 0
    );
  }
  archiveResolved(now = Date.now()): number {
    this.expire(now);
    return this.db
      .prepare(
        `UPDATE notifications SET archived_at=?, delivery_status='cancelled'
      WHERE archived_at IS NULL AND NOT (${needs}) AND (resolved_at IS NOT NULL OR read_at IS NOT NULL)`,
      )
      .run(now).changes;
  }
  restore(id: string): boolean {
    this.refreshInboxPolicy();
    return (
      this.db.prepare(`UPDATE notifications SET archived_at=NULL WHERE id=? AND ${visible}`).run(id)
        .changes > 0
    );
  }
  /**
   * Hide one Needs-you item from Needs you, the Inbox Needs view and the badge.
   * It answers, approves, resolves and archives nothing: a pending request
   * stays answerable in its chat. A derived item (no row) hides only while its
   * fingerprint is unchanged, so new state shows again. Every dismissal and
   * restore is appended to needs_you_dismissal_log.
   */
  dismissNeedsYou(
    input: { itemId: string; fingerprint: string; title: string; actor: string },
    now = Date.now(),
  ): void {
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO needs_you_dismissals (item_id, fingerprint, title, actor, dismissed_at)
           VALUES (?, ?, ?, ?, ?) ON CONFLICT(item_id) DO UPDATE SET fingerprint=excluded.fingerprint,
           title=excluded.title, actor=excluded.actor, dismissed_at=excluded.dismissed_at`,
        )
        .run(input.itemId, input.fingerprint, input.title.slice(0, 240), input.actor, now);
      this.logDismissal(input.itemId, 'dismiss', input.fingerprint, input.actor, now);
    })();
  }
  /** Show a dismissed item again; false when it was not dismissed. */
  restoreNeedsYou(itemId: string, actor: string, now = Date.now()): boolean {
    return this.dropDismissal(itemId, 'restore', actor, now);
  }
  /** Forget a dismissal that can no longer hide anything (its item changed,
   * recurred or went away), so the stored set never outgrows what it hides. */
  forgetNeedsYouDismissal(itemId: string, now = Date.now()): boolean {
    return this.dropDismissal(itemId, 'expire', 'system', now);
  }
  /**
   * Drop dismissals that no longer hide anything: a row that left Needs you
   * (resolved, archived or deleted) or now says something else, so changing it
   * back never hides it again; and a derived item dismissed more than
   * DERIVED_DISMISSAL_MS ago (it shows again). Each is logged as expired.
   */
  pruneNeedsYouDismissals(now = Date.now()): number {
    const stale = this.db
      .prepare(
        `SELECT item_id FROM needs_you_dismissals d WHERE
         (d.fingerprint LIKE '${ROW_FINGERPRINT_PREFIX}%' AND NOT EXISTS (SELECT 1 FROM notifications n
           WHERE n.id=d.item_id AND n.archived_at IS NULL AND ${needs}
           AND d.fingerprint=row_fingerprint(n.data)))
         OR (d.fingerprint NOT LIKE '${ROW_FINGERPRINT_PREFIX}%' AND d.dismissed_at <= ?)`,
      )
      .all(now - DERIVED_DISMISSAL_MS) as { item_id: string }[];
    return stale.filter((row) => this.forgetNeedsYouDismissal(row.item_id, now)).length;
  }
  /** Dismissals, newest first (derived items are matched by the seat view). */
  needsYouDismissals(): NeedsYouDismissal[] {
    return this.db
      .prepare(
        `SELECT item_id AS itemId, fingerprint, title, actor, dismissed_at AS dismissedAt
         FROM needs_you_dismissals ORDER BY dismissed_at DESC, item_id`,
      )
      .all() as NeedsYouDismissal[];
  }
  /** Rows a dismissal hides right now: still in Needs you and visible under
   * the current Inbox read policy. Titles come from the rows, never from the
   * stored audit copy. */
  dismissedNeedsRows(now = Date.now()): MitzoNotification[] {
    this.refreshInboxPolicy();
    this.expire(now);
    return (
      this.db
        .prepare(
          `SELECT n.* FROM notifications n JOIN needs_you_dismissals d ON d.item_id=n.id
           WHERE d.fingerprint=row_fingerprint(n.data) AND n.archived_at IS NULL
           AND ${needs} AND ${visible}
           ORDER BY d.dismissed_at DESC, n.id LIMIT 100`,
        )
        .all() as Row[]
    ).map(withFingerprint);
  }
  private dropDismissal(
    itemId: string,
    action: 'restore' | 'expire' | 'renew',
    actor: string,
    now: number,
  ): boolean {
    return this.db.transaction(() => {
      const removed =
        this.db.prepare('DELETE FROM needs_you_dismissals WHERE item_id=?').run(itemId).changes > 0;
      if (removed) this.logDismissal(itemId, action, null, actor, now);
      return removed;
    })();
  }
  private logDismissal(
    itemId: string,
    action: 'dismiss' | 'restore' | 'expire' | 'renew',
    fingerprint: string | null,
    actor: string,
    at: number,
  ): void {
    this.db
      .prepare(
        'INSERT INTO needs_you_dismissal_log (item_id, action, fingerprint, actor, at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(itemId, action, fingerprint, actor, at);
  }
  feed(filter: NotificationFilter = 'all', now = Date.now(), limit = 100, offset = 0) {
    this.refreshInboxPolicy();
    this.expire(now);
    const category =
      filter === 'needs'
        ? `${needs} AND ${notDismissed}`
        : filter === 'sessions'
          ? "kind='session'"
          : filter === 'updates'
            ? "kind IN ('update','test')"
            : filter === 'history'
              ? 'resolved_at IS NOT NULL'
              : '1=1';
    const where = `(${filter === 'archived' ? 'archived_at IS NOT NULL' : `archived_at IS NULL AND (${category})`}) AND ${visible}`;
    const items = (
      this.db
        .prepare(
          `SELECT * FROM notifications WHERE ${where} ORDER BY created_at DESC, id LIMIT ? OFFSET ?`,
        )
        .all(Math.min(100, Math.max(1, limit)), Math.max(0, offset)) as Row[]
    ).map(filter === 'needs' ? withFingerprint : item);
    const needsYou = this.countNeedsAttention();
    const total = (
      this.db.prepare(`SELECT COUNT(*) AS n FROM notifications WHERE ${where}`).get() as {
        n: number;
      }
    ).n;
    return { items, needsYou, total };
  }
  /** Fresh badge state without loading feed bodies, pagination or unrelated totals. */
  needsAttentionCount(now = Date.now()): number {
    this.refreshInboxPolicy();
    this.expire(now);
    return this.countNeedsAttention();
  }
  private countNeedsAttention(): number {
    return (
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM notifications WHERE archived_at IS NULL AND (${needs}) AND ${notDismissed} AND ${visible}`,
        )
        .get() as { n: number }
    ).n;
  }
  preferences(): NotificationPreferences {
    const row = this.db.prepare('SELECT data FROM notification_preferences WHERE id=1').get() as
      { data: string } | undefined;
    return NotificationPreferences.parse(row ? JSON.parse(row.data) : {});
  }
  setPreferences(patch: Partial<NotificationPreferences>): NotificationPreferences {
    const prefs = NotificationPreferences.parse({ ...this.preferences(), ...patch });
    this.db
      .prepare('INSERT OR REPLACE INTO notification_preferences (id,data) VALUES (1,?)')
      .run(JSON.stringify(prefs));
    return prefs;
  }
  queue(id: string, at: number): void {
    this.db
      .prepare(
        "UPDATE notifications SET delivery_at=?, delivery_status='queued' WHERE id=? AND delivery_status IS NULL",
      )
      .run(at, id);
  }
  due(now = Date.now()): MitzoNotification[] {
    this.refreshInboxPolicy();
    this.expire(now);
    return (
      this.db
        .prepare(
          `SELECT * FROM notifications WHERE delivery_status='queued' AND archived_at IS NULL
            AND delivery_at<=? AND resolved_at IS NULL AND ${visible}
            ORDER BY delivery_at LIMIT 25`,
        )
        .all(now) as Row[]
    ).map(item);
  }
  deliveredDevices(id: string): string[] {
    return (
      this.db
        .prepare('SELECT device FROM notification_delivered_devices WHERE notification_id=?')
        .all(id) as { device: string }[]
    ).map((row) => row.device);
  }
  delivery(
    id: string,
    status: 'accepted' | 'failed' | 'cancelled',
    retryAt?: number,
    acceptedDevices: string[] = [],
  ): void {
    this.db.transaction(() => {
      const record = this.db.prepare(
        'INSERT OR IGNORE INTO notification_delivered_devices (notification_id, device) VALUES (?, ?)',
      );
      for (const device of acceptedDevices) record.run(id, device);
      this.db
        .prepare(
          'UPDATE notifications SET delivery_status=?, delivery_attempts=delivery_attempts+1, delivery_at=COALESCE(?,delivery_at), alerted_at=COALESCE(alerted_at, ?) WHERE id=?',
        )
        .run(
          retryAt ? 'queued' : status,
          retryAt ?? null,
          status === 'accepted' || acceptedDevices.length ? Date.now() : null,
          id,
        );
    })();
  }
  attempts(id: string): number {
    return (
      (
        this.db.prepare('SELECT delivery_attempts AS n FROM notifications WHERE id=?').get(id) as
          { n: number } | undefined
      )?.n ?? 0
    );
  }
  close(): void {
    this.db.close();
  }
}
