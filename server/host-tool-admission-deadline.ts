import { randomUUID } from 'node:crypto';

/**
 * Abort reason for a host tool admission that exceeded its bound (operator
 * decision, 8 Dec 2026). It refuses only that one tool call with a retryable
 * error: the turn, the Codex transport and the bootstrap lease stay alive, and
 * the next admission re-validates in full. Owners that otherwise retire their
 * lease when a validation is interrupted must recognise this reason and stop
 * the interrupted work without retiring.
 */
export class HostToolAdmissionDeadline extends Error {
  readonly code = 'host_tool_admission_timeout';
  readonly diagnosticId = randomUUID();
  constructor(readonly boundMs: number) {
    super('Host tool admission exceeded its bound');
    this.name = 'HostToolAdmissionDeadline';
  }
}

/** The deadline that aborted `signal`, if an admission deadline (not its turn,
 * owner or transport ending, which keep their existing retirement) did. */
export function admissionDeadlineOf(
  signal: AbortSignal | undefined,
): HostToolAdmissionDeadline | undefined {
  return signal?.aborted === true && signal.reason instanceof HostToolAdmissionDeadline
    ? signal.reason
    : undefined;
}

/** Whether `error` is the cancellation `deadline` itself: the deadline, or an
 * error whose bounded cause chain carries it (an AbortError wrapping it). Any
 * other error is a real failure that merely raced the deadline. */
export function isAdmissionDeadlineCancellation(
  error: unknown,
  deadline: HostToolAdmissionDeadline,
): boolean {
  let current = error;
  for (let depth = 0; depth < 8 && current !== undefined; depth++) {
    if (current === deadline) return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}
