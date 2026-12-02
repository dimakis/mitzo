import type { ReactNode } from 'react';
import { DiskFloorContext, useDiskFloor } from '../hooks/useDiskFloor';

/** One live free-space reading for the whole app: every composer and Needs you
 * read it with useDiskFloorReading instead of polling the server separately. */
export function DiskFloorProvider({ children }: { children: ReactNode }) {
  const { value } = useDiskFloor();
  return <DiskFloorContext.Provider value={value ?? null}>{children}</DiskFloorContext.Provider>;
}
