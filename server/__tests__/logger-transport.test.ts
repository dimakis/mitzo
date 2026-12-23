import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { resilientLogDestination } from '../logger-transport.js';
import pino from 'pino';
import { fileURLToPath } from 'node:url';

function setup() {
  const transport = Object.assign(new EventEmitter(), { write: vi.fn() });
  const fallback = vi.fn((_line: string, done: () => void) => done());
  return { transport, fallback, dest: resilientLogDestination(transport, fallback) };
}

describe('operational logging transport failure', () => {
  it.each([false, true])(
    'separates a recovery loss record from a partially written JSON prefix (%s)',
    (failedSeparator) => {
      const transport = Object.assign(new EventEmitter(), { write: vi.fn() });
      let output = '';
      const fallback = vi.fn(
        (line: string, done: (error?: Error | null, bytesWritten?: number) => void) => {
          if (!output) {
            output = line.slice(0, 2);
            done(null, 2);
          } else if (failedSeparator && fallback.mock.calls.length === 2) {
            done(new Error('stderr unavailable'), 0);
          } else {
            output += line;
            done(null, Buffer.byteLength(line));
          }
        },
      );
      const dest = resilientLogDestination(transport, fallback);
      transport.emit('error', new Error('worker failed'));
      dest.write('{"msg":"recovered"}\n');
      if (failedSeparator) dest.write('{"msg":"recovered"}\n');
      expect(JSON.parse(output.split('\n')[1])).toMatchObject({
        module: 'logger',
        failedWrites: failedSeparator ? 2 : 1,
      });
      expect(JSON.parse(output.split('\n')[2])).toEqual({ msg: 'recovered' });
    },
  );

  it.each(['error', 'partial', 'throw'])(
    'reports %s fallback loss after recovery without recursively retrying',
    (mode) => {
      const transport = Object.assign(new EventEmitter(), { write: vi.fn() });
      const fallback = vi.fn(
        (_line: string, done: (error?: Error | null, bytesWritten?: number) => void) => done(),
      );
      fallback.mockImplementationOnce((line, done) => {
        if (mode === 'throw') throw new Error('private stderr path');
        done(
          mode === 'error' ? new Error('private stderr path') : null,
          mode === 'partial' ? 2 : 0,
        );
      });
      const dest = resilientLogDestination(transport, fallback);
      expect(() => transport.emit('error', new Error('worker failed'))).not.toThrow();
      expect(fallback).toHaveBeenCalledOnce();
      dest.write('{"msg":"recovered"}\n');
      expect(fallback).toHaveBeenCalledTimes(2);
      const summary = JSON.parse(fallback.mock.calls[1][0].trimStart().split('\n')[0]);
      expect(summary).toMatchObject({ module: 'logger', failedWrites: 1 });
      expect(summary.lostBytes).toBeGreaterThan(0);
      expect(fallback.mock.calls[1][0]).toContain('recovered');
      expect(fallback.mock.calls[1][0]).not.toContain('private stderr path');
    },
  );

  it('contains an actual Pino worker destination failure and continues logging', async () => {
    const transport = pino.transport({
      target: fileURLToPath(new URL('./fixtures/failing-log-transport.cjs', import.meta.url)),
    });
    const lines: string[] = [];
    const destination = resilientLogDestination(transport, (line, done) => {
      lines.push(line);
      done();
    });
    const logger = pino({}, destination);
    const failed = new Promise<Error>((resolve) => transport.once('error', resolve));
    logger.info('trigger isolated worker failure');
    expect((await failed).message).toContain('private fixture path');
    logger.info('still responsive');
    expect(lines.join('')).toContain('still responsive');
    expect(lines.join('')).toContain('Operational log transport failed');
    expect(lines.join('')).not.toContain('private fixture path');
  });

  it('does not let disk-full transport errors terminate request processing', () => {
    const { transport, fallback, dest } = setup();
    dest.write('{"msg":"before"}\n');
    expect(transport.write).toHaveBeenCalledOnce();
    expect(() =>
      transport.emit('error', Object.assign(new Error('private path'), { code: 'ENOSPC' })),
    ).not.toThrow();
    dest.write('{"msg":"after"}\n');
    expect(transport.write).toHaveBeenCalledOnce();
    expect(fallback.mock.calls.map(([line]) => line).join('')).toContain('after');
    expect(fallback.mock.calls[0][0]).toContain('ENOSPC');
    expect(fallback.mock.calls[0][0]).not.toContain('private path');
  });
  it('handles a synchronous write failure and preserves that log on fallback', () => {
    const { transport, fallback, dest } = setup();
    transport.write.mockImplementationOnce(() => {
      throw new Error('stream destroyed');
    });
    expect(() => dest.write('{"msg":"request finished"}\n')).not.toThrow();
    expect(fallback.mock.calls.map(([line]) => line).join('')).toContain('request finished');
  });
  it('bounds fallback writes when stderr is also stalled', () => {
    const transport = Object.assign(new EventEmitter(), { write: vi.fn() });
    let complete!: () => void;
    const fallback = vi.fn((_line: string, done: () => void) => {
      complete = done;
    });
    const dest = resilientLogDestination(transport, fallback);
    transport.emit('error', new Error('failed'));
    for (let n = 0; n < 10000; n++) dest.write('a'.repeat(1024));
    expect(fallback).toHaveBeenCalledOnce();
    complete();
    dest.write('{"msg":"writable again"}\n');
    expect(fallback).toHaveBeenCalledTimes(2);
  });
  it('never recursively fails when fallback itself throws', () => {
    const transport = Object.assign(new EventEmitter(), { write: vi.fn() });
    const dest = resilientLogDestination(transport, () => {
      throw new Error('stderr full');
    });
    expect(() => transport.emit('error', new Error('full'))).not.toThrow();
    expect(() => dest.write('{}\n')).not.toThrow();
  });
});

