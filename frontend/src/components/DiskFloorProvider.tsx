import type { ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { DiskFloorContext, useDiskFloor } from '../hooks/useDiskFloor';

/** One live free-space reading for the whole app: every composer and Needs you
 * read it with useDiskFloorReading instead of polling the server separately.
 * Signed out on /login it makes no request: a 401 there would mark auth lost
 * (like NotificationProvider, which also skips that route). */
export function DiskFloorProvider({ children }: { children: ReactNode }) {
  const signingIn = useLocation().pathname === '/login';
  const { value } = useDiskFloor({ enabled: !signingIn });
  return (
    <DiskFloorContext.Provider value={signingIn ? null : (value ?? null)}>
      {children}
    </DiskFloorContext.Provider>
  );
}
