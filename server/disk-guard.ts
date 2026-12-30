import { execFile } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import { statfsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createLogger, type Logger } from './logger.js';

const log = createLogger('disk-guard');
const GiB = 1024 ** 3;
const DEFAULT_FLOOR_BYTES = 20 * GiB;
const DEFAULT_FLOOR_FRACTION = 0.05;
const REFUSAL_LOG_INTERVAL_MS = 60_000;

export type AllocationKind = 'workspace' | 'subagent';
export interface DiskSpace {
  freeBytes: number;
  totalBytes: number;
}
type SpaceReader = (path: string) => DiskSpace;
type Env = Record<string, string | undefined>;

/** Named, user-visible refusal raised before a new allocation consumes disk. */
export class DiskSpaceFloorError extends Error {
  readonly code = 'disk_space_below_floor';
  constructor(
    readonly kind: AllocationKind,
    readonly freeBytes: number,
    readonly floorBytes: number,
  ) {
    super(
      `Not enough free disk space to start a new ${kind === 'workspace' ? 'workspace' : 'sub-agent'}: ` +
        `${gb(freeBytes)} GB free, below the ${gb(floorBytes)} GB floor. ` +
        'The disk retention policy reclaims caches and idle workspaces automatically; ' +
        'free space (see /api/disk) and retry.',
    );
    this.name = 'DiskSpaceFloorError';
  }
}

const gb = (bytes: number) => (bytes / GiB).toFixed(1);

/** `MITZO_DISK_FLOOR_GB` overrides; `0` disables. Otherwise the smaller of
 * 20 GiB and 5% of the volume, so small CI volumes are not refused outright. */
export function diskFloorBytes(totalBytes: number, env: Env = process.env): number {
  const configured = env.MITZO_DISK_FLOOR_GB;
  if (configured !== undefined && /^\d+(\.\d+)?$/.test(configured.trim()))
    return Math.round(Number(configured) * GiB);
  return Math.min(DEFAULT_FLOOR_BYTES, Math.floor(totalBytes * DEFAULT_FLOOR_FRACTION));
}

/** Where Needs you starts to warn: `MITZO_DISK_WARN_GB`, or twice the floor.
 * `0` switches the warning off, and so does a disabled floor by default. */
export function diskWarnBytes(floorBytes: number, env: Env = process.env): number {
  const configured = env.MITZO_DISK_WARN_GB;
  if (configured !== undefined && /^\d+(\.\d+)?$/.test(configured.trim()))
    return Math.round(Number(configured) * GiB);
  return floorBytes * 2;
}

/** A raised warning clears only this far above its level, so free space hovering
 * there does not add and remove a Needs you item, which wakes seat check-ins. */
const WARN_CLEAR_FACTOR = 1.1;
const warnedVolumes = new Set<string>();

/** The level to report: the clear level while the warning is raised. */
function heldWarnBytes(path: string, freeBytes: number, warnBytes: number): number {
  const clearBytes = Math.round(warnBytes * WARN_CLEAR_FACTOR);
  if (freeBytes < warnBytes) warnedVolumes.add(path);
  else if (freeBytes >= clearBytes) warnedVolumes.delete(path);
  return warnedVolumes.has(path) ? clearBytes : warnBytes;
}

function existingAncestor(path: string): string {
  let current = resolve(path);
  for (;;) {
    try {
      statfsSync(current);
      return current;
    } catch (error) {
      const parent = dirname(current);
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === current) throw error;
      current = parent;
    }
  }
}

export function readDiskSpace(path: string): DiskSpace {
  const stats = statfsSync(existingAncestor(path));
  return { freeBytes: stats.bavail * stats.bsize, totalBytes: stats.blocks * stats.bsize };
}

let lastRefusalLog = 0;
/** Refuse a new workspace or sub-agent when the volume holding `path` is below
 * the floor. A statfs failure is reported and does not block allocation: the
 * floor protects against a full disk, it must not become a new outage itself. */
export function assertDiskSpaceForAllocation(
  kind: AllocationKind,
  path: string,
  deps: { space?: SpaceReader; env?: Env; log?: Pick<Logger, 'warn'> } = {},
): void {
  const logger = deps.log ?? log;
  let space: DiskSpace;
  try {
    space = (deps.space ?? readDiskSpace)(path);
  } catch (error) {
    logger.warn('disk space unavailable; allocation admitted without floor check', {
      kind,
      stage: 'statfs',
      code: (error as NodeJS.ErrnoException).code ?? 'statfs_failed',
    });
    return;
  }
  const floorBytes = diskFloorBytes(space.totalBytes, deps.env);
  if (space.freeBytes >= floorBytes) return;
  const refusal = new DiskSpaceFloorError(kind, space.freeBytes, floorBytes);
  if (Date.now() - lastRefusalLog >= REFUSAL_LOG_INTERVAL_MS) {
    lastRefusalLog = Date.now();
    logger.warn('allocation refused below disk floor', {
      code: refusal.code,
      kind,
      freeBytes: space.freeBytes,
      floorBytes,
    });
  }
  throw refusal;
}

