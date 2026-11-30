import type { StoredEvent } from '@mitzo/protocol';
import { sdkInterruptionCauseForNotice } from '@mitzo/protocol';
import { publicProviderFailureMessage } from './provider-failure.js';

/** Session and exact command echoes are scoped to one replay/provenance partition. */
export type AcceptedReplaySessions = Map<string, Set<string>>;

/** Only an earlier durable user echo can authorize unclassified runtime feedback. */
export function recordAcceptedReplaySession(event: StoredEvent, accepted: AcceptedReplaySessions) {
  const p = event.payload;
  if (
    event.type === 'user_message' &&
    typeof p.messageId === 'string' &&
    p.messageId.trim() &&
    typeof p.text === 'string' &&
    typeof event.sessionId === 'string' &&
    event.sessionId.trim() &&
    (p.sessionId === undefined || p.sessionId === event.sessionId)
  ) {
    let commands = accepted.get(event.sessionId);
    if (!commands) {
      commands = new Set();
      accepted.set(event.sessionId, commands);
    }
    commands.add(p.messageId);
  }
}

/** A session-level restart-settlement notice carrying exactly its sanctioned text. */
function restartSettlementNotice(event: StoredEvent): string | undefined {
  const p = event.payload;
  if (
    p.v !== 2 ||
    p.type !== 'error' ||
    p.sessionId !== event.sessionId ||
    p.clientMsgId !== undefined ||
    p.retainedCommandFailure !== undefined ||
    typeof p.restartCommandId !== 'string' ||
    !p.restartCommandId ||
    (p.restartSettlement !== 'not_delivered' && p.restartSettlement !== 'unknown')
  )
    return;
  return sdkInterruptionCauseForNotice(p.restartSettlement, p.error)
    ? (p.error as string)
    : undefined;
}

export function replayError(
  event: StoredEvent,
  accepted: AcceptedReplaySessions,
): {
  prefix: 'provider-error' | 'runtime-error';
  message: string;
  clientMsgId?: string;
} | null {
  const p = event.payload;
  if (p.providerFailure) {
    return { prefix: 'provider-error', message: publicProviderFailureMessage(p.providerFailure) };
  }
  // Interruption settlement (at startup, or live when a runtime ended) writes a
  // fixed host notice for a command whose first input may never have been
  // echoed (for example, before the CLI started). Only that exact sanctioned
  // text is authorized without an
  // accepted echo; it discloses no diagnostics and names no other command.
  const restartNotice = restartSettlementNotice(event);
  if (restartNotice) return { prefix: 'runtime-error', message: restartNotice };
  if (
    p.v !== 2 ||
    p.type !== 'error' ||
    p.sessionId !== event.sessionId ||
    !accepted.has(event.sessionId) ||
    typeof p.error !== 'string' ||
    !p.error.trim()
  )
    return null;
  if (p.clientMsgId !== undefined || p.retainedCommandFailure !== undefined) {
    // Only the host's sanitized retained-command error writer sets this marker.
    // A session echo alone cannot disclose arbitrary startup diagnostics or a
    // different command's error, including an echo arriving later in the stream.
    if (
      p.retainedCommandFailure !== true ||
      typeof p.clientMsgId !== 'string' ||
      !accepted.get(event.sessionId)?.has(p.clientMsgId) ||
      !p.error.startsWith('Message saved. ')
    )
      return null;
    return { prefix: 'runtime-error', message: p.error, clientMsgId: p.clientMsgId };
  }
  return { prefix: 'runtime-error', message: p.error };
}
