import { useEffect, useState } from 'react';

/** True only once `active` has stayed true for `delayMs`; false as soon as it ends. */
export function useSlowFlag(active: boolean, delayMs: number): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!active) {
      setSlow(false);
      return;
    }
    const timer = window.setTimeout(() => setSlow(true), delayMs);
    return () => window.clearTimeout(timer);
  }, [active, delayMs]);
  return active && slow;
}
