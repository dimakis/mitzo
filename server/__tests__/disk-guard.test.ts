import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { diskNotice } from '@mitzo/protocol';
import {
  DiskSpaceFloorError,
  readRetentionJournal,
  assertDiskSpaceForAllocation,
  currentDiskFloor,
  diskFloorBytes,
  diskWarnBytes,
  measureBucket,
  subagentDiskAdmission,
  sampleDiskUsage,
} from '../disk-guard.js';

const GiB = 1024 ** 3;
let root: string | undefined;
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

describe('free-space floor', () => {
  it('reads free space against the floor now, as allocation does, for the named state', () => {
    const space = (freeBytes: number) => () => ({ freeBytes, totalBytes: 926 * GiB });
    expect(currentDiskFloor({ path: '/volume', space: space(19 * GiB), env: {} })).toMatchObject({
      freeBytes: 19 * GiB,
      totalBytes: 926 * GiB,
      floorBytes: 20 * GiB,
      belowFloor: true,
    });
    expect(currentDiskFloor({ path: '/volume', space: space(40 * GiB), env: {} })?.belowFloor).toBe(
      false,
    );
    // An unreadable volume or no registered volume is not a reading (never "enough space").
    const unreadable = () => {
      throw Object.assign(Error('denied'), { code: 'EACCES' });
    };
    expect(currentDiskFloor({ path: '/volume', space: unreadable })).toBeUndefined();
    expect(currentDiskFloor({ space: space(1) })).toBeUndefined();
  });

  it('warns from twice the floor, or from the configured size', () => {
    expect(diskWarnBytes(20 * GiB, {})).toBe(40 * GiB);
    expect(diskWarnBytes(0, {})).toBe(0);
    expect(diskWarnBytes(20 * GiB, { MITZO_DISK_WARN_GB: '60' })).toBe(60 * GiB);
    expect(diskWarnBytes(20 * GiB, { MITZO_DISK_WARN_GB: '0' })).toBe(0);
    expect(diskWarnBytes(20 * GiB, { MITZO_DISK_WARN_GB: 'x' })).toBe(40 * GiB);
    expect(
      currentDiskFloor({
        path: '/unwarned',
        space: () => ({ freeBytes: 41 * GiB, totalBytes: 926 * GiB }),
        env: {},
      }),
    ).toMatchObject({
      belowFloor: false,
      warnBytes: 40 * GiB,
    });
  });

  it('keeps a raised warning until space is clearly back, so it does not come and go', () => {
    const read = (gib: number) =>
      diskNotice(
        currentDiskFloor({
          path: '/hovering',
          space: () => ({ freeBytes: gib * GiB, totalBytes: 926 * GiB }),
          env: {},
        })!,
      )?.id ?? null;
    // Warns under 40 GiB and, once warned, clears only from 44 GiB.
    expect([41, 39, 40, 43, 39, 44, 41].map(read)).toEqual([
      null,
      'disk:low',
      'disk:low',
      'disk:low',
      'disk:low',
      null,
      null,
    ]);
  });

  it('defaults to the smaller of 20 GiB and 5% of the volume and honours overrides', () => {
    expect(diskFloorBytes(926 * GiB, {})).toBe(20 * GiB);
    expect(diskFloorBytes(100 * GiB, {})).toBe(5 * GiB);
    expect(diskFloorBytes(926 * GiB, { MITZO_DISK_FLOOR_GB: '50' })).toBe(50 * GiB);
    expect(diskFloorBytes(926 * GiB, { MITZO_DISK_FLOOR_GB: '0' })).toBe(0);
    expect(diskFloorBytes(926 * GiB, { MITZO_DISK_FLOOR_GB: 'nonsense' })).toBe(20 * GiB);
  });

  it('refuses a new workspace below the floor with a named, visible reason', () => {
    const space = () => ({ freeBytes: 4.2 * GiB, totalBytes: 926 * GiB });
    let error: unknown;
    try {
      assertDiskSpaceForAllocation('workspace', '/does/not/matter', { space, env: {} });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(DiskSpaceFloorError);
    expect(error).toMatchObject({
      code: 'disk_space_below_floor',
      kind: 'workspace',
      freeBytes: 4.2 * GiB,
      floorBytes: 20 * GiB,
    });
    expect((error as Error).message).toMatch(
      /new workspace.*4\.2 GB free.*below the 20\.0 GB floor/,
    );
  });

  it('names a refused sub-agent and admits allocation above the floor', () => {
    const low = () => ({ freeBytes: GiB, totalBytes: 926 * GiB });
    expect(() => assertDiskSpaceForAllocation('subagent', '/x', { space: low, env: {} })).toThrow(
      /new sub-agent/,
    );
    const high = () => ({ freeBytes: 98 * GiB, totalBytes: 926 * GiB });
    expect(() =>
      assertDiskSpaceForAllocation('subagent', '/x', { space: high, env: {} }),
    ).not.toThrow();
  });

  it('denies Claude sub-agent tools below the floor and leaves other tools alone', () => {
    const low = { space: () => ({ freeBytes: GiB, totalBytes: 926 * GiB }), env: {} };
    for (const tool of ['Agent', 'Task'])
      expect(subagentDiskAdmission(tool, '/cwd', low)).toEqual({
        behavior: 'deny',
        message: expect.stringMatching(/new sub-agent.*below the 20\.0 GB floor/),
      });
    expect(subagentDiskAdmission('Bash', '/cwd', low)).toBeUndefined();
    const high = { space: () => ({ freeBytes: 90 * GiB, totalBytes: 926 * GiB }), env: {} };
    expect(subagentDiskAdmission('Agent', '/cwd', high)).toBeUndefined();
  });

  it('measures the nearest existing ancestor of a path that does not exist yet', async () => {
    root = await mkdtemp(join(tmpdir(), 'mitzo-disk-guard-'));
    expect(() =>
      assertDiskSpaceForAllocation('workspace', join(root!, 'a', 'b', 'c'), {
        env: { MITZO_DISK_FLOOR_GB: '0' },
      }),
    ).not.toThrow();
  });
});

describe('release retention journal', () => {
  it('returns the latest entries and reports an unreadable journal instead of hiding it', async () => {
    root = await mkdtemp(join(tmpdir(), 'mitzo-release-journal-'));
    const journal = join(root, '.release-retention.jsonl');
    expect(await readRetentionJournal(journal)).toEqual({ entries: [] });
    const lines = Array.from({ length: 60 }, (_, index) =>
      JSON.stringify({ release: `main-${String(index).padStart(12, '0')}`, action: 'prune' }),
    );
    await writeFile(journal, lines.join('\n') + '\nnot json\n');
    const read = await readRetentionJournal(journal, 50);
    expect(read.entries).toHaveLength(50);
    expect(read.entries.at(-1)).toMatchObject({ release: 'main-000000000059' });
    expect(read.malformedLines).toBe(1);
  });
});

describe('disk gauge', () => {
  it('logs a sample with the floor and reports floor transitions once', () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    let free = 50 * GiB;
    const space = () => ({ freeBytes: free, totalBytes: 926 * GiB });
    const state = { belowFloor: false };
    sampleDiskUsage('/volume', { space, env: {}, log, state });
    expect(log.info).toHaveBeenCalledWith(
      'disk usage sample',
      expect.objectContaining({ freeBytes: 50 * GiB, floorBytes: 20 * GiB, belowFloor: false }),
    );
    free = 4 * GiB;
    sampleDiskUsage('/volume', { space, env: {}, log, state });
    sampleDiskUsage('/volume', { space, env: {}, log, state });
    expect(log.error).toHaveBeenCalledOnce();
    expect(log.error.mock.calls[0][1]).toMatchObject({ code: 'disk_space_below_floor' });
    free = 60 * GiB;
    sampleDiskUsage('/volume', { space, env: {}, log, state });
    expect(log.info).toHaveBeenCalledWith(
      'disk space recovered above floor',
      expect.objectContaining({ freeBytes: 60 * GiB }),
    );
  });

  it('measures a bucket and reports an unavailable bucket with a stable code', async () => {
    root = await mkdtemp(join(tmpdir(), 'mitzo-disk-bucket-'));
    const measured = await measureBucket({ name: 'fixture', path: root });
    expect(measured).toMatchObject({ bucket: 'fixture', available: true });
    expect(measured.available && measured.bytes).toBeGreaterThanOrEqual(0);
    const missing = await measureBucket({ name: 'missing', path: join(root, 'absent') });
    expect(missing).toMatchObject({
      bucket: 'missing',
      available: false,
      code: 'bucket_missing',
    });
  });
});
