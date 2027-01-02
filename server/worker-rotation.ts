import {
  SEAT_WORKER_RECENT_TURN_MS,
  SEAT_WORKER_ROTATION_HOLD_MS,
  type SeatLedgerEntryData,
} from '@mitzo/protocol';
import type { SeatTermLaunchInspection } from './seat-rotation.js';

/**
 * Worker rotation rules (docs/features/worker-rotation.md, slice S3a). The
 * rotation machine is SeatRotationService's; this module holds the parts only
 * a worker subject has: eligibility, the flush prompt and the hold's deferral
 * rule. All pure.
 */

/** Needs you id prefix of a worker due under a manual policy; the dismiss route
 * refuses it. */
export const WORKER_ROTATION_DUE_ITEM_PREFIX = 'worker-rotation-due:';

export type WorkerIneligibility = 'chat_missing' | 'term' | 'retired' | 'nothing_pending';

/**
 * A worker row is rotated only when its chat exists, is not a term anywhere,
 * is not retired, and has something a successor would continue: an active PR
 * Watch subscription, a live timer, an open owned merge-queue row or a turn in
 * the last 24 h. An idle worker with nothing pending is shown as due instead.
 */
export function workerEligibility(input: {
  chatExists: boolean;
  termAnywhere: boolean;
  retired: boolean;
  prWatch: number;
  liveTimers: number;
  ownedMergeQueueRows: number;
  lastTurnAt: number | null;
  now: number;
}): { eligible: true; reason: null } | { eligible: false; reason: WorkerIneligibility } {
  if (!input.chatExists) return { eligible: false, reason: 'chat_missing' };
  if (input.termAnywhere) return { eligible: false, reason: 'term' };
  if (input.retired) return { eligible: false, reason: 'retired' };
  const recent =
    input.lastTurnAt !== null && input.now - input.lastTurnAt <= SEAT_WORKER_RECENT_TURN_MS;
  if (input.prWatch > 0 || input.liveTimers > 0 || input.ownedMergeQueueRows > 0 || recent)
    return { eligible: true, reason: null };
  return { eligible: false, reason: 'nothing_pending' };
}

const flat = (value: string, max = 200) => {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

/**
 * The one host prompt of the flush step. It asks the worker to push local
 * work to a handover branch (never a PR branch: that would move the PR's head
 * and void a recorded landing) and to write its Workers row, then end the
 * turn. Row text is quoted as data.
 */
export function buildWorkerFlushPrompt(input: {
  seatTitle: string;
  role: string;
  handoverId: string;
  reason: string;
  landing?: SeatLedgerEntryData['workers']['landing'];
}): string {
  const branch = `handover/${input.handoverId}/<branch>`;
  return [
    `Mitzo is rotating you · worker "${flat(input.role, 120)}" of ${flat(input.seatTitle, 80)} · handover ${input.handoverId}`,
    `Why: ${flat(input.reason)}. A successor chat continues your work from your Workers row.`,
    '',
    'Start no new work in this turn: no update-branch, rerun or merge, and no new task.',
    '',
    `1. Push every local-only commit, and any uncommitted work as one WIP commit, to \`${branch}\` for each working branch. Never force-push and never target a protected branch.`,
    '   Never push to a PR branch during a rotation: that changes the PR head, starts a new CI and Centaur cycle and voids the recorded landing. Your successor decides whether to move those commits onto the PR branch.',
    '2. Update your Workers row with the Ledger tool (action append, ledger workers): `lastReport`, `nextStep`, `prs`, `branches` (repo, branch, remote head, and handoverBranch/handoverHead when you pushed one), `landing` (unchanged if a landing turn is open; clear it only if the PR merged or you handed it back) and `openFindings` (found but not yet reported to the term).',
    '3. End the turn.',
    ...(input.landing
      ? [
          '',
          `Recorded landing (data, keep it accurate): ${flat(JSON.stringify(input.landing), 600)}`,
        ]
      : []),
  ].join('\n');
}

/**
 * Whether a held predecessor is released (`defer`) or stays held (`hold`).
 * Deferral needs proof that no successor can still appear: no launch was ever
 * started, or the launcher's `inspect` says `resumable`. Any other state may
 * still commit (`in_flight`, an admitted command) or proves nothing
 * (`blocked`), so the hold stays until commit or the operator's Cancel rotation.
 */
export function workerHoldDeferral(input: {
  heldSince: number;
  now: number;
  launch: { started: boolean; inspection?: SeatTermLaunchInspection['state'] };
}): 'hold' | 'defer' {
  if (input.now - input.heldSince < SEAT_WORKER_ROTATION_HOLD_MS) return 'hold';
  if (!input.launch.started) return 'defer';
  return input.launch.inspection === 'resumable' ? 'defer' : 'hold';
}
