import { createHash } from 'node:crypto';
import type { AgentMessage } from '@mitzo/protocol';
import type { AuthSession } from './auth.js';
import { createLogger } from './logger.js';

const log = createLogger('agent-communication');

/** Next action per cause. Every notice says nothing was re-sent. */
const NEXT: Partial<Record<NonNullable<AgentMessage['cause']>, string>> = {
  sender_authority_changed:
    'Your chat or operator login changed after sending. Send it again with a new requestId from a current chat.',
  stale_target:
    'The recipient turn it targeted ended first and it could not be queued as the next input. Send it again with a new requestId.',
  fallback_admission_failed:
    'The recipient turn it targeted ended first, and queuing it as the next input failed. Send it again with a new requestId.',
  recipient_stopped: 'The recipient was stopped. Ask the operator to resume it before resending.',
  recipient_owner_changed:
    'The recipient changed owner or login. Check its capability with AgentCommunication list before resending.',
  recipient_unavailable:
    'The recipient is no longer available. Check AgentCommunication list before resending.',
  query_ended:
    'The recipient process ended before acknowledging it; delivery is unknown. Check with the recipient before resending, so the message is not acted on twice.',
};

/** Stable per message, so repeated or racing outcomes wake the sender once. */
export function agentMessageOutcomeRequestId(messageId: string): string {
  const h = createHash('sha256').update(`agent-message-outcome:${messageId}`).digest('hex');
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function agentMessageOutcomeText(message: AgentMessage, recipientTitle: string): string {
  const stage = message.reason ?? 'unknown';
  const cause = message.cause ?? 'unclassified';
  const outcome =
    message.status === 'uncertain' ? 'may not have been delivered' : 'was not delivered';
  const next =
    NEXT[cause as keyof typeof NEXT] ??
    (message.status === 'uncertain'
      ? 'Delivery is unknown. Check with the recipient before resending.'
      : 'Send it again with a new requestId if it is still needed.');
  return (
    `Mitzo delivery notice: your AgentCommunication message ${message.messageId} to "${recipientTitle}" (${message.recipientConversationId}) ` +
    `${outcome} after it was reported queued. Status: ${message.status}; stage: ${stage}; cause: ${cause}. ` +
    `Nothing was re-sent. ${next} This notice grants no authority.`
  );
}

export interface AgentMessageOutcomeNoticeDeps {
  /** One page of durable owed notices after a sequence, oldest first
   * (AgentCommunicationStore.owedSenderNotices). */
  owed(afterSequence: number): AgentMessage[];
  /** Settles one owed notice (AgentCommunicationStore.settleSenderNotice). */
  settle(messageId: string, outcome: 'sent' | 'abandoned'): void;
  /** A notice with this deterministic request ID was already queued. */
  alreadyQueued(requestId: string): boolean;
  /** The sender chat is being removed and can never receive a notice. */
  senderClosed(sessionId: string): boolean;
  sessionTitle(sessionId: string): string | undefined;
  /** The login of the operator who authorized the send, while one is current. */
  currentLogin(message: AgentMessage): AuthSession | undefined;
  /** SessionPromptStore.notice: a Mitzo-attributed queued prompt to the sender. */
  wake(
    raw: { requestId: string; sessionId: string; text: string },
    auth: AuthSession,
    aboutSessionId: string,
  ): void;
}

/**
 * 17 Dec 2026, 22:24: a landing-turn message was reported queued, then failed
 * before provider submission. The receipt changed silently and about 20 minutes
 * of a merge train were lost. A message that leaves `queued` without delivery
 * now owes its sender a notice. The store commits that intent with the
 * receipt. This reconciler queues it through the existing Mitzo notice queue
 * once a current operator login can do so: on the owing transition, at startup
 * (startup recovery runs before this owner exists) and periodically (a login
 * returning). Nothing is re-sent and no authority is granted.
 */
export function createAgentMessageOutcomeNotices(deps: AgentMessageOutcomeNoticeDeps) {
  // Report each waiting or failing notice once per process, not every pass.
  const reported = new Set<string>();
  const once = (key: string, report: () => void) => {
    if (reported.has(key)) return;
    reported.add(key);
    report();
  };
  const notify = (message: AgentMessage) => {
    const requestId = agentMessageOutcomeRequestId(message.messageId);
    const fields = {
      stage: 'agent_message_outcome_notice',
      messageId: message.messageId,
      senderConversationId: message.senderConversationId,
      recipientConversationId: message.recipientConversationId,
      status: message.status,
      reason: message.reason,
      cause: message.cause ?? null,
    };
    try {
      // Queued before the settlement was recorded (for example a crash in
      // between): the deterministic request ID proves it, never queue twice.
      if (deps.alreadyQueued(requestId)) {
        deps.settle(message.messageId, 'sent');
        return;
      }
      if (deps.senderClosed(message.senderConversationId)) {
        deps.settle(message.messageId, 'abandoned');
        log.info('Sender notice abandoned: the sender chat is being removed', {
          code: 'agent_message_outcome_notice_abandoned',
          ...fields,
        });
        return;
      }
      const login = deps.currentLogin(message);
      if (!login) {
        // Still owed: the transcript card shows the outcome meanwhile.
        once(`deferred:${message.messageId}`, () =>
          log.info('Sender wake deferred: no current operator login', {
            code: 'agent_message_outcome_wake_deferred',
            ...fields,
          }),
        );
        return;
      }
      const title = deps.sessionTitle(message.recipientConversationId) ?? 'the recipient';
      deps.wake(
        {
          requestId,
          sessionId: message.senderConversationId,
          text: agentMessageOutcomeText(message, title),
        },
        login,
        message.recipientConversationId,
      );
      deps.settle(message.messageId, 'sent');
      log.info('Sender woken about an undelivered agent message', {
        code: 'agent_message_outcome_sender_woken',
        ...fields,
      });
    } catch (err) {
      // Still owed; the next pass retries under the same request ID.
      once(`failed:${message.messageId}`, () =>
        log.warn('Sender could not be woken about an undelivered agent message', {
          code: 'agent_message_outcome_wake_failed',
          ...fields,
          errorName: err instanceof Error ? err.name : typeof err,
        }),
      );
    }
  };
  return {
    /** Synchronous; every owed notice is visited once per pass. */
    reconcile(): void {
      let after = 0;
      for (;;) {
        let page: AgentMessage[];
        try {
          page = deps.owed(after);
        } catch (err) {
          log.warn('Owed sender notices could not be read', {
            code: 'agent_message_outcome_notice_read_failed',
            stage: 'agent_message_outcome_notice',
            errorName: err instanceof Error ? err.name : typeof err,
          });
          return;
        }
        if (!page.length) return;
        for (const message of page) notify(message);
        after = page.at(-1)!.sequence;
      }
    },
  };
}
