import { randomUUID } from 'node:crypto';
import { SESSION_RUNTIME_MESSAGES as messages } from '@mitzo/protocol';
import { DiskSpaceFloorError } from './disk-guard.js';
export function sessionRuntimeMessage(code: keyof typeof messages): string {
  return messages[code];
}

/** Reviewed, account-independent diagnostics. Raw upstream exceptions stay in cause. */
export class SessionRuntimeError extends Error {
  readonly diagnosticId = randomUUID();
  /** Reviewed, fixed name of the check that refused, for logs only. Never
   * upstream text: it identifies the failing stage without exposing values. */
  readonly failedCheck?: string;
  constructor(
    readonly code: keyof typeof messages,
    options?: ErrorOptions & { failedCheck?: string },
  ) {
    super(messages[code], options);
    this.name = 'SessionRuntimeError';
    if (options?.failedCheck) this.failedCheck = options.failedCheck;
  }
  publicMessage() {
    return `${this.message} Reference: ${this.diagnosticId}`;
  }
  telemetry() {
    return {
      runtimeFailureCode: this.code,
      diagnosticId: this.diagnosticId,
      ...(this.failedCheck ? { failedCheck: this.failedCheck } : {}),
    };
  }
}

/** One reviewed failure per refusal, so every report of it shares a diagnostic ID. */
const floorRefusals = new WeakMap<DiskSpaceFloorError, SessionRuntimeError>();
function floorRefusal(error: DiskSpaceFloorError): SessionRuntimeError {
  let failure = floorRefusals.get(error);
  if (!failure) {
    failure = new SessionRuntimeError('disk_space_below_floor', { cause: error });
    floorRefusals.set(error, failure);
  }
  return failure;
}

/** The same reportable code and reference without its raw cause, for crossing a
 * boundary (for example startup admission) that must not carry the internal
 * exception. Undefined when no reportable failure exists in the chain. */
export function sanitizedSessionRuntimeError(error: unknown): SessionRuntimeError | undefined {
  const found = findReportableRuntimeFailure(error);
  if (!found) return;
  const copy = new SessionRuntimeError(found.code);
  Object.defineProperty(copy, 'diagnosticId', { value: found.diagnosticId });
  return copy;
}

/** Generic wrappers retain an actionable reviewed cause; upstream lookalikes grant nothing. */
export function findSessionRuntimeError(error: unknown): SessionRuntimeError | undefined {
  const seen = new Set<Error>();
  let found: SessionRuntimeError | undefined;
  for (let depth = 0; depth < 16 && error instanceof Error && !seen.has(error); depth++) {
    seen.add(error);
    if (error instanceof SessionRuntimeError && (!found || found.code === 'runtime_unavailable'))
      found = error;
    error = error.cause;
  }
  return found;
}

/**
 * For reporting a chat's own failed start or retained command only: the reviewed
 * failure, naming a free-space floor refusal in the chain instead of a generic
 * `runtime_unavailable`. It does not change control flow elsewhere: a tool that
 * hits the floor still returns its refusal to the model rather than ending the turn.
 */
export function findReportableRuntimeFailure(error: unknown): SessionRuntimeError | undefined {
  const reviewed = findSessionRuntimeError(error);
  if (reviewed && reviewed.code !== 'runtime_unavailable') return reviewed;
  const seen = new Set<Error>();
  for (let depth = 0; depth < 16 && error instanceof Error && !seen.has(error); depth++) {
    seen.add(error);
    if (error instanceof DiskSpaceFloorError) return floorRefusal(error);
    error = error.cause;
  }
  return reviewed;
}
