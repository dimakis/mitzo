import type { Logger } from './logger.js';

const MAX_MESSAGE = 500;
const MAX_STACK = 4_000;

/**
 * Sanitised record of a fatal process error. Node wraps a non-Error rejection
 * in ERR_UNHANDLED_REJECTION whose message inspects the rejected value, so that
 * message is omitted along with any non-Error thrown value.
 */
export function fatalErrorDiagnostic(error: unknown, origin: string): Record<string, unknown> {
  const stage = origin === 'unhandledRejection' ? 'unhandled_rejection' : 'uncaught_exception';
  if (!(error instanceof Error)) {
    return { stage, code: 'NON_ERROR_THROWN', reasonType: typeof error };
  }
  const code = (error as { code?: unknown }).code;
  if (code === 'ERR_UNHANDLED_REJECTION') return { stage, code, name: error.name };
  return {
    stage,
    code: typeof code === 'string' ? code : 'UNCODED',
    name: error.name,
    error: error.message.slice(0, MAX_MESSAGE),
    stack: error.stack?.slice(0, MAX_STACK),
  };
}

/**
 * Log fatal unhandled rejections and uncaught exceptions. This uses Node's
 * observe-only `uncaughtExceptionMonitor` hook: an `unhandledRejection`
 * listener would mark the rejection handled and keep a failed server running,
 * whereas the monitor leaves Node's existing crash and exit code unchanged.
 */
export function installFatalErrorDiagnostics(
  proc: Pick<NodeJS.Process, 'on'>,
  log: Pick<Logger, 'error'>,
): void {
  proc.on('uncaughtExceptionMonitor', (error, origin) => {
    log.error('fatal process error', fatalErrorDiagnostic(error, origin));
  });
}
