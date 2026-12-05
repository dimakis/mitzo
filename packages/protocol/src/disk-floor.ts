/** Free disk space against the floor that guards new workspaces and sub-agents. */
export interface DiskFloorReading {
  freeBytes: number;
  floorBytes: number;
  belowFloor: boolean;
}

const GiB = 1024 ** 3;

/** Whole numbers stay whole ("20 GB"); anything else keeps one decimal ("19.1 GB"). */
export function formatDiskGb(bytes: number): string {
  const value = bytes / GiB;
  const rounded = Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)} GB`;
}

/** The one-line named state shown in chats and Needs you while below the floor. */
export function diskFloorTitle(reading: Pick<DiskFloorReading, 'freeBytes' | 'floorBytes'>) {
  return `Not enough disk: ${formatDiskGb(reading.freeBytes)} free, need ${formatDiskGb(reading.floorBytes)}`;
}

export const DISK_FLOOR_DETAIL =
  'Mitzo refuses new chats, workspaces and sub-agents until free space is back above the floor. Existing chats keep their checkouts.';

/** The page that shows what can be reclaimed. */
export const DISK_PAGE_PATH = '/disk';

/** Needs you item ID while the disk is below the floor (one item, not per refusal). */
export const DISK_FLOOR_ITEM_ID = 'disk:below-floor';

/** Parses the `floor` field of GET /api/disk; anything malformed is not a reading. */
export function parseDiskFloorReading(value: unknown): DiskFloorReading | null {
  if (!value || typeof value !== 'object') return null;
  const { freeBytes, floorBytes, belowFloor } = value as Record<string, unknown>;
  if (
    typeof freeBytes !== 'number' ||
    typeof floorBytes !== 'number' ||
    typeof belowFloor !== 'boolean' ||
    !Number.isFinite(freeBytes) ||
    !Number.isFinite(floorBytes)
  )
    return null;
  return { freeBytes, floorBytes, belowFloor };
}