const SUBAGENT_TOOLS = new Set(['Agent', 'Task']);

/** Permission-callback form: deny a Claude sub-agent launch below the floor
 * with the named refusal; every other tool is left to the normal policy. */
export function subagentDiskAdmission(
  toolName: string,
  cwd: string,
  deps: Parameters<typeof assertDiskSpaceForAllocation>[2] = {},
): { behavior: 'deny'; message: string } | undefined {
  if (!SUBAGENT_TOOLS.has(toolName)) return undefined;
  try {
    assertDiskSpaceForAllocation('subagent', cwd, deps);
    return undefined;
  } catch (error) {
    if (error instanceof DiskSpaceFloorError) return { behavior: 'deny', message: error.message };
    throw error;
  }
}

export interface DiskUsageSample extends DiskSpace {
  path: string;
  floorBytes: number;
  belowFloor: boolean;
  sampledAt: string;
}

/** One gauge sample. Loki/Grafana read `freeBytes` from this structured line;
 * floor crossings are logged once per transition as error/info. */
export function sampleDiskUsage(
  path: string,
  deps: {
    space?: SpaceReader;
    env?: Env;
    log?: Pick<Logger, 'info' | 'warn' | 'error'>;
    state: { belowFloor: boolean };
  },
): DiskUsageSample | undefined {
  const logger = deps.log ?? log;
  let space: DiskSpace;
  try {
    space = (deps.space ?? readDiskSpace)(path);
  } catch (error) {
    logger.warn('disk usage sample unavailable', {
      stage: 'statfs',
      code: (error as NodeJS.ErrnoException).code ?? 'statfs_failed',
    });
    return undefined;
  }
  const floorBytes = diskFloorBytes(space.totalBytes, deps.env);
  const belowFloor = space.freeBytes < floorBytes;
  const sample: DiskUsageSample = {
    path,
    ...space,
    floorBytes,
    belowFloor,
    sampledAt: new Date().toISOString(),
  };
  logger.info('disk usage sample', {
    freeBytes: space.freeBytes,
    totalBytes: space.totalBytes,
    floorBytes,
    belowFloor,
  });
  if (belowFloor && !deps.state.belowFloor)
    logger.error('disk space below floor; new workspaces and sub-agents are refused', {
      code: 'disk_space_below_floor',
      freeBytes: space.freeBytes,
      floorBytes,
    });
  else if (!belowFloor && deps.state.belowFloor)
    logger.info('disk space recovered above floor', { freeBytes: space.freeBytes, floorBytes });
  deps.state.belowFloor = belowFloor;
  return sample;
}

export interface DiskBucket {
  name: string;
  path: string;
}
export type BucketMeasurement =
  | { bucket: string; available: true; bytes: number; durationMs: number }
  | { bucket: string; available: false; code: string; stage: string };

/** `du -skx` without following symlinks or crossing volumes. Bounded by a
 * timeout so a huge tree cannot stall the gauge. */
export async function measureBucket(
  bucket: DiskBucket,
  timeoutMs = 10 * 60_000,
): Promise<BucketMeasurement> {
  const started = Date.now();
  try {
    const info = await lstat(bucket.path);
    if (!info.isDirectory())
      return {
        bucket: bucket.name,
        available: false,
        code: 'bucket_not_directory',
        stage: 'lstat',
      };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      bucket: bucket.name,
      available: false,
      code: code === 'ENOENT' ? 'bucket_missing' : 'bucket_unreadable',
      stage: 'lstat',
    };
  }
  return new Promise((done) => {
    execFile(
      '/usr/bin/du',
      ['-skx', bucket.path],
      { timeout: timeoutMs, maxBuffer: 1024 * 1024, env: { PATH: '/usr/bin:/bin' } },
      (error, stdout) => {
        // du exits non-zero when some entries are unreadable but still prints a total.
        const kib = Number(stdout.trim().split(/\s+/)[0]);
        if (Number.isFinite(kib) && stdout.trim())
          return done({
            bucket: bucket.name,
            available: true,
            bytes: kib * 1024,
            durationMs: Date.now() - started,
          });
        done({
          bucket: bucket.name,
          available: false,
          code: error?.killed ? 'bucket_measure_timeout' : 'bucket_measure_failed',
          stage: 'du',
        });
      },
    );
  });
}

let statusProviders: {
  usage?: () => DiskUsageReport;
  retention?: () => unknown;
  /** Dry run recorded before the first apply sweep after start. */
  retentionPreview?: () => unknown;
  /** Journal written by scripts/prune-releases.mjs in the release root. */
  releaseJournal?: string;
  /** The volume the floor guards (the gauge path), read live for `floor`. */
  spacePath?: string;
  /** Configured retention mode, known before any sweep report exists. */
  retentionMode?: 'apply' | 'report' | 'off';
} = {};
/** The server registers its gauge and retention sweep here for /api/disk. */
export function setDiskStatusProviders(next: typeof statusProviders): void {
  statusProviders = next;
}

