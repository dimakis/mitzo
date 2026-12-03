import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import pino from 'pino';
import {
  boundedLogDestination,
  capLogLine,
  MAX_LOG_LINE_BYTES,
  RepeatedLogGuard,
  repeatedLogKey,
} from '../log-guard.js';
import { _buildLogger, _wrapLogger } from '../logger.js';
import { summarizeWorkspaceLifecycleInventory } from '../workspace-lifecycle.js';

let dir: string;
let level: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'log-guard-'));
  level = process.env.LOG_LEVEL;
  process.env.LOG_LEVEL = 'info';
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (level === undefined) delete process.env.LOG_LEVEL;
  else process.env.LOG_LEVEL = level;
});

function fileLogger(module: string, guard: RepeatedLogGuard) {
  const file = join(dir, 'server.log');
  const root = _buildLogger(pino.destination({ dest: file, sync: true }));
  const lines = () =>
    readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { log: _wrapLogger(module, root.child({ module }), guard), lines };
}

const projection = {
  code: 'snapshot_changed',
  stage: 'reply_projection',
  collaborationId: 'a1b877f1-bec5-4075-9ff6-ad63569a47f7',
  sessionId: 'df74e080-d8cf-85d6-9710-5fd87ea58894',
  messageId: 'msg_011ChdE2oaBWqRYivCvUo9y3',
};

describe('RepeatedLogGuard', () => {
  it('bounds a 40-per-second identical warning flood to one line per window with a count', () => {
    const clock = { now: 0 };
    const guard = new RepeatedLogGuard({ windowMs: 60_000, now: () => clock.now });
    const { log, lines } = fileLogger('collaboration-messaging', guard);
    // Ten minutes at the production rate: 24,000 identical warnings.
    for (let i = 0; i < 24_000; i++) {
      log.warn('Could not project finalized collaboration reply', projection);
      clock.now += 25;
    }
    guard.sweep(clock.now + 60_000);
    const written = lines();
    expect(written.length).toBeLessThanOrEqual(12);
    // The first occurrence is written immediately and in full.
    expect(written[0]).toMatchObject({
      msg: 'Could not project finalized collaboration reply',
      ...projection,
    });
    expect(written[0]).not.toHaveProperty('repeatedCount');
    // Every suppressed occurrence is accounted for.
    const counted = written.reduce((sum, line) => sum + Number(line.repeatedCount ?? 0), 0);
    expect(counted + 1).toBe(24_000);
    expect(written.slice(1).every((line) => line.code === 'snapshot_changed')).toBe(true);
  });

  it('keeps distinct causes and contexts separate and never suppresses info', () => {
    const guard = new RepeatedLogGuard({ now: () => 0 });
    const { log, lines } = fileLogger('m', guard);
    log.warn('failed', { code: 'a' });
    log.warn('failed', { code: 'b' });
    // Same site and message (as in a retry loop) is one identity; another cause is not.
    for (const message of ['first cause', 'second cause', 'second cause'])
      log.error('failed', { err: new Error(message) });
    for (let i = 0; i < 3; i++) log.info('progress');
    const written = lines();
    expect(written.map((line) => line.code ?? (line.err as { message?: string })?.message)).toEqual(
      ['a', 'b', 'first cause', 'second cause', undefined, undefined, undefined],
    );
  });

  it('closes a quiet window silently and reports counts for evicted entries', () => {
    const clock = { now: 0 };
    const writes: Array<Record<string, unknown> | undefined> = [];
    const guard = new RepeatedLogGuard({ windowMs: 1_000, maxKeys: 2, now: () => clock.now });
    const write = (extra?: Record<string, unknown>) => writes.push(extra);
    guard.log('one', write);
    clock.now = 2_000;
    guard.sweep();
    expect(guard.size).toBe(0);
    guard.log('a', write);
    guard.log('a', write);
    guard.log('b', write);
    guard.log('c', write);
    // 'c' is written first; evicting 'a' then reports its suppressed repeat.
    expect(writes).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      { repeatedCount: 1, repeatWindowMs: 1_000 },
    ]);
    expect(guard.size).toBe(2);
  });

  it('pins a repeat summary to the trace of the suppressed occurrence', async () => {
    const { trace } = await import('@opentelemetry/api');
    const { NodeTracerProvider } = await import('@opentelemetry/sdk-trace-node');
    const provider = new NodeTracerProvider();
    provider.register();
    const clock = { now: 0 };
    const guard = new RepeatedLogGuard({ windowMs: 1_000, now: () => clock.now });
    const { log, lines } = fileLogger('traced', guard);
    const tracer = trace.getTracer('test');
    const span = (name: string, run: () => void) =>
      tracer.startActiveSpan(name, (active) => {
        run();
        active.end();
        return active.spanContext();
      });
    span('first', () => log.warn('repeated', { code: 'x' }));
    const suppressed = span('suppressed', () => log.warn('repeated', { code: 'x' }));
    clock.now = 2_000;
    // Another request's warning closes the window inside its own span.
    span('unrelated', () => log.warn('other'));
    const summary = lines().find((line) => line.repeatedCount === 1);
    expect(summary).toMatchObject({
      msg: 'repeated',
      trace_id: suppressed.traceId,
      span_id: suppressed.spanId,
    });
    // A timer sweep outside any span still carries the suppressed trace.
    log.warn('repeated', { code: 'x' });
    clock.now = 4_000;
    guard.sweep();
    expect(lines().at(-1)).toMatchObject({ repeatedCount: 1 });
    expect(lines().at(-1)).not.toHaveProperty('trace_id');
    await provider.shutdown();
  });

  it('does not key contexts that cannot be serialized', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(repeatedLogKey('m', 'warn', 'x', circular)).toBeUndefined();
    expect(repeatedLogKey('m', 'warn', 'x', { n: 1n })).toEqual(expect.any(String));
  });
});

