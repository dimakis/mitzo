/** Structural description of one rejected field. Never contains response values. */
export interface ResponseValidationIssue {
  code: string;
  /** Dot-joined field path; '' for the response root. */
  path: string;
  /** Unknown field names, for `unrecognized_keys` only. */
  keys?: string[];
}

const MAX_ISSUES = 10;
const MAX_KEYS = 10;
const MAX_TEXT = 120;

/**
 * A successful server response this client could not read. Usually the server
 * and app were built from different releases; the original ZodError is kept as
 * `cause` for local debugging but is never shown to the user.
 */
export class ResponseValidationError extends Error {
  override readonly name = 'ResponseValidationError';
  constructor(
    readonly route: string,
    readonly issues: ResponseValidationIssue[],
    options: { cause: unknown },
  ) {
    super(
      'Mitzo couldn’t read the server’s response. The app may be out of date: reload it, or install the current app build.',
      options,
    );
  }
}

type Listener = (error: ResponseValidationError) => void;
const listeners = new Set<Listener>();

/** Observe every response validation failure (e.g. to report a diagnostic). */
export function onResponseValidationFailure(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function isZodError(error: unknown): error is Error & { issues: unknown[] } {
  return (
    error instanceof Error &&
    error.name === 'ZodError' &&
    Array.isArray((error as { issues?: unknown }).issues)
  );
}

const text = (value: unknown) => String(value).slice(0, MAX_TEXT);
const isUnknownKeys = (issue: unknown) =>
  (issue as { code?: unknown } | null)?.code === 'unrecognized_keys';

function describe(issue: unknown): ResponseValidationIssue {
  const { code, path, keys } = issue as { code?: unknown; path?: unknown; keys?: unknown };
  return {
    code: text(code ?? 'unknown'),
    path: Array.isArray(path) ? text(path.map(String).join('.')) : '',
    ...(code === 'unrecognized_keys' && Array.isArray(keys)
      ? { keys: keys.slice(0, MAX_KEYS).map(text) }
      : {}),
  };
}

/** Parse a server response; schema failures become a reported ResponseValidationError. */
export function parseServerResponse<T>(
  schema: { parse(raw: unknown): T },
  raw: unknown,
  url: string,
): T {
  try {
    return schema.parse(raw);
  } catch (error) {
    if (!isZodError(error)) throw error;
    const failure = new ResponseValidationError(
      url.split('?')[0],
      // Unknown fields best identify release skew, so they survive the bound.
      [...error.issues]
        .sort((a, b) => Number(isUnknownKeys(b)) - Number(isUnknownKeys(a)))
        .slice(0, MAX_ISSUES)
        .map(describe),
      { cause: error },
    );
    for (const listener of listeners) {
      try {
        listener(failure);
      } catch (cause) {
        // A reporting failure must not replace the validation failure being reported.
        console.warn('[mitzo] Response validation listener failed', {
          code: 'response_validation_listener_failed',
          route: failure.route,
          exceptionType: cause instanceof Error ? cause.name : typeof cause,
        });
      }
    }
    throw failure;
  }
}
