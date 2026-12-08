import type { EventStore } from './event-store.js';
import { createLogger } from './logger.js';
import { runtimeFailureDiagnostics } from './runtime-failure-diagnostics.js';
import { sessionRuntimeMessage } from './session-runtime-error.js';

const log = createLogger('agent-conversation');

/** Claude Code's own report that `--resume` found no saved conversation, as a
 * thrown stderr message or an error result's `errors` entry. */
const MISSING = /No conversation found with session ID/;

export function isMissingAgentConversation(value: unknown): boolean {
  if (typeof value === 'string') return MISSING.test(value);
  if (Array.isArray(value)) return value.some((entry) => isMissingAgentConversation(entry));
  if (value instanceof Error) {
    const seen = new Set<Error>();
    let cause: unknown = value;
    for (let depth = 0; depth < 16 && cause instanceof Error && !seen.has(cause); depth++) {
      seen.add(cause);
      if (MISSING.test(cause.message)) return true;
      cause = cause.cause;
    }
  }
  return false;
}

/** The durable, user-visible session notice for a missing agent conversation. */
export function missingAgentConversationNotice(sessionId: string) {
  return {
    type: 'error',
    v: 2,
    sessionId,
    code: 'agent_conversation_missing',
    error: sessionRuntimeMessage('agent_conversation_missing'),
  } as const;
}

/** Retire the exited runtime's input and state. A failure is reported, never
 * thrown: the turn's own end and its notice must still be delivered. */
export function cleanupMissingAgentConversationRuntime(work: () => void, sessionId: string): void {
  try {
    work();
  } catch (cause) {
    log.warn('Exited agent runtime could not be retired early', {
      code: 'agent_conversation_runtime_cleanup_failed',
      stage: 'provider_result',
      sessionId,
      ...runtimeFailureDiagnostics(cause),
    });
  }
}

/**
 * Record the reset after its notice was written. A failed record is reported,
 * never thrown: the notice already tells the user what happened, and the next
 * resume would fail visibly again and retry the record.
 */
export function recordMissingAgentConversation(
  store: Pick<EventStore, 'recordMissingAgentConversation'> | undefined,
  sessionId: string,
  noticeSeq: number | undefined,
  stage: 'provider_result' | 'sdk_startup',
): void {
  log.warn('Agent conversation missing; the next message starts a fresh one', {
    code: 'agent_conversation_missing',
    stage,
    sessionId,
    ...(noticeSeq !== undefined ? { noticeSeq } : {}),
  });
  try {
    store?.recordMissingAgentConversation(sessionId, noticeSeq);
  } catch (cause) {
    log.error('Missing agent conversation could not be recorded', {
      code: 'agent_conversation_reset_unrecorded',
      stage,
      sessionId,
      ...runtimeFailureDiagnostics(cause),
    });
  }
}
