import { parseDiskFloorReading, type DiskFloorReading } from '@mitzo/protocol';

/** The parts of GET /api/disk the Disk page shows. Unknown or malformed parts
 * are dropped individually; the page says what it could not read. */
export interface DiskStatusView {
  floor: (DiskFloorReading & { totalBytes?: number }) | null;
  buckets: Array<{ name: string; bytes: number }>;
  unmeasuredBuckets: string[];
  bucketsMeasuredAt: string | null;
  retention: RetentionView | null;
  /** Configured mode, known before any sweep runs; null when not reported. */
  retentionMode: 'apply' | 'report' | 'off' | null;
}
export interface RetentionView {
  mode: string;
  /** The dry run recorded before the first apply sweep. */
  preview: boolean;
  finishedAt: string | null;
  kept: Array<{ reason: string; count: number }>;
  /** Workspaces and archives the sweep drops caches from, retires or prunes. */
  reclaim: Array<{
    directory: string;
    bucket: string;
    action: string;
    reason: string;
    outcome: string | null;
    freedBytes: number | null;
  }>;
  freedBytes: number;
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const str = (value: unknown) => (typeof value === 'string' ? value : null);
const num = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

function retentionView(value: unknown, preview: boolean): RetentionView | null {
  const report = record(value);
  if (!report || !Array.isArray(report.decisions)) return null;
  const kept = Object.entries(record(report.kept) ?? {})
    .flatMap(([reason, count]) => (num(count) === null ? [] : [{ reason, count: count as number }]))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
  const reclaim = report.decisions.flatMap((entry) => {
    const decision = record(entry);
    const directory = str(decision?.directory);
    const action = str(decision?.action);
    if (!decision || !directory || !action || action === 'keep') return [];
    return [
      {
        directory,
        bucket: str(decision.bucket) ?? '',
        action,
        reason: str(decision.reason) ?? '',
        outcome: str(decision.outcome),
        freedBytes: num(decision.freedBytes),
      },
    ];
  });
  return {
    mode: str(report.mode) ?? 'unknown',
    preview: preview || report.dryRunFor === 'apply',
    finishedAt: str(report.finishedAt),
    kept,
    reclaim,
    freedBytes: num(report.freedBytes) ?? 0,
  };
}

export function parseDiskStatus(body: unknown): DiskStatusView {
  const root = record(body) ?? {};
  const floorRecord = record(root.floor);
  const reading = parseDiskFloorReading(floorRecord);
  const totalBytes = num(floorRecord?.totalBytes);
  const usage = record(root.usage);
  const buckets: DiskStatusView['buckets'] = [];
  const unmeasuredBuckets: string[] = [];
  for (const entry of Array.isArray(usage?.buckets) ? usage.buckets : []) {
    const bucket = record(entry);
    const name = str(bucket?.bucket);
    if (!bucket || !name) continue;
    const bytes = num(bucket.bytes);
    if (bucket.available === true && bytes !== null) buckets.push({ name, bytes });
    else unmeasuredBuckets.push(name);
  }
  buckets.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
  // The latest sweep, or the pre-apply dry run when no sweep has finished yet.
  const retention =
    retentionView(root.retention, false) ?? retentionView(root.retentionPreview, true);
  return {
    floor: reading ? { ...reading, ...(totalBytes === null ? {} : { totalBytes }) } : null,
    buckets,
    unmeasuredBuckets,
    bucketsMeasuredAt: str(usage?.bucketsMeasuredAt),
    retention,
    retentionMode:
      root.retentionMode === 'apply' ||
      root.retentionMode === 'report' ||
      root.retentionMode === 'off'
        ? root.retentionMode
        : null,
  };
}
