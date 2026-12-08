import { join } from 'path';
import pino from 'pino';
import type { DestinationStream, LoggerOptions, TransportTargetOptions } from 'pino';
import { trace, context } from '@opentelemetry/api';
import { resilientLogDestination } from './logger-transport.js';
import { boundedLogDestination, RepeatedLogGuard, repeatedLogKey } from './log-guard.js';

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const VALID_LEVELS: Record<string, boolean> = { debug: true, info: true, warn: true, error: true };

function resolveLevel(): LogLevel {
  const env = process.env.LOG_LEVEL;
  return env && VALID_LEVELS[env] ? (env as LogLevel) : 'info';
}

function otelMixin(): Record<string, unknown> {
  const span = trace.getSpan(context.active());
  if (!span) return {};
  const ctx = span.spanContext();
  return { trace_id: ctx.traceId, span_id: ctx.spanId };
}

import { createRequire } from 'module';
const require = createRequire(import.meta.url);

function isPinoPrettyAvailable(): boolean {
  try {
    require.resolve('pino-pretty');
    return true;
  } catch {
    return false;
  }
}

function buildProductionDestination(level: LogLevel): DestinationStream {
  const logDir = join(process.cwd(), 'logs');
  const logFile = process.env.LOG_FILE_PATH ?? join(logDir, 'server.log');

  const usePretty = process.env.NODE_ENV === 'development' && isPinoPrettyAvailable();

  const targets: TransportTargetOptions[] = [
    {
      target: 'pino-roll',
      options: {
        file: logFile,
        frequency: 'daily',
        mkdir: true,
        dateFormat: 'yyyy-MM-dd',
      },
      level,
    },
    {
      target: usePretty ? 'pino-pretty' : 'pino/file',
      options: usePretty ? { colorize: true } : { destination: 1 },
      level,
    },
  ];

  // pino-loki's `host` option is the base URL (e.g. http://localhost:3200);
  // the library appends /loki/api/v1/push internally.
  const lokiHost = process.env.LOKI_HOST;
  if (lokiHost) {
    targets.push({
      target: 'pino-loki',
      options: {
        host: lokiHost,
        labels: { app: 'mitzo' },
        propsToLabels: ['module'],
        batching: true,
        interval: 5,
        // Remote delivery failure must remain visible in the host stderr log.
        silenceErrors: false,
      },
      level,
    });
  }

  // A factory lets the destination replace a worker that failed on a write
  // error such as ENOSPC instead of staying on the stderr fallback forever.
  // Cap each entry before it reaches any target; Loki refuses entries over 256 KiB.
  return boundedLogDestination(resilientLogDestination(() => pino.transport({ targets })));
}

/**
 * Build a Pino root logger. Exported for testing — production code uses the
 * module-level `rootLogger` singleton.
 */
export function _buildLogger(dest?: DestinationStream) {
  const level = resolveLevel();
  const opts: LoggerOptions = {
    level,
    mixin: otelMixin,
    serializers: { err: pino.stdSerializers.err },
  };

  if (dest) return pino(opts, dest);

  if (process.env.LOGGER_SYNC === '1' && process.env.LOG_FILE_PATH) {
    return pino(
      opts,
      pino.destination({ dest: process.env.LOG_FILE_PATH, sync: true, mkdir: true }),
    );
  }

  return pino(opts, buildProductionDestination(level));
}

let rootLogger: pino.Logger | null = null;

function getRootLogger(): pino.Logger {
  if (!rootLogger) {
    rootLogger = _buildLogger();
  }
  return rootLogger;
}

export interface Logger {
  debug: (message: string, ctx?: Record<string, unknown>) => void;
  info: (message: string, ctx?: Record<string, unknown>) => void;
  warn: (message: string, ctx?: Record<string, unknown>) => void;
  error: (message: string, ctx?: Record<string, unknown>) => void;
}

/** Shared across modules so one flood cannot evade the bound by module. */
let repeatGuard: RepeatedLogGuard | null = null;

function getRepeatGuard(): RepeatedLogGuard {
  if (!repeatGuard) {
    const guard = new RepeatedLogGuard();
    repeatGuard = guard;
    // Report counts for repeats that stopped, without keeping the process alive.
    setInterval(() => guard.sweep(), 15_000).unref();
  }
  return repeatGuard;
}

type Child = Pick<pino.Logger, 'debug' | 'info' | 'warn' | 'error'>;

/**
 * Wrap a pino child. Identical warnings/errors are rate-limited: the first is
 * always written with its full context; later repeats within the window are
 * reported as one entry carrying `repeatedCount`. Exported for testing.
 */
export function _wrapLogger(module: string, child: Child, guard: RepeatedLogGuard): Logger {
  const guarded = (level: 'warn' | 'error') => (message: string, ctx?: Record<string, unknown>) => {
    // A repeat summary is written later, from another request or a timer. Pin
    // it to the trace of the latest suppressed occurrence (log fields override
    // the mixin; undefined clears an unrelated active span).
    const { trace_id, span_id } = otelMixin();
    return guard.log(repeatedLogKey(module, level, message, ctx), (extra) =>
      child[level](extra ? { ...ctx, trace_id, span_id, ...extra } : (ctx ?? {}), message),
    );
  };
  return {
    debug: (message: string, ctx?: Record<string, unknown>) => child.debug(ctx ?? {}, message),
    info: (message: string, ctx?: Record<string, unknown>) => child.info(ctx ?? {}, message),
    warn: guarded('warn'),
    error: guarded('error'),
  };
}

export function createLogger(module: string): Logger {
  return _wrapLogger(module, getRootLogger().child({ module }), getRepeatGuard());
}
