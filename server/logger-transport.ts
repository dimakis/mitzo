import { write as writeDescriptor } from 'node:fs';
import type { DestinationStream } from 'pino';

interface LogTransport extends DestinationStream {
  on(event: 'error', listener: (error: unknown) => void): unknown;
  end?(): unknown;
}
type FallbackWrite = (
  line: string,
  done: (error?: Error | null, bytesWritten?: number) => void,
) => void;
export interface ReopenOptions {
  /** First delay before reopening a failed transport; doubles per failed attempt. */
  reopenDelayMs?: number;
  maxReopenDelayMs?: number;
  now?: () => number;
}
const MAX_FALLBACK_BYTES = 64 * 1024;
const DEFAULT_REOPEN_DELAY_MS = 30_000;
const DEFAULT_MAX_REOPEN_DELAY_MS = 5 * 60_000;

function errorCode(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'TRANSPORT_ERROR';
}

/** Operational logs must not terminate active sessions if a worker/disk fails.
 * Keep fallback buffering bounded even when stderr shares the failed filesystem.
 * Given a transport factory, a failed transport (for example ENOSPC from the
 * file worker) is replaced on a later write after an exponential backoff, and
 * both the failure and the recovery are reported. Without a factory the
 * destination stays on the fallback. This is not used for durable permission or
 * execution audit records.
 */
export function resilientLogDestination(
  source: LogTransport | (() => LogTransport),
  fallback: FallbackWrite = (line, done) => {
    writeDescriptor(2, line, (error, bytesWritten) => done(error, bytesWritten));
  },
  options: ReopenOptions = {},
): DestinationStream {
  const factory = typeof source === 'function' ? source : undefined;
  const now = options.now ?? Date.now;
  const baseDelay = Math.max(1, options.reopenDelayMs ?? DEFAULT_REOPEN_DELAY_MS);
  const maxDelay = Math.max(baseDelay, options.maxReopenDelayMs ?? DEFAULT_MAX_REOPEN_DELAY_MS);
  let transport: LogTransport;
  let failed = false;
  let failure: { code: string; at: number } | undefined;
  let reopenAt = 0;
  let reopenAttempts = 0;
  let healthyAfter = 0;
  let writing = false;
  let pending = '';
  let dropped = 0;
  let failedWrites = 0;
  let lostBytes = 0;
  let partialPrefix = false;
  const add = (value: number, increment: number) =>
    Math.min(Number.MAX_SAFE_INTEGER, value + increment);

  function flush() {
    if (writing || (!pending && !dropped && !failedWrites)) return;
    const previousLoss = { dropped, failedWrites, lostBytes };
    const loss =
      dropped || failedWrites
        ? JSON.stringify({
            level: 40,
            module: 'logger',
            msg: 'Operational log fallback loss',
            dropped,
            failedWrites,
            lostBytes,
          }) + '\n'
        : '';
    const previousPrefix = partialPrefix;
    const chunk = (partialPrefix ? '\n' : '') + loss + pending;
    partialPrefix = false;
    pending = '';
    dropped = 0;
    failedWrites = 0;
    lostBytes = 0;
    writing = true;
    let completed = false;
    const done = (error?: Error | null, bytesWritten?: number) => {
      if (completed) return;
      completed = true;
      writing = false;
      const length = Buffer.byteLength(chunk);
      const written =
        bytesWritten === undefined && !error
          ? length
          : Math.max(0, Math.min(length, bytesWritten ?? 0));
      if (error || written < length) {
        partialPrefix = written === 0 ? previousPrefix : written < length;
        dropped = add(dropped, previousLoss.dropped);
        failedWrites = add(failedWrites, previousLoss.failedWrites + 1);
        lostBytes = add(lostBytes, previousLoss.lostBytes + length - written);
        // Retry only on a subsequent log, not recursively against a full disk.
        return;
      }
      flush();
    };
    try {
      fallback(chunk, done);
    } catch {
      done(new Error('Fallback write failed'));
    }
  }

  function enqueue(line: string) {
    if (Buffer.byteLength(pending) + Buffer.byteLength(line) <= MAX_FALLBACK_BYTES) pending += line;
    else {
      dropped = add(dropped, 1);
      lostBytes = add(lostBytes, Buffer.byteLength(line));
    }
    flush();
  }

  function scheduleReopen() {
    const delay = Math.min(maxDelay, baseDelay * 2 ** Math.min(reopenAttempts, 30));
    reopenAt = now() + delay;
    return delay;
  }

  function fail(owner: LogTransport, error: unknown) {
    // A retired transport can still emit late errors; only the current one counts.
    if (failed || owner !== transport) return;
    failed = true;
    const code = errorCode(error);
    failure = { code, at: now() };
    const reopenInMs = factory ? scheduleReopen() : undefined;
    enqueue(
      JSON.stringify({
        level: 50,
        module: 'logger',
        msg: 'Operational log transport failed; using bounded stderr fallback',
        code,
        ...(reopenInMs !== undefined ? { reopenInMs } : {}),
      }) + '\n',
    );
  }

  function attach(next: LogTransport) {
    transport = next;
    next.on('error', (error) => fail(next, error));
  }

  function reopen() {
    if (!factory || !failure || now() < reopenAt) return;
    reopenAttempts++;
    let next: LogTransport;
    try {
      next = factory();
    } catch (error) {
      const retryInMs = scheduleReopen();
      enqueue(
        JSON.stringify({
          level: 50,
          module: 'logger',
          msg: 'Operational log transport reopen failed',
          code: errorCode(error),
          reopenAttempt: reopenAttempts,
          retryInMs,
        }) + '\n',
      );
      return;
    }
    const previous = transport;
    let cleanup: 'ended' | 'failed' | 'unsupported' = 'unsupported';
    try {
      if (previous.end) {
        previous.end();
        cleanup = 'ended';
      }
    } catch {
      // The failed worker is already unusable; its close error must not mask recovery.
      cleanup = 'failed';
    }
    const report =
      JSON.stringify({
        level: 40,
        module: 'logger',
        msg: 'Operational log transport reopened',
        code: failure.code,
        failedForMs: Math.max(0, now() - failure.at),
        reopenAttempt: reopenAttempts,
        previousTransportCleanup: cleanup,
      }) + '\n';
    failure = undefined;
    // A worker reports write errors asynchronously, after the factory returned.
    // Keep the attempt count until it has stayed healthy for one base delay, so
    // a still-full disk keeps backing off instead of churning workers.
    healthyAfter = now() + baseDelay;
    failed = false;
    attach(next);
    enqueue(report);
    write(report);
  }

  function write(line: string) {
    if (failed) reopen();
    else if (reopenAttempts && now() >= healthyAfter) reopenAttempts = 0;
    if (!failed) {
      try {
        transport.write(line);
        return;
      } catch (error) {
        fail(transport, error);
      }
    }
    enqueue(line);
  }

  attach(factory ? factory() : (source as LogTransport));
  return { write };
}
