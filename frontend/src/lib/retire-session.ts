import { sessionRoutes } from '@mitzo/client';
import { apiFetch } from './api-fetch';

/** A retirement or Reopen step the server could not finish (it is in the receipt). */
export interface RetirementStepFailure {
  stage: string;
  code: string;
}

/** What the server applied. A non-empty `failures` is not success. */
export interface RetirementResult {
  failures: RetirementStepFailure[];
  /** Retire: the chat was running a turn, which finishes (not interrupted). */
  whileRunning: boolean;
  /** Reopen: PR Watches retirement stopped that stay stopped. */
  stoppedWatches: number;
  /** Reopen: timers still paused (uncertain last check, or other chat retired). */
  heldTimers: number;
}

const STAGES: Record<string, string> = {
  timers: 'pausing its timers and queued prompts',
  watches: 'stopping its PR Watches',
  notify: 'refreshing the chat list',
};

/** "pausing its timers and queued prompts (prompt_queue_unavailable)", … */
export function describeRetirementFailures(failures: RetirementStepFailure[]): string {
  return failures.map((f) => `${STAGES[f.stage] ?? f.stage} (${f.code})`).join('; ');
}

/**
 * Retire a chat (it stops: no timers, queued prompts, PR wakes or peer
 * messages; hidden from the default list once idle; history kept) or Reopen
 * it. Throws with the server's message when the change was not applied.
 * Returns the receipt's failed steps: the change is applied (the fence
 * holds), but those steps did not finish. Retiring again repeats them.
 */
export async function setSessionRetired(
  sessionId: string,
  retired: boolean,
): Promise<RetirementResult> {
  const res = await apiFetch(
    retired ? sessionRoutes.retire(sessionId) : sessionRoutes.reopen(sessionId),
    { method: 'POST' },
  );
  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    failures?: RetirementStepFailure[];
    whileRunning?: boolean;
    stoppedWatches?: number;
    heldTimers?: string[];
  };
  if (!res.ok) throw new Error(data.error || (retired ? 'Retire failed' : 'Reopen failed'));
  return {
    failures: Array.isArray(data.failures) ? data.failures : [],
    whileRunning: data.whileRunning === true,
    stoppedWatches: typeof data.stoppedWatches === 'number' ? data.stoppedWatches : 0,
    heldTimers: Array.isArray(data.heldTimers) ? data.heldTimers.length : 0,
  };
}
