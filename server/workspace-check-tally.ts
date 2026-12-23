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
  /** Physical validations run. */
  physical: number;
  /** Cumulative elapsed time of those validations, including waits for the
   * owner's read lock. Concurrent checks overlap, so this can exceed the
   * request's own duration; compare `wallMs` with the request instead. */
  physicalMs: number;
  /** Wall-clock time during which at least one physical validation was in
   * flight (the union of their intervals); never exceeds the request. */
  wallMs: number;
  /** Validations currently in flight, and when the current union began. */
  active: number;
  activeSince: number;
  /** Satisfied by an earlier check in the same request scope. */
  reused: number;
  /** Reusable checks made outside any request scope (never reused). */
  unscoped: number;
  /** Repeats of a target that already succeeded in this scope, whose reuse a
   * workspace store write or invalidation voided. */
  voided: number;
  /** Native sign-in verifications run (the account's CLI status check). */
  credentialChecks: number;
  /** Cumulative elapsed time of those verifications. */
  credentialCheckMs: number;
  /** Sign-in verifications satisfied by an earlier one in the same request scope. */
  credentialChecksReused: number;
}

const storage = new AsyncLocalStorage<WorkspaceCheckTally>();

export function newWorkspaceCheckTally(): WorkspaceCheckTally {
  return {
    physical: 0,
    physicalMs: 0,
    wallMs: 0,
    active: 0,
    activeSince: 0,
    reused: 0,
    unscoped: 0,
    voided: 0,
    credentialChecks: 0,
    credentialCheckMs: 0,
    credentialChecksReused: 0,
  };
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
  if (tally.active++ === 0) tally.activeSince = started;
  try {
    return await work();
  } finally {
    const ended = performance.now();
    tally.physicalMs += ended - started;
    if (--tally.active === 0) tally.wallMs += ended - tally.activeSince;
  }
}

/** Count how a reusable check was resolved (see {@link WorkspaceCheckTally}). */
export function tallyWorkspaceCheckOutcome(outcome: 'reused' | 'unscoped' | 'voided'): void {
  const tally = storage.getStore();
  if (tally) tally[outcome]++;
}

/** Count one native sign-in verification and its elapsed time. */
export async function tallyCredentialCheck<T>(work: () => Promise<T>): Promise<T> {
  const tally = storage.getStore();
  if (!tally) return work();
  const started = performance.now();
  tally.credentialChecks++;
  try {
    return await work();
  } finally {
    tally.credentialCheckMs += performance.now() - started;
  }
}

/** Count a sign-in verification satisfied by request-scoped reuse. */
export function tallyCredentialCheckReused(): void {
  const tally = storage.getStore();
  if (tally) tally.credentialChecksReused++;
}

/** Log fields for a tally; empty when nothing was checked. */
export function workspaceCheckTallyFields(tally: WorkspaceCheckTally): Record<string, number> {
  const credential: Record<string, number> =
    tally.credentialChecks || tally.credentialChecksReused
      ? {
          credentialChecks: tally.credentialChecks,
          credentialCheckMs: Math.round(tally.credentialCheckMs),
          credentialChecksReused: tally.credentialChecksReused,
        }
      : {};
  if (!tally.physical && !tally.reused && !tally.unscoped) return credential;
  return {
    ...credential,
    workspaceChecks: tally.physical,
    workspaceCheckMs: Math.round(tally.physicalMs),
    workspaceCheckWallMs: Math.round(tally.wallMs),
    workspaceChecksReused: tally.reused,
    workspaceChecksUnscoped: tally.unscoped,
    workspaceChecksVoided: tally.voided,
  };
}
