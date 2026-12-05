import { createContext, useCallback, useContext } from 'react';
import { parseDiskFloorReading, type DiskFloorReading } from '@mitzo/protocol';
import { readApiJson } from '../lib/api-json-read';
import { useLiveRead, type LiveRead } from './useLiveRead';

export const DISK_FLOOR_PATH = '/api/disk/floor';

/** Free disk space against the floor, kept current while visible. `null` means
 * the server could not read the volume; it is never shown as "enough space". */
export function useDiskFloor({ enabled = true } = {}): LiveRead<DiskFloorReading | null> {
  const load = useCallback(
    async (signal: AbortSignal) => {
      // Disabled (for example signed out on /login): no request, no reading.
      if (!enabled) return null;
      return readDiskFloor(signal);
    },
    [enabled],
  );
  // Re-enabling starts a fresh read at once instead of waiting for the interval.
  return useLiveRead(load, { intervalMs: 60_000, key: enabled ? 'enabled' : 'disabled' });
}

async function readDiskFloor(signal: AbortSignal): Promise<DiskFloorReading | null> {
  const body = await readApiJson<{ floor?: unknown } | null>(DISK_FLOOR_PATH, signal);
  if (!body || typeof body !== 'object' || !('floor' in body))
    throw new Error('Mitzo returned an unreadable disk reading.');
  if (body.floor === null) return null;
  const reading = parseDiskFloorReading(body.floor);
  if (!reading) throw new Error('Mitzo returned an unreadable disk reading.');
  return reading;
}

/** Filled by DiskFloorProvider: one reading for every composer and Needs you. */
export const DiskFloorContext = createContext<DiskFloorReading | null>(null);

/** The latest reading, or null when unknown (no provider, unread or unreadable). */
export function useDiskFloorReading(): DiskFloorReading | null {
  return useContext(DiskFloorContext);
}
