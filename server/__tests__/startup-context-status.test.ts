import { afterEach, expect, it, vi } from 'vitest';
import type { ManagedSession } from '@mitzo/harness';
import {
  bindStartupContextStatus,
  bindStartupContextStatusBroadcast,
  hasStartupContextStatus,
  readStartupContextStatus,
  startupContextDegraded,
} from '../startup-context-status.js';

const releases: Array<() => void> = [];
afterEach(() => {
  for (const release of releases.splice(0)) release();
});

it('reports the latest command’s reduced context and announces only changes', () => {
  const broadcast = vi.fn();
  releases.push(bindStartupContextStatusBroadcast({ broadcast }));
  const session = {} as ManagedSession;
  expect(hasStartupContextStatus(session)).toBe(false);
  expect(readStartupContextStatus(session)).toEqual({ live: false });

  const degraded = { knowledge: { state: 'omitted' as const, reason: 'timeout' as const } };
  bindStartupContextStatus(session, degraded);
  expect(readStartupContextStatus(session)).toEqual({ live: true, ...degraded });
  expect(startupContextDegraded(readStartupContextStatus(session))).toBe(true);
  expect(broadcast).toHaveBeenCalledTimes(1);
  expect(broadcast).toHaveBeenCalledWith('startup_context_status', { action: 'refresh' });

  bindStartupContextStatus(session, { ...degraded });
  expect(broadcast).toHaveBeenCalledTimes(1);

  // A healthy next command clears the notice.
  bindStartupContextStatus(session, {});
  expect(readStartupContextStatus(session)).toEqual({ live: true });
  expect(startupContextDegraded(readStartupContextStatus(session))).toBe(false);
  expect(broadcast).toHaveBeenCalledTimes(2);
});

it('keeps a status change when one listener fails', () => {
  releases.push(
    bindStartupContextStatusBroadcast({
      broadcast: () => {
        throw Error('closed stream');
      },
    }),
  );
  const healthy = vi.fn();
  releases.push(bindStartupContextStatusBroadcast({ broadcast: healthy }));
  const session = {} as ManagedSession;
  bindStartupContextStatus(session, { project: { state: 'omitted', reason: 'timeout' } });
  expect(healthy).toHaveBeenCalledTimes(1);
  expect(readStartupContextStatus(session).project).toEqual({
    state: 'omitted',
    reason: 'timeout',
  });
});
