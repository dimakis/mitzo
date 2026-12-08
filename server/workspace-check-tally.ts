import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

/**
 * Per-request accounting of workspace checks, for diagnosis only. An HTTP
 * request (request-performance) opens a tally; physical workspace checks and
 * request-scoped reuse hits made while serving it are counted, so a slow
 * request's log line says how much of its time was workspace validation.
 * Counting never changes whether or how a check runs.
 */
export interface WorkspaceCheckTally {
  physical: number;
  physicalMs: number;
  reused: number;
}

const storage = new AsyncLocalStorage<WorkspaceCheckTally>();

export function newWorkspaceCheckTally(): WorkspaceCheckTally {
  return { physical: 0, physicalMs: 0, reused: 0 };
}

/** Run `work` (and everything it schedules) against `tally`. */
export function withWorkspaceCheckTally<T>(tally: WorkspaceCheckTally, work: () => T): T {
  return storage.run(tally, work);
}

/** Count one physical workspace check and its elapsed time. */
export async function tallyPhysicalWorkspaceCheck<T>(work: () => Promise<T>): Promise<T> {
  const tally = storage.getStore();
  if (!tally) return work();
  const started = performance.now();
  tally.physical++;
  try {
    return await work();
  } finally {
    tally.physicalMs += performance.now() - started;
  }
}

/** Count one check satisfied by request-scoped reuse instead of a physical check. */
export function tallyReusedWorkspaceCheck(): void {
  const tally = storage.getStore();
  if (tally) tally.reused++;
}

/** Log fields for a tally; empty when nothing was checked. */
export function workspaceCheckTallyFields(tally: WorkspaceCheckTally): Record<string, number> {
  if (!tally.physical && !tally.reused) return {};
  return {
    workspaceChecks: tally.physical,
    workspaceCheckMs: Math.round(tally.physicalMs),
    workspaceChecksReused: tally.reused,
  };
}
