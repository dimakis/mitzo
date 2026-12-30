import { createLogger } from './logger.js';

const log = createLogger('message-turn-binding');

/** Trace identity of one assistant message, observed when its turn span starts.
 * Write-only from the model loop: nothing here is ever read back into a turn. */
export interface MessageTurnBinding {
  conversationId: string;
  messageId: string;
  traceId: string | null;
  model: string | null;
  accountId: string | null;
  at: number;
}

let sink: ((binding: MessageTurnBinding) => void) | undefined;

/** The host registers the durable recorder once; tests and tools leave it unset. */
export function setMessageTurnSink(next: ((binding: MessageTurnBinding) => void) | undefined) {
  sink = next;
}

const known = (value: string | undefined) =>
  value && value !== 'unknown' && value.length <= 200 ? value : null;

/** Never affects the turn: a failed record is logged with its identifiers. */
export function recordMessageTurn(input: {
  conversationId: string | undefined;
  messageId: string;
  traceId: string | undefined;
  attributes: Readonly<Record<string, string>> | undefined;
}): void {
  if (!sink || !input.conversationId) return;
  const traceId =
    input.traceId && /^[a-f0-9]{32}$/.test(input.traceId) && !/^0+$/.test(input.traceId)
      ? input.traceId
      : null;
  try {
    sink({
      conversationId: input.conversationId,
      messageId: input.messageId,
      traceId,
      model: known(input.attributes?.['gen_ai.request.model']),
      accountId: known(input.attributes?.['mitzo.account.id']),
      at: Date.now(),
    });
  } catch (error) {
    log.warn('message_turn_binding_failed', {
      code: 'message_turn_binding_failed',
      conversationId: input.conversationId,
      messageId: input.messageId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
