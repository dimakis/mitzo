/** Identity of one retained reply source projected into a shared conversation. */
export interface ReplyProjectionIdentity {
  collaborationId: string;
  deliveryId: string;
  sessionId: string;
  commandId: string;
  messageId: string;
}

export interface ReplyProjectionFailure extends ReplyProjectionIdentity {
  /** Original refusal code of the most recent attempt. */
  code: string;
  attempts: number;
  abandoned: boolean;
}

export interface ReplyProjectionRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Bound on retained sources; the oldest observation is evicted first. */
  maxEntries?: number;
  now?: () => number;
}

export type ReplyProjectionOutcome =
  | { state: 'retry'; attempts: number; retryInMs: number; first: boolean; codeChanged: boolean }
  | { state: 'abandoned'; attempts: number };

type Entry = ReplyProjectionFailure & { nextAttemptAt: number };

/**
 * Bounded backoff for finalized reply projection. Reconciliation runs on every
 * conversation read, so a refused source must not be re-evaluated (and re-logged)
 * at the client's polling rate. After maxAttempts the source is abandoned for
 * this process and surfaced as a named failure; a restart re-evaluates it once
 * more, still bounded. In-memory only: this grants or records no authority.
 */
export class ReplyProjectionRetry {
  private readonly entries = new Map<string, Entry>();
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: ReplyProjectionRetryOptions = {}) {
    // 2s, 4s … 128s between attempts: abandoned roughly four minutes after the
    // first refusal, long past any transient source change.
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 8);
    this.baseDelayMs = Math.max(1, options.baseDelayMs ?? 2_000);
    this.maxDelayMs = Math.max(this.baseDelayMs, options.maxDelayMs ?? 5 * 60_000);
    this.maxEntries = Math.max(1, options.maxEntries ?? 2_048);
    this.now = options.now ?? Date.now;
  }

  static key(
    identity: Pick<ReplyProjectionIdentity, 'collaborationId' | 'deliveryId' | 'messageId'>,
  ) {
    return `${identity.collaborationId}\0${identity.deliveryId}\0${identity.messageId}`;
  }

  /** False while backing off or after abandonment. */
  due(identity: ReplyProjectionIdentity) {
    const entry = this.entries.get(ReplyProjectionRetry.key(identity));
    return !entry || (!entry.abandoned && this.now() >= entry.nextAttemptAt);
  }

  failed(identity: ReplyProjectionIdentity, code: string): ReplyProjectionOutcome {
    const key = ReplyProjectionRetry.key(identity);
    const previous = this.entries.get(key);
    const attempts = (previous?.attempts ?? 0) + 1;
    const abandoned = attempts >= this.maxAttempts;
    const retryInMs = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** Math.min(attempts - 1, 30));
    // Re-insert so Map order tracks the latest observation for eviction.
    this.entries.delete(key);
    this.entries.set(key, {
      ...identity,
      code,
      attempts,
      abandoned,
      nextAttemptAt: this.now() + retryInMs,
    });
    while (this.entries.size > this.maxEntries)
      this.entries.delete(this.entries.keys().next().value!);
    if (abandoned) return { state: 'abandoned', attempts };
    return {
      state: 'retry',
      attempts,
      retryInMs,
      first: !previous,
      codeChanged: !!previous && previous.code !== code,
    };
  }

  succeeded(identity: ReplyProjectionIdentity) {
    this.entries.delete(ReplyProjectionRetry.key(identity));
  }

  /** Abandoned sources of one conversation, oldest first, bounded by limit. */
  abandoned(collaborationId: string, limit: number): ReplyProjectionFailure[] {
    const result: ReplyProjectionFailure[] = [];
    for (const entry of this.entries.values()) {
      if (result.length >= limit) break;
      if (entry.collaborationId !== collaborationId || !entry.abandoned) continue;
      const { collaborationId: group, deliveryId, sessionId, commandId, messageId } = entry;
      const { code, attempts, abandoned } = entry;
      result.push({
        collaborationId: group,
        deliveryId,
        sessionId,
        commandId,
        messageId,
        code,
        attempts,
        abandoned,
      });
    }
    return result;
  }
}
