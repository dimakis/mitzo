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
 * now wakes its sender through the existing Mitzo notice queue. The
 * sender's transcript card shows the same receipt. Nothing is re-sent and no
 * authority is granted. A failure here is logged; the receipt stands.
 */
export function createAgentMessageOutcomeNotice(deps: AgentMessageOutcomeNoticeDeps) {
  return (message: AgentMessage): void => {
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
      const login = deps.currentLogin(message);
      if (!login) {
        // The transcript card keeps the outcome visible until a login can wake it.
        log.info('Sender wake deferred: no current operator login', {
          code: 'agent_message_outcome_wake_deferred',
          ...fields,
        });
        return;
      }
      const title = deps.sessionTitle(message.recipientConversationId) ?? 'the recipient';
      deps.wake(
        {
          requestId: agentMessageOutcomeRequestId(message.messageId),
          sessionId: message.senderConversationId,
          text: agentMessageOutcomeText(message, title),
        },
        login,
        message.recipientConversationId,
      );
      log.info('Sender woken about an undelivered agent message', {
        code: 'agent_message_outcome_sender_woken',
        ...fields,
      });
    } catch (err) {
      log.warn('Sender could not be woken about an undelivered agent message', {
        code: 'agent_message_outcome_wake_failed',
        ...fields,
        errorName: err instanceof Error ? err.name : typeof err,
      });
    }
  };
}