describe('operational logging transport reopen', () => {
  function reopenable() {
    const created: Array<EventEmitter & { write: ReturnType<typeof vi.fn>; end: () => void }> = [];
    const factory = vi.fn(() => {
      const transport = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
      created.push(transport);
      return transport;
    });
    const fallback = vi.fn((_line: string, done: () => void) => done());
    let now = 1_000;
    const dest = resilientLogDestination(factory, fallback, {
      reopenDelayMs: 1_000,
      maxReopenDelayMs: 4_000,
      now: () => now,
    });
    return { created, factory, fallback, dest, advance: (ms: number) => (now += ms) };
  }

  it('reopens the transport after ENOSPC once the backoff elapses and reports recovery', () => {
    const { created, factory, fallback, dest, advance } = reopenable();
    expect(factory).toHaveBeenCalledOnce();
    created[0].emit('error', Object.assign(new Error('private path'), { code: 'ENOSPC' }));
    dest.write('{"msg":"during outage"}\n');
    expect(factory).toHaveBeenCalledOnce();
    advance(1_000);
    dest.write('{"msg":"after space returned"}\n');
    expect(factory).toHaveBeenCalledTimes(2);
    expect(created[0].end).toHaveBeenCalled();
    const reopened = created[1].write.mock.calls.map(([line]) => line).join('');
    expect(reopened).toContain('after space returned');
    const report = JSON.parse(reopened.split('\n')[0]);
    expect(report).toMatchObject({
      module: 'logger',
      msg: 'Operational log transport reopened',
      code: 'ENOSPC',
      failedForMs: 1_000,
      reopenAttempt: 1,
    });
    // The recovery is also reported on stderr so the host log shows both edges.
    expect(fallback.mock.calls.map(([line]) => line).join('')).toContain(
      'Operational log transport reopened',
    );
    expect(reopened).not.toContain('private path');
  });

  it('backs off exponentially while reopening keeps failing and never throws', () => {
    const { created, factory, dest, advance } = reopenable();
    created[0].emit('error', Object.assign(new Error('full'), { code: 'ENOSPC' }));
    factory.mockImplementation(() => {
      throw Object.assign(new Error('still full'), { code: 'ENOSPC' });
    });
    advance(1_000);
    expect(() => dest.write('{"n":1}\n')).not.toThrow();
    expect(factory).toHaveBeenCalledTimes(2);
    advance(1_000);
    dest.write('{"n":2}\n');
    expect(factory).toHaveBeenCalledTimes(2);
    advance(1_000);
    dest.write('{"n":3}\n');
    expect(factory).toHaveBeenCalledTimes(3);
  });

  it('replaces an actual failed Pino worker with a fresh file worker', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mitzo-logger-reopen-'));
    try {
      const file = join(directory, 'server.log');
      const workers = [
        pino.transport({
          target: fileURLToPath(new URL('./fixtures/failing-log-transport.cjs', import.meta.url)),
        }),
        pino.transport({ target: 'pino/file', options: { destination: file, mkdir: true } }),
      ];
      let now = 0;
      const stderr: string[] = [];
      const destination = resilientLogDestination(
        () => workers.shift()!,
        (line, done) => {
          stderr.push(line);
          done();
        },
        { reopenDelayMs: 10, now: () => now },
      );
      const logger = pino({}, destination);
      logger.info('trigger isolated worker failure');
      await vi.waitFor(() => expect(stderr.join('')).toContain('Operational log transport failed'));
      expect(workers).toHaveLength(1);
      now += 10;
      logger.info('written after reopen');
      await vi.waitFor(async () => {
        const text = await readFile(file, 'utf8').catch(() => '');
        expect(text).toContain('Operational log transport reopened');
        expect(text).toContain('written after reopen');
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps backing off while each reopened worker fails asynchronously', () => {
    const { created, factory, dest, advance } = reopenable();
    const enospc = () => Object.assign(new Error('full'), { code: 'ENOSPC' });
    created[0].emit('error', enospc());
    advance(1_000);
    dest.write('{"n":1}\n');
    expect(factory).toHaveBeenCalledTimes(2);
    // Like a pino worker: the factory returned, then the write failed later.
    created[1].emit('error', enospc());
    advance(1_000);
    dest.write('{"n":2}\n');
    expect(factory).toHaveBeenCalledTimes(2);
    advance(1_000);
    dest.write('{"n":3}\n');
    expect(factory).toHaveBeenCalledTimes(3);
    created[2].emit('error', enospc());
    advance(2_000);
    dest.write('{"n":4}\n');
    expect(factory).toHaveBeenCalledTimes(3);
    advance(2_000);
    dest.write('{"n":5}\n');
    expect(factory).toHaveBeenCalledTimes(4);
  });

  it('resets the backoff once a reopened worker stays healthy', () => {
    const { created, factory, dest, advance } = reopenable();
    created[0].emit('error', new Error('first'));
    advance(1_000);
    dest.write('{"n":1}\n');
    advance(1_000);
    dest.write('{"n":2}\n');
    created[1].emit('error', new Error('later, unrelated'));
    advance(1_000);
    dest.write('{"n":3}\n');
    expect(factory).toHaveBeenCalledTimes(3);
  });

  it('fails over again when a reopened transport errors and ignores stale transport errors', () => {
    const { created, factory, fallback, dest, advance } = reopenable();
    created[0].emit('error', new Error('first'));
    advance(1_000);
    dest.write('{"msg":"reopened"}\n');
    expect(factory).toHaveBeenCalledTimes(2);
    created[0].emit('error', new Error('late error from retired worker'));
    dest.write('{"msg":"still on new transport"}\n');
    expect(created[1].write.mock.calls.map(([line]) => line).join('')).toContain(
      'still on new transport',
    );
    created[1].emit('error', Object.assign(new Error('again'), { code: 'EIO' }));
    dest.write('{"msg":"fallback again"}\n');
    expect(fallback.mock.calls.map(([line]) => line).join('')).toContain('fallback again');
  });
});