describe('capLogLine', () => {
  it('leaves ordinary entries unchanged', () => {
    const line = JSON.stringify({ level: 30, msg: 'small' }) + '\n';
    expect(capLogLine(line)).toBe(line);
  });

  it('caps an oversized inventory entry below the Loki limit, keeping identity and cause', () => {
    const entries = Array.from({ length: 2_000 }, (_, i) => ({
      directory: `/Users/example/.claude/worktrees/repo-${i}-${'x'.repeat(120)}`,
      disposition: 'protected',
      reasons: ['resume-history-reference'],
    }));
    const line =
      JSON.stringify({
        level: 30,
        time: 1,
        module: 'server',
        msg: 'workspace lifecycle inventory',
        entries,
        err: { type: 'Error', message: 'cause', stack: 'Error: cause\n'.repeat(2_000) },
      }) + '\n';
    expect(Buffer.byteLength(line)).toBeGreaterThan(256 * 1024);
    const capped = capLogLine(line);
    expect(Buffer.byteLength(capped)).toBeLessThanOrEqual(MAX_LOG_LINE_BYTES);
    expect(capped.endsWith('\n')).toBe(true);
    const entry = JSON.parse(capped);
    expect(entry).toMatchObject({
      level: 30,
      module: 'server',
      msg: 'workspace lifecycle inventory',
      truncated: true,
      originalBytes: Buffer.byteLength(line),
      entries: { truncated: true, items: 2_000 },
      err: { type: 'Error', message: 'cause' },
    });
  });

  it('reduces entries with many large fields to their identity', () => {
    const record: Record<string, unknown> = { level: 50, msg: 'wide', code: 'kept' };
    for (let i = 0; i < 200; i++) record[`f${i}`] = 'y'.repeat(5_000);
    const capped = JSON.parse(capLogLine(JSON.stringify(record) + '\n', 16 * 1024));
    expect(capped).toMatchObject({ level: 50, msg: 'wide', code: 'kept', truncated: true });
    expect(capped.omittedFields).toBe(200);
  });

  it('caps non-JSON lines and applies through the destination', () => {
    const written: string[] = [];
    const destination = boundedLogDestination(
      { write: (line: string) => written.push(line) },
      1_024,
    );
    destination.write('z'.repeat(10_000));
    destination.write('{"msg":"ok"}\n');
    expect(JSON.parse(written[0])).toMatchObject({ truncated: true, originalBytes: 10_000 });
    expect(written[1]).toBe('{"msg":"ok"}\n');
  });
});

it('summarizes a large workspace inventory into a bounded entry', () => {
  const summary = summarizeWorkspaceLifecycleInventory({
    entries: Array.from({ length: 3_000 }, (_, i) => ({
      directory: `/w/${i}`,
      disposition: i % 3 ? 'protected' : 'archive-required',
      reasons: ['ownership-unproven'],
    })),
    truncated: true,
    diagnostics: Array.from({ length: 50 }, (_, i) => ({ directory: `/d/${i}`, reason: 'x' })),
  });
  expect(summary).toMatchObject({
    entryCount: 3_000,
    truncated: true,
    dispositions: { protected: 2_000, 'archive-required': 1_000 },
    reasons: { 'ownership-unproven': 3_000 },
    diagnosticCount: 50,
  });
  expect(summary.actionable).toHaveLength(10);
  expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThan(4_096);
});
