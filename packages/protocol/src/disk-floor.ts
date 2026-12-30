/** Free disk space against the floor that guards new workspaces and sub-agents. */
export interface DiskFloorReading {
  freeBytes: number;
  floorBytes: number;
  belowFloor: boolean;
  /** Below this, Needs you warns before the floor refuses anything. */
  warnBytes?: number;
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

/** Needs you item ID while free space is below the floor. */
export const DISK_FLOOR_ITEM_ID = 'disk:below-floor';
/** Needs you item ID while space is low but nothing is refused yet. */
export const DISK_LOW_ITEM_ID = 'disk:low';

/** The one Needs you item for this reading, or null while there is enough space.
 * The two states have their own IDs, so hiding the warning never hides the refusal. */
export function diskNotice(
  reading: DiskFloorReading,
): { id: string; title: string; detail: string } | null {
  if (reading.belowFloor)
    return { id: DISK_FLOOR_ITEM_ID, title: diskFloorTitle(reading), detail: DISK_FLOOR_DETAIL };
  if (reading.warnBytes === undefined || reading.freeBytes >= reading.warnBytes) return null;
  return {
    id: DISK_LOW_ITEM_ID,
    title: `Disk space is low: ${formatDiskGb(reading.freeBytes)} free`,
    detail:
      reading.floorBytes > 0
        ? `Below ${formatDiskGb(reading.floorBytes)}, Mitzo refuses new chats, workers, reviewers and sub-agents. Free space now to keep them starting.`
        : 'The free-space floor is off, so Mitzo keeps starting work until the disk is full. Free space now.',
  };
}

/** Parses the `floor` field of GET /api/disk; anything malformed is not a reading. */
export function parseDiskFloorReading(value: unknown): DiskFloorReading | null {
  if (!value || typeof value !== 'object') return null;
  const { freeBytes, floorBytes, belowFloor, warnBytes } = value as Record<string, unknown>;
  if (
    typeof freeBytes !== 'number' ||
    typeof floorBytes !== 'number' ||
    typeof belowFloor !== 'boolean' ||
    !Number.isFinite(freeBytes) ||
    !Number.isFinite(floorBytes)
  )
    return null;
  return {
    freeBytes,
    floorBytes,
    belowFloor,
    // Absent from an older server; the reading itself is still valid.
    ...(typeof warnBytes === 'number' && Number.isFinite(warnBytes) ? { warnBytes } : {}),
  };
}
