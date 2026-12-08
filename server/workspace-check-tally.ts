import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

/**
 * Per-request accounting of workspace checks, for diagnosis only. An HTTP
 * request (request-performance) opens a tally; physical workspace checks and
 * request-scoped reuse outcomes made while serving it are counted, so a slow
 * request's log line says how much of its time was workspace validation and
 * why checks were not reused. Counting never changes whether or how a check
 * runs.
 */
export interface WorkspaceCheckTally {
  /** Physical validations run, and their total elapsed time. */
  physical: number;
  physicalMs: number;
  /** Satisfied by an earlier check in the same request scope. */
  reused: number;
  /** Reusable checks made outside any request scope (never reused). */
  unscoped: number;
  /** Repeats of a target that already succeeded in this scope, whose reuse a
   * workspace store write or invalidation voided. */
  voided: number;
}

const storage = new AsyncLocalStorage<WorkspaceCheckTally>();

export function newWorkspaceCheckTally(): WorkspaceCheckTally {
  return { physical: 0, physicalMs: 0, reused: 0, unscoped: 0, voided: 0 };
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

/** Count how a reusable check was resolved (see {@link WorkspaceCheckTally}). */
export function tallyWorkspaceCheckOutcome(outcome: 'reused' | 'unscoped' | 'voided'): void {
  const tally = storage.getStore();
  if (tally) tally[outcome]++;
}

/** Log fields for a tally; empty when nothing was checked. */
export function workspaceCheckTallyFields(tally: WorkspaceCheckTally): Record<string, number> {
  if (!tally.physical && !tally.reused && !tally.unscoped) return {};
  return {
    workspaceChecks: tally.physical,
    workspaceCheckMs: Math.round(tally.physicalMs),
    workspaceChecksReused: tally.reused,
    workspaceChecksUnscoped: tally.unscoped,
    workspaceChecksVoided: tally.voided,
  };
}
