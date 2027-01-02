import { ZodError } from 'zod';
import { PR_MONITOR_CAUSE_PATTERN, PR_MONITOR_FIELD_PATTERN } from '@mitzo/protocol';
import type { GitHubQuotaDelay } from './event-store.js';

/** Evidence that cannot be published as complete, with a stable machine cause
 * and the response field it refers to. Never carries response text. */
export class PrMonitorIncomplete extends Error {
  constructor(
    readonly reason: string,
    readonly field?: string,
  ) {
    super('incomplete');
  }
}

export const incomplete = (cause: string, field?: string) => new PrMonitorIncomplete(cause, field);

/** A known diagnostic code (the Error message) with a stable machine cause,
 * so a retained diagnostic can say why, e.g. connection_unavailable because
 * the connection moved to a revision this Watch is not pinned to. */
export class PrMonitorKnownFailure extends Error {
  constructor(
    code: string,
    readonly diagnosticCause: string,
  ) {
    super(code);
  }
}
export { PR_MONITOR_CONNECTION_REVISION_CHANGED } from '@mitzo/protocol';
export const knownFailureCause = (error: unknown): { cause?: string } => {
  const cause =
    error instanceof PrMonitorKnownFailure
      ? error.diagnosticCause
      : // The quota owner names which of its limits refused the read.
        (error as Partial<GitHubQuotaDelay>)?.limit;
  return cause && PR_MONITOR_CAUSE_PATTERN.test(cause) ? { cause } : {};
};

/** Stable cause/field for any failure that ends in "incomplete". A schema
 * mismatch reports the first failing path, never the received value. */
export function prMonitorIncompleteCause(error: unknown): { cause?: string; field?: string } {
  let cause: string | undefined;
  let field: string | undefined;
  if (error instanceof PrMonitorIncomplete) ({ reason: cause, field } = error);
  else if (error instanceof ZodError) {
    const issue = error.issues[0];
    cause = 'schema_mismatch';
    field = issue?.path
      .map((p, i) => (typeof p === 'number' ? `[${p}]` : `${i ? '.' : ''}${String(p)}`))
      .join('');
  } else if (error instanceof SyntaxError) cause = 'json_invalid';
  return {
    ...(cause && PR_MONITOR_CAUSE_PATTERN.test(cause) ? { cause } : {}),
    ...(field && PR_MONITOR_FIELD_PATTERN.test(field) ? { field } : {}),
  };
}