export interface DiskFloorStatus {
  freeBytes: number;
  totalBytes: number;
  floorBytes: number;
  /** New workspaces and sub-agents are refused while this is true. */
  belowFloor: boolean;
  /** Needs you warns below this, before anything is refused. */
  warnBytes: number;
  checkedAt: string;
}
/** Free space against the floor right now, the same check allocation uses.
 * Undefined when the server registered no volume or it cannot be read (the
 * gauge reports statfs failures; allocation is then admitted, see above). */
export function currentDiskFloor(
  deps: { space?: SpaceReader; env?: Env; path?: string } = {},
): DiskFloorStatus | undefined {
  const path = deps.path ?? statusProviders.spacePath;
  if (!path) return undefined;
  let space: DiskSpace;
  try {
    space = (deps.space ?? readDiskSpace)(path);
  } catch {
    return undefined;
  }
  const floorBytes = diskFloorBytes(space.totalBytes, deps.env);
  return {
    ...space,
    floorBytes,
    belowFloor: space.freeBytes < floorBytes,
    warnBytes: heldWarnBytes(path, space.freeBytes, diskWarnBytes(floorBytes, deps.env)),
    checkedAt: new Date().toISOString(),
  };
}

export async function diskStatus() {
  return {
    floor: currentDiskFloor() ?? null,
    retentionMode: statusProviders.retentionMode ?? null,
    usage: statusProviders.usage?.() ?? null,
    retention: statusProviders.retention?.() ?? null,
    retentionPreview: statusProviders.retentionPreview?.() ?? null,
    releaseRetention: statusProviders.releaseJournal
      ? await readRetentionJournal(statusProviders.releaseJournal)
      : null,
  };
}

/** Latest release-retention journal entries (every pruned release with its
 * reason, policy and bytes). A missing journal means nothing was pruned; an
 * unreadable one is reported rather than shown as empty. */
export async function readRetentionJournal(
  path: string,
  limit = 50,
): Promise<{ entries: unknown[]; malformedLines?: number; error?: string }> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { entries: [] };
    log.warn('release retention journal unreadable', { stage: 'read', code });
    return { entries: [], error: code ?? 'journal_unreadable' };
  }
  const entries: unknown[] = [];
  let malformedLines = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      malformedLines++;
    }
  }
  return { entries: entries.slice(-limit), ...(malformedLines ? { malformedLines } : {}) };
}

export interface DiskUsageReport {
  space?: DiskUsageSample;
  buckets: BucketMeasurement[];
  bucketsMeasuredAt?: string;
}

/** Periodic gauge: free space every `intervalMs`, bucket sizes every
 * `bucketIntervalMs`. Measurements are logged per bucket for Grafana. */
export function startDiskUsageMonitor(input: {
  path: string;
  buckets: () => DiskBucket[];
  intervalMs?: number;
  bucketIntervalMs?: number;
}): { report(): DiskUsageReport; stop(): void } {
  const state = { belowFloor: false };
  const report: DiskUsageReport = { buckets: [] };
  let measuring = false;
  const sample = () => {
    report.space = sampleDiskUsage(input.path, { state }) ?? report.space;
  };
  const measure = async () => {
    if (measuring) return;
    measuring = true;
    try {
      const results: BucketMeasurement[] = [];
      for (const bucket of input.buckets()) {
        const result = await measureBucket(bucket);
        results.push(result);
        if (result.available)
          log.info('disk bucket usage', {
            bucket: result.bucket,
            bytes: result.bytes,
            durationMs: result.durationMs,
          });
        else
          log.warn('disk bucket usage unavailable', {
            bucket: result.bucket,
            code: result.code,
            stage: result.stage,
          });
      }
      report.buckets = results;
      report.bucketsMeasuredAt = new Date().toISOString();
    } catch (error) {
      log.warn('disk bucket measurement failed', {
        stage: 'measure',
        code: (error as NodeJS.ErrnoException).code ?? 'measure_failed',
      });
    } finally {
      measuring = false;
    }
  };
  sample();
  const sampleTimer = setInterval(sample, input.intervalMs ?? 5 * 60_000);
  const bucketTimer = setInterval(() => void measure(), input.bucketIntervalMs ?? 6 * 3600_000);
  const first = setTimeout(() => void measure(), 60_000);
  for (const timer of [sampleTimer, bucketTimer, first]) timer.unref?.();
  return {
    report: () => structuredClone(report),
    stop() {
      clearInterval(sampleTimer);
      clearInterval(bucketTimer);
      clearTimeout(first);
    },
  };
}
