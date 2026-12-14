import type { ManagedSession, SessionTransport } from '@mitzo/harness';
import type { EventStore } from './event-store.js';
import { SessionRuntimeError, findReportableRuntimeFailure } from './session-runtime-error.js';
import { createLogger } from './logger.js';
import { localCodexCauseSite } from './local-codex-observation.js';
import { runtimeFailureDiagnostics } from './runtime-failure-diagnostics.js';

const log = createLogger('retained-runtime-failure');
const unclassified = new WeakMap<Error, SessionRuntimeError>();
/** One durable, sanitized report for the original command. Reporting never
 * marks its send failed, retires its receipt, releases a queue, or calls a provider. */
export function reportRetainedRuntimeFailure(input: {
  store: EventStore;
  sessionId: string;
  commandId?: string;
  /** Before acceptance the original startup owner retains correlation/reporting. */
  onlyIfSaved?: boolean;
  session?: Pick<ManagedSession, 'transport' | 'observers'>;
  transport?: SessionTransport;
  error: unknown;
  describe?: (error: Error) => string;
  /** Owning session delivery preserves watcher fan-out and suspended-driver buffering. */
  deliver?: (event: Record<string, unknown>) => void;
}): void {
  // A free-space floor refusal is reported by name rather than as runtime_unavailable.
  const retained = findReportableRuntimeFailure(input.error);
  let failure =
    retained ?? (input.error instanceof Error ? unclassified.get(input.error) : undefined);
  if (!failure) {
    failure = new SessionRuntimeError('runtime_unavailable', { cause: input.error });
    if (input.error instanceof Error) unclassified.set(input.error, failure);
  }
  const message = retained
    ? retained.publicMessage()
    : input.describe && input.error instanceof Error
      ? `${input.describe(input.error)} Reference: ${failure.diagnosticId}`
      : failure.publicMessage();
  let event: Record<string, unknown> = {
    v: 2,
    type: 'error',
    sessionId: input.sessionId,
    error: message,
    runtimeFailure: failure.telemetry(),
  };
  try {
    const saved = input.onlyIfSaved
      ? !!input.commandId && input.store.hasUserMessage(input.sessionId, input.commandId)
      : undefined;
    if (input.onlyIfSaved && !saved) return;
    const previous = input.store.getLatestEvent(input.sessionId, 'error');
    if (
      (previous?.payload.runtimeFailure as Record<string, unknown> | undefined)?.diagnosticId ===
      failure.diagnosticId
    )
      return;
    if (
      saved ??
      (!!input.commandId && input.store.hasUserMessage(input.sessionId, input.commandId))
    ) {
      event = {
        ...event,
        clientMsgId: input.commandId,
        retainedCommandFailure: true,
        error: `Message saved. ${message}`,
      };
    }
    const seq = input.store.append(input.sessionId, 'error', event);
    event = {
      ...event,
      seq,
      prevSessionSeq: input.store.getSessionPredecessorSeq(input.sessionId, seq),
    };
  } catch (retentionCause) {
    let retentionCauseType = 'unknown';
    try {
      retentionCauseType = runtimeFailureDiagnostics(retentionCause).causeType;
    } catch {
      /* The fixed code below still reports the unretained failure. */
    }
    log.warn('Runtime failure could not be retained', {
      sessionId: input.sessionId,
      code: 'runtime_failure_unretained',
      retentionCauseType,
      ...failure.telemetry(),
    });
  }
  // The public event carries only the reviewed code and reference. The log also
  // names the failing stage of a wrapped plain failure, which is otherwise lost
  // (Work CoS 765ab9e2: recovery_unavailable logged with no cause).
  // An unusual cause chain (throwing stack or name getters) must never prevent
  // the log line or the live delivery below.
  let causeDiagnostics: Record<string, unknown>;
  try {
    const causeSite = localCodexCauseSite(input.error);
    causeDiagnostics = {
      ...runtimeFailureDiagnostics(input.error),
      ...(causeSite ? { causeSite } : {}),
    };
  } catch {
    causeDiagnostics = { causeDiagnosticsUnavailable: true };
  }
  log.warn('Saved runtime work requires attention', {
    sessionId: input.sessionId,
    ...causeDiagnostics,
    ...failure.telemetry(),
  });
  if (input.deliver) {
    try {
      input.deliver(event);
    } catch {
      log.warn('Runtime diagnostic live delivery failed', {
        sessionId: input.sessionId,
        ...failure.telemetry(),
      });
    }
    return;
  }
  for (const transport of new Set([
    input.session?.transport ?? input.transport,
    ...(input.session?.observers ?? []),
  ])) {
    try {
      if (transport?.isOpen()) transport.send(event);
    } catch {
      /* A disconnected viewer does not erase the retained diagnostic. */
    }
  }
}
