import type Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  AgentMessageSendSchema,
  AgentMessageSchema,
  type AgentMessage,
  type AgentMessageCause,
} from './agent-communication.js';

const id = z.string().min(1).max(200).regex(/^\S+$/);
const Origin = z.strictObject({ turnId: id, callId: id });
const Retained = z.strictObject({
  operatorAuthSessionId: id,
  origin: Origin,
  message: AgentMessageSchema,
});
type RetainedMessage = z.infer<typeof Retained>;

/** Direct agent exchanges use EventStore's durable SQLite owner. This owner
 * retains identity and receipts only: no provider loop, scheduler or action grant.
 * Public reads expose only messages involving the authenticated conversation.
 */
/** A receipt the sender was told is queued that then ends without a delivery
 * fact owes its sender a notice (agent-message-outcome-notice). */
const UNDELIVERED_AFTER_QUEUED: ReadonlySet<AgentMessage['status']> = new Set([
  'failed',
  'uncertain',
  'unavailable',
]);
/** Durable sender-notice intent, committed with the receipt that owes it. */
const SENDER_NOTICE = { none: 0, owed: 1, sent: 2, abandoned: 3 } as const;

export class AgentCommunicationStore {
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly pendingNotifications = new Set<string>();
  private readonly noticeOwedListeners = new Set<() => void>();
  /** Host-only wakeup after a sender notice becomes owed. The intent itself is
   * durable (owedSenderNotices); a missed wakeup is recovered by reconciling. */
  onSenderNoticeOwed(listener: () => void): () => void {
    this.noticeOwedListeners.add(listener);
    return () => this.noticeOwedListeners.delete(listener);
  }
  /** Owed sender notices after a sequence, oldest first, including ones
   * recorded before this process started (for example by startup recovery). */
  owedSenderNotices(afterSequence = 0, limit = 100): AgentMessage[] {
    return (
      this.db
        .prepare(
          'SELECT data FROM agent_communication_messages WHERE sender_notice=? AND sequence>? ORDER BY sequence LIMIT ?',
        )
        .all(SENDER_NOTICE.owed, afterSequence, limit) as Array<{ data: string }>
    ).map((row) => Retained.parse(JSON.parse(row.data)).message);
  }
  /** Settles an owed notice once: `sent` after the notice is queued, or
   * `abandoned` when its sender chat can never receive one. */
  settleSenderNotice(messageId: string, outcome: 'sent' | 'abandoned'): void {
    this.db
      .prepare(
        'UPDATE agent_communication_messages SET sender_notice=? WHERE message_id=? AND sender_notice=?',
      )
      .run(SENDER_NOTICE[outcome], z.uuid().parse(messageId), SENDER_NOTICE.owed);
  }
  /** A wakeup only. Callers must re-read durable state and current authorization. */
  subscribe(conversationId: string, listener: () => void): () => void {
    id.parse(conversationId);
    const listeners = this.listeners.get(conversationId) ?? new Set<() => void>();
    listeners.add(listener);
    this.listeners.set(conversationId, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.listeners.delete(conversationId);
    };
  }
  constructor(
    private readonly db: Database.Database,
    private readonly project?: (message: AgentMessage) => void,
    /** Reports a failing wakeup or outcome listener; the committed receipt stands. */
    private readonly reportListenerFailure?: (
      code: 'agent_message_wakeup_failed' | 'agent_message_notice_wakeup_failed',
      error: unknown,
    ) => void,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS agent_communication_messages (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id TEXT NOT NULL UNIQUE,command_id TEXT NOT NULL UNIQUE,
      sender_id TEXT NOT NULL,recipient_id TEXT NOT NULL,request_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,data TEXT NOT NULL,
      transcript_projected INTEGER NOT NULL DEFAULT 0,
      admission_claimed INTEGER NOT NULL DEFAULT 0,
      UNIQUE(sender_id,request_id));
      CREATE INDEX IF NOT EXISTS agent_communication_recipient ON agent_communication_messages(recipient_id,sequence);`);
    const columns = new Set(
      (
        db.prepare('PRAGMA table_info(agent_communication_messages)').all() as Array<{
          name: string;
        }>
      ).map((column) => column.name),
    );
    for (const column of ['transcript_projected', 'admission_claimed', 'sender_notice'])
      if (!columns.has(column))
        db.exec(
          `ALTER TABLE agent_communication_messages ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`,
        );
    db.exec(
      'CREATE INDEX IF NOT EXISTS agent_communication_sender_notice_owed ON agent_communication_messages(sequence) WHERE sender_notice=1',
    );
  }
  /** The exclusive database owner calls this once at startup, before any
   * admission can start. A claim still pending was interrupted mid-admission:
   * its effect is unknown, so it becomes uncertain and is never re-admitted.
   * A queued message without a durable ordinary command was held only by the
   * previous process's live query (active-turn steering), so it is unknown too.
   * Durable queued commands keep their own recovery owner. */
  recoverInterruptedAdmissions(hasDurableCommand: (commandId: string) => boolean): void {
    this.db
      .transaction(() => {
        const rows = this.db
          .prepare(
            "SELECT data FROM agent_communication_messages WHERE admission_claimed=1 AND json_extract(data,'$.message.status') IN ('pending','queued')",
          )
          .all() as Array<{ data: string }>;
        for (const row of rows) {
          const value = Retained.parse(JSON.parse(row.data));
          if (value.message.status === 'queued' && hasDurableCommand(value.message.commandId))
            continue;
          const previous = value.message.status;
          value.message.status = 'uncertain';
          value.message.reason = 'admission_uncertain';
          value.message.cause = 'query_ended';
          this.save(value, previous);
        }
      })
      .immediate();
  }
  /** Upgrade visibility only, never re-enqueue old or uncertain native input. */
  backfillTranscript(): void {
    if (!this.project) return;
    while (true) {
      const rows = this.db
        .prepare(
          'SELECT data FROM agent_communication_messages WHERE transcript_projected=0 ORDER BY sequence LIMIT 100',
        )
        .all() as Array<{ data: string }>;
      if (!rows.length) return;
      this.db
        .transaction(() => {
          for (const row of rows) this.save(Retained.parse(JSON.parse(row.data)));
        })
        .immediate();
    }
  }
  private retained(messageId: string): RetainedMessage {
    const row = this.db
      .prepare('SELECT data FROM agent_communication_messages WHERE message_id=?')
      .get(z.uuid().parse(messageId)) as { data: string } | undefined;
    if (!row) throw Error('Agent message not found');
    return Retained.parse(JSON.parse(row.data));
  }
  /** Server-only caller must hold actual native sender/operator authorization. */
  reserve(
    sender: string,
    operator: string,
    origin: z.infer<typeof Origin>,
    raw: unknown,
    /** Host-verified operator identity for separate logins; never tool input.
     * Without a host resolver, the store retains its exact-login boundary. */
    sameOperator?: (retainedOperator: string, currentOperator: string) => boolean,
  ): AgentMessage {
    const input = AgentMessageSendSchema.parse(raw);
    sender = id.parse(sender);
    operator = id.parse(operator);
    origin = Origin.parse(origin);
    if (sender === input.recipientConversationId) throw Error('Select another agent conversation');
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          sender,
          operator,
          input.recipientConversationId,
          input.text,
          input.replyTo ?? null,
        ]),
      )
      .digest('hex');
    return this.db
      .transaction(() => {
        const prior = this.db
          .prepare(
            'SELECT fingerprint,data FROM agent_communication_messages WHERE sender_id=? AND request_id=?',
          )
          .get(sender, input.requestId) as { fingerprint: string; data: string } | undefined;
        if (prior) {
          if (prior.fingerprint !== fingerprint)
            throw Error('Agent message request identity changed');
          return Retained.parse(JSON.parse(prior.data)).message;
        }
        if (input.replyTo) {
          const previous = this.retained(input.replyTo);
          if (
            previous.message.recipientConversationId !== sender ||
            previous.message.senderConversationId !== input.recipientConversationId ||
            (previous.operatorAuthSessionId !== operator &&
              !sameOperator?.(previous.operatorAuthSessionId, operator))
          )
            throw Error('Agent reply must address its original sender');
        }
        const messageId = randomUUID();
        const row = this.db
          .prepare(
            'INSERT INTO agent_communication_messages(message_id,command_id,sender_id,recipient_id,request_id,fingerprint,data) VALUES(?,?,?,?,?,?,?)',
          )
          .run(
            messageId,
            `agent-message:${messageId}`,
            sender,
            input.recipientConversationId,
            input.requestId,
            fingerprint,
            '{}',
          );
        const message = AgentMessageSchema.parse({
          messageId,
          commandId: `agent-message:${messageId}`,
          senderConversationId: sender,
          recipientConversationId: input.recipientConversationId,
          text: input.text,
          replyTo: input.replyTo ?? null,
          status: 'pending',
          reason: null,
          sequence: Number(row.lastInsertRowid),
          createdAt: Date.now(),
        });
        this.save({ operatorAuthSessionId: operator, origin, message });
        return message;
      })
      .immediate();
  }
  private save(value: RetainedMessage, previous?: AgentMessage['status']) {
    const parsed = Retained.parse(value);
    this.db
      .prepare(
        'UPDATE agent_communication_messages SET data=?,transcript_projected=MAX(transcript_projected,?) WHERE message_id=?',
      )
      .run(JSON.stringify(parsed), this.project ? 1 : 0, parsed.message.messageId);
    // The transcript and receipt commit together, before any delivery attempt.
    this.project?.(parsed.message);
    for (const participant of new Set([
      parsed.message.senderConversationId,
      parsed.message.recipientConversationId,
    ])) {
      if (!this.listeners.has(participant) || this.pendingNotifications.has(participant)) continue;
      this.pendingNotifications.add(participant);
      queueMicrotask(() => {
        // Coalesce wakeups, never the durable events. Clear before callbacks so
        // a new receipt committed by a listener schedules its own wakeup.
        this.pendingNotifications.delete(participant);
        const listeners = this.listeners.get(participant);
        for (const listener of [...(listeners ?? [])]) {
          if (!listeners?.has(listener)) continue;
          try {
            listener();
          } catch (error) {
            // Wakeups do not own the committed receipt: report it, never undo it.
            this.reportListenerFailure?.('agent_message_wakeup_failed', error);
          }
        }
      });
    }
    if (previous === 'queued' && UNDELIVERED_AFTER_QUEUED.has(parsed.message.status)) {
      // Same transaction as the receipt: a crash, restart or absent login can
      // delay the notice, never lose it. Only the first such outcome owes one.
      const owed = this.db
        .prepare(
          'UPDATE agent_communication_messages SET sender_notice=? WHERE message_id=? AND sender_notice=?',
        )
        .run(SENDER_NOTICE.owed, parsed.message.messageId, SENDER_NOTICE.none);
      if (owed.changes === 1)
        queueMicrotask(() => {
          for (const listener of [...this.noticeOwedListeners]) {
            try {
              listener();
            } catch (error) {
              this.reportListenerFailure?.('agent_message_notice_wakeup_failed', error);
            }
          }
        });
    }
  }
  read(conversationId: string, messageId: string): AgentMessage {
    const { message } = this.retained(messageId);
    if (![message.senderConversationId, message.recipientConversationId].includes(conversationId))
      throw Error('Conversation is not authorized for this agent message');
    return message;
  }
  /** An auto-started reviewer's verdict to `recipient`: `delivered` once any
   * message was acknowledged by the recipient's provider, `attempted` when
   * messages were reserved but none is delivered (queued, failed, uncertain or
   * unavailable), `none` otherwise. */
  verdictDelivery(sender: string, recipient: string): 'none' | 'attempted' | 'delivered' {
    id.parse(sender);
    id.parse(recipient);
    const rows = this.db
      .prepare(
        'SELECT data FROM agent_communication_messages WHERE sender_id=? AND recipient_id=? ORDER BY sequence LIMIT 50',
      )
      .all(sender, recipient) as { data: string }[];
    if (!rows.length) return 'none';
    return rows.some((row) => Retained.parse(JSON.parse(row.data)).message.status === 'delivered')
      ? 'delivered'
      : 'attempted';
  }
  inbox(conversationId: string, after = 0) {
    id.parse(conversationId);
    z.number().int().nonnegative().safe().parse(after);
    const rows = this.db
      .prepare(
        'SELECT data FROM agent_communication_messages WHERE recipient_id=? AND sequence>? ORDER BY sequence LIMIT 51',
      )
      .all(conversationId, after) as { data: string }[];
    const messages = rows.slice(0, 50).map((row) => Retained.parse(JSON.parse(row.data)).message);
    return { messages, nextAfter: rows.length > 50 ? messages.at(-1)!.sequence : null };
  }
  byRequest(sender: string, requestId: string): AgentMessage {
    const message = this.findRequest(sender, requestId);
    if (!message) throw Error('Agent message request not found');
    return message;
  }
  findRequest(sender: string, requestId: string): AgentMessage | undefined {
    const row = this.db
      .prepare('SELECT data FROM agent_communication_messages WHERE sender_id=? AND request_id=?')
      .get(id.parse(sender), z.uuid().parse(requestId)) as { data: string } | undefined;
    return row ? Retained.parse(JSON.parse(row.data)).message : undefined;
  }
  /** A durable CAS claim precedes every admission effect. Replays can only
   * inspect. The public receipt stays pending (in flight) while this process
   * owns the admission; settleAdmission records its outcome, and startup
   * recovery turns an interrupted claim into uncertain. */
  claim(messageId: string): boolean {
    return this.db
      .transaction(() => {
        const value = this.retained(messageId);
        if (value.message.status !== 'pending') return false;
        return (
          this.db
            .prepare(
              'UPDATE agent_communication_messages SET admission_claimed=1 WHERE message_id=? AND admission_claimed=0',
            )
            .run(value.message.messageId).changes === 1
        );
      })
      .immediate();
  }
  /** Proof for an admission owner that this message holds a live claim whose
   * outcome is not yet recorded. Recovered (uncertain) claims never qualify. */
  admissionInFlight(messageId: string): boolean {
    const row = this.db
      .prepare('SELECT admission_claimed FROM agent_communication_messages WHERE message_id=?')
      .get(z.uuid().parse(messageId)) as { admission_claimed: number } | undefined;
    return row?.admission_claimed === 1 && this.retained(messageId).message.status === 'pending';
  }
  /** The claiming admission owner records what its adapter established. It only
   * replaces the claim's own in-flight state: a runtime-owned terminal outcome
   * (including uncertainty after query retirement) is never overwritten. */
  settleAdmission(
    messageId: string,
    status: 'queued' | 'failed' | 'uncertain',
    reason: AgentMessage['reason'] = null,
    cause: AgentMessageCause | null = null,
  ): void {
    this.db
      .transaction(() => {
        const row = this.db
          .prepare('SELECT admission_claimed FROM agent_communication_messages WHERE message_id=?')
          .get(z.uuid().parse(messageId)) as { admission_claimed: number } | undefined;
        const value = this.retained(messageId);
        const { message } = value;
        if (row?.admission_claimed !== 1 || message.status !== 'pending') return;
        value.message = AgentMessageSchema.parse({ ...message, status, reason, cause });
        this.save(value, message.status);
      })
      .immediate();
  }
  forHost(messageId: string): RetainedMessage {
    return this.retained(messageId);
  }
  forCommand(commandId: string): RetainedMessage | undefined {
    const row = this.db
      .prepare('SELECT data FROM agent_communication_messages WHERE command_id=?')
      .get(commandId) as { data: string } | undefined;
    return row ? Retained.parse(JSON.parse(row.data)) : undefined;
  }
  /** Only trusted native/admission owners may record facts, never public tools. */
  recordForHost(
    messageId: string,
    status: AgentMessage['status'],
    reason: AgentMessage['reason'] = null,
    cause: AgentMessageCause | null = null,
  ) {
    this.db
      .transaction(() => {
        const value = this.retained(messageId);
        const previous = value.message.status;
        if (previous === 'delivered') return;
        if (
          previous === status &&
          value.message.reason === reason &&
          (value.message.cause ?? null) === cause
        )
          return;
        value.message = AgentMessageSchema.parse({ ...value.message, status, reason, cause });
        this.save(value, previous);
      })
      .immediate();
  }
}
