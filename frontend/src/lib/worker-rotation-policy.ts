import {
  DEFAULT_SEAT_WORKER_ROTATION_POLICY,
  type SeatWorkerRotationPolicy,
} from '@mitzo/protocol';

/**
 * The seat's worker policy with the default filled in: a server from before
 * worker rotation sends none, and one from before the compaction limit sends
 * no `compactions`. Seat info and the editor never fail on either.
 */
export function workerRotationPolicy(seat: {
  workerRotation?: Partial<SeatWorkerRotationPolicy> | null;
}): SeatWorkerRotationPolicy {
  return { ...DEFAULT_SEAT_WORKER_ROTATION_POLICY, ...seat.workerRotation };
}

/** Schema bounds of the worker policy (packages/protocol seat.ts), mirrored on the inputs. */
export const WORKER_CONTEXT_MIN = 50;
export const WORKER_CONTEXT_MAX = 90;

/**
 * The editor's inline warnings (docs/features/worker-rotation.md, "Seat
 * setting"). They warn, never block: the flush adds a row write and pushes,
 * and the guard is max(threshold, 85%), so from 85 a landing no longer holds.
 */
export function workerRotationWarnings(contextPercent: number): string[] {
  const warnings: string[] = [];
  if (contextPercent > 80)
    warnings.push(
      'Above 80%, the flush turn itself uses context, so a worker may compact before it finishes handing over.',
    );
  if (contextPercent >= 85)
    warnings.push('At 85% or above, a called landing no longer delays rotation.');
  return warnings;
}

/**
 * A Workers row's meter caption. The count is this chat's completed
 * compactions (the rule counts them per generation, which for a worker that
 * has not rotated is the same chat). Unknown readings say so, never 0.
 */
export function workerContextText(
  context: { percent: number | null; compactions: number | null } | null,
  policy: SeatWorkerRotationPolicy,
): string {
  if (!context) return 'Context unknown';
  const percent = context.percent === null ? 'Context not reported' : `${context.percent}% context`;
  const compactions =
    context.compactions === null
      ? 'compactions not reported'
      : `${context.compactions} of ${policy.compactions} compactions`;
  return `${percent} · ${compactions}`;
}

/** Seat info's one-line description of the worker rotation rule. */
export function describeWorkerRotation(policy: SeatWorkerRotationPolicy): string {
  const triggers = `${policy.contextPercent}% context or after ${policy.compactions} compaction${policy.compactions === 1 ? '' : 's'}`;
  if (policy.mode === 'auto')
    return `Automatic at ${triggers}, at an idle boundary once the worker has run 30 minutes. Its PRs, Watches and timers move to the successor; the worker becomes read-only.`;
  if (policy.mode === 'manual')
    return `You start each rotation (Rotate in Workers, or Needs you); Mitzo shows it as due at ${triggers}.`;
  return 'Off: workers are never rotated automatically. Context and compactions stay visible, and Rotate still works.';
}
