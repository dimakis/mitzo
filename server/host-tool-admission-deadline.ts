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

/** Whether `signal` was aborted by an admission deadline (not by its turn,
 * owner or transport ending, which keep their existing retirement). */
export function abortedByAdmissionDeadline(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true && signal.reason instanceof HostToolAdmissionDeadline;
}
