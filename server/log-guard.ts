import { createHash } from 'node:crypto';
import type { DestinationStream } from 'pino';

/** Loki rejects entries above 256 KiB; stay well below it. */
export const MAX_LOG_LINE_BYTES = 64 * 1024;
const MAX_FIELD_CHARS = 2_048;
const MAX_STACK_CHARS = 4_096;
/** Fields retained even when a capped entry must be reduced to its identity. */
const IDENTITY_FIELDS = [
  'level',
  'time',
  'pid',
  'hostname',
  'module',
  'msg',
  'code',
  'stage',
  'cause',
  'trace_id',
  'span_id',
  'sessionId',
  'collaborationId',
  'commandId',
  'messageId',
];

function clip(value: string, limit: number) {
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

function capField(key: string, value: unknown): { value: unknown; capped: boolean } {
  if (value === null || typeof value === 'number' || typeof value === 'boolean')
    return { value, capped: false };
  if (typeof value === 'string')
    return { value: clip(value, MAX_FIELD_CHARS), capped: value.length > MAX_FIELD_CHARS };
  // Preserve the cause: a serialized error keeps its identity and a bounded stack.
  if (key === 'err' && value && typeof value === 'object' && !Array.isArray(value)) {
    const err = value as Record<string, unknown>;
    const kept = Object.fromEntries(
      ['type', 'name', 'code', 'message', 'stack']
        .filter((field) => err[field] !== undefined)
        .map((field) => [
          field,
          typeof err[field] === 'string'
            ? clip(err[field], field === 'stack' ? MAX_STACK_CHARS : MAX_FIELD_CHARS)
            : err[field],
        ]),
    );
    return { value: kept, capped: true };
  }
  const serialized = JSON.stringify(value) ?? '';
  if (serialized.length <= MAX_FIELD_CHARS) return { value, capped: false };
  return {
    value: {
      truncated: true,
      bytes: Buffer.byteLength(serialized),
      ...(Array.isArray(value) ? { items: value.length } : {}),
      prefix: serialized.slice(0, 1_024),
    },
    capped: true,
  };
}

/** Reduce one serialized pino entry to at most maxBytes, keeping its identity,
 * message, code and error cause. Small entries are returned unchanged. */
export function capLogLine(line: string, maxBytes = MAX_LOG_LINE_BYTES): string {
  const originalBytes = Buffer.byteLength(line);
  if (originalBytes <= maxBytes) return line;
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    entry = undefined;
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry))
    return (
      JSON.stringify({
        level: 40,
        time: Date.now(),
        module: 'logger',
        msg: 'Oversized log line truncated',
        truncated: true,
        originalBytes,
        prefix: line.slice(0, MAX_FIELD_CHARS),
      }) + '\n'
    );
  const record = entry as Record<string, unknown>;
  const capped: Record<string, unknown> = {};
  const cappedFields: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    const result = capField(key, value);
    capped[key] = result.value;
    if (result.capped) cappedFields.push(key);
  }
  const marker = { truncated: true, originalBytes, cappedFields: cappedFields.slice(0, 50) };
  const out = JSON.stringify({ ...capped, ...marker }) + '\n';
  if (Buffer.byteLength(out) <= maxBytes) return out;
  // Too many fields: keep only identity, message and cause.
  const identity: Record<string, unknown> = {};
  for (const key of IDENTITY_FIELDS) if (capped[key] !== undefined) identity[key] = capped[key];
  if (capped.err !== undefined) identity.err = capped.err;
  return (
    JSON.stringify({
      ...identity,
      ...marker,
      omittedFields: Object.keys(record).length - Object.keys(identity).length,
    }) + '\n'
  );
}

/** Caps every entry before it reaches the file, stdout and Loki targets. */
export function boundedLogDestination(
  destination: DestinationStream,
  maxBytes = MAX_LOG_LINE_BYTES,
): DestinationStream {
  return { write: (line: string) => destination.write(capLogLine(line, maxBytes)) };
}

export interface RepeatedLogGuardOptions {
  /** Identical entries within this window are counted instead of written. */
  windowMs?: number;
  /** Bound on remembered entries; the oldest is flushed first. */
  maxKeys?: number;
  now?: () => number;
}

type Write = (extra?: Record<string, unknown>) => void;
type Entry = { until: number; suppressed: number; write: Write };

/**
 * Rate-limits identical warnings/errors. The first occurrence is always written
 * immediately with its full context (including the cause). Further identical
 * entries within the window are counted; when the window closes, one entry with
 * the latest context and `repeatedCount` is written and a new window opens.
 * A window without repeats closes silently.
 */
export class RepeatedLogGuard {
  private readonly entries = new Map<string, Entry>();
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(options: RepeatedLogGuardOptions = {}) {
    this.windowMs = Math.max(1, options.windowMs ?? 60_000);
    this.maxKeys = Math.max(1, options.maxKeys ?? 1_000);
    this.now = options.now ?? Date.now;
  }

  get size() {
    return this.entries.size;
  }

  log(key: string | undefined, write: Write) {
    const now = this.now();
    this.sweep(now);
    if (key === undefined) return write();
    const entry = this.entries.get(key);
    if (entry) {
      entry.suppressed++;
      entry.write = write;
      return;
    }
    write();
    this.entries.set(key, { until: now + this.windowMs, suppressed: 0, write });
    while (this.entries.size > this.maxKeys) {
      const [oldest, evicted] = this.entries.entries().next().value!;
      this.entries.delete(oldest);
      this.report(evicted);
    }
  }

  /** Close expired windows. Windows have equal length, so Map order is expiry order. */
  sweep(now = this.now()) {
    for (const [key, entry] of this.entries) {
      if (now < entry.until) break;
      this.entries.delete(key);
      if (entry.suppressed) {
        this.report(entry);
        this.entries.set(key, { until: now + this.windowMs, suppressed: 0, write: entry.write });
      }
    }
  }

  private report(entry: Entry) {
    if (entry.suppressed)
      entry.write({ repeatedCount: entry.suppressed, repeatWindowMs: this.windowMs });
  }
}

/** Stable identity of one entry; undefined when the context cannot be keyed. */
export function repeatedLogKey(
  module: string,
  level: string,
  message: string,
  ctx: Record<string, unknown> | undefined,
): string | undefined {
  try {
    const context = JSON.stringify(ctx ?? {}, (_key, value: unknown) =>
      value instanceof Error
        ? {
            name: value.name,
            message: value.message,
            code: (value as { code?: unknown }).code,
            stack: value.stack,
          }
        : typeof value === 'bigint'
          ? value.toString()
          : value,
    );
    return createHash('sha256')
      .update(JSON.stringify([module, level, message, context]))
      .digest('hex');
  } catch {
    return undefined;
  }
}
