import type { SessionRetirement } from '@mitzo/protocol';
import { createLogger } from './logger.js';

const log = createLogger('chat-retirement');

/**
 * Retire a chat (the operator's Retire, or the seat closing a worker's row)
 * and Reopen it. Retired, a chat accepts no timers, queued prompts, PR wakes or
 * peer messages, and leaves the default chat list once idle; its history, its
 * Watches' evidence and its timers are kept (paused, not deleted).
 *
 * The retirement mark on session metadata is written first: it is the fence
 * the prompt queue and AgentCommunication read, so nothing new is admitted
 * from that moment. Timers and queued prompts are then paused and cancelled,
 * and its PR Watches stopped (reversibly). A failed later step is reported in
 * the receipt and logged; the fence still holds. Reopen clears the mark, then
 * resumes exactly the timers retirement paused (one whose last check is still
 * uncertain stays paused, reported as held). It does not restart Watches,
 * since another chat may own those PRs now, and a stopped Watch stays stopped
 * even when the chat pushes again: the receipt reports how many remain
 * stopped so the operator can restart those the chat still owns.
 */
export interface ChatRetirementDeps {
  events: {
    getSession(id: string): { retired?: SessionRetirement | null } | null;
    setSessionRetirement(id: string, retired: SessionRetirement | null): boolean;
  };
  /** The prompt queue, when it is running. */
  prompts(): {
    retireSession(id: string, now?: number): string[];
    reopenSession(id: string, now?: number): { resumed: string[]; held: string[] };
  } | null;
  /** Stop the chat's PR Watches reversibly (PR Watch `stopped`). */
  stopWatches(id: string): void;
  /** How many of the chat's PR Watches are stopped (not finished, not retired). */
  stoppedWatches(id: string): number;
  /** The chat list and seat views changed. */
  changed?(id: string): void;
  now?(): number;
}

export interface ChatRetirementStepFailure {
  stage: 'timers' | 'watches' | 'notify';
  code: string;
}

export type ChatRetirementReceipt =
  | {
      status: 'retired' | 'already_retired';
      retired: SessionRetirement;
      pausedTimers: string[];
      failures: ChatRetirementStepFailure[];
    }
  | { status: 'unavailable' };

export type ChatReopenReceipt =
  | {
      status: 'reopened';
      resumedTimers: string[];
      /** Paused still: their last check's receipt is uncertain. */
      heldTimers: string[];
      /** PR Watches left stopped; restart those the chat still owns. */
      stoppedWatches: number;
      failures: ChatRetirementStepFailure[];
    }
  | { status: 'not_retired' | 'unavailable' };

export function createChatRetirement(deps: ChatRetirementDeps) {
  const now = () => deps.now?.() ?? Date.now();
  const step = (
    failures: ChatRetirementStepFailure[],
    stage: ChatRetirementStepFailure['stage'],
    chatId: string,
    run: () => void,
  ) => {
    try {
      run();
    } catch (error) {
      const code =
        error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'step_failed';
      failures.push({ stage, code });
      log.error('Chat retirement step failed', {
        stage: `retire_${stage}`,
        code,
        conversationId: chatId,
        errorName: error instanceof Error ? error.constructor.name : typeof error,
      });
    }
  };
  return {
    isRetired(chatId: string): boolean {
      return !!deps.events.getSession(chatId)?.retired;
    },
    retire(chatId: string, by: SessionRetirement['by']): ChatRetirementReceipt {
      const meta = deps.events.getSession(chatId);
      if (!meta) return { status: 'unavailable' };
      const failures: ChatRetirementStepFailure[] = [];
      const existing = meta.retired ?? null;
      const retired = existing ?? { at: now(), by };
      if (!existing && !deps.events.setSessionRetirement(chatId, retired))
        return { status: 'unavailable' };
      // Repeated on an already retired chat too: it finishes a retirement
      // whose later steps failed, and is idempotent otherwise.
      let pausedTimers: string[] = [];
      step(failures, 'timers', chatId, () => {
        const prompts = deps.prompts();
        // Without the queue nothing was paused: say so, never apparent success.
        if (!prompts) throw Error('prompt_queue_unavailable');
        pausedTimers = prompts.retireSession(chatId, now());
      });
      step(failures, 'watches', chatId, () => deps.stopWatches(chatId));
      step(failures, 'notify', chatId, () => deps.changed?.(chatId));
      log.info('Chat retired', {
        stage: 'retire',
        code: existing ? 'chat_already_retired' : 'chat_retired',
        conversationId: chatId,
        by: retired.by,
        pausedTimers: pausedTimers.length,
        failures: failures.map((f) => f.stage),
      });
      return {
        status: existing ? 'already_retired' : 'retired',
        retired,
        pausedTimers,
        failures,
      };
    },
    reopen(chatId: string): ChatReopenReceipt {
      const meta = deps.events.getSession(chatId);
      if (!meta) return { status: 'unavailable' };
      if (!meta.retired) return { status: 'not_retired' };
      if (!deps.events.setSessionRetirement(chatId, null)) return { status: 'unavailable' };
      const failures: ChatRetirementStepFailure[] = [];
      let resumedTimers: string[] = [];
      let heldTimers: string[] = [];
      let stoppedWatches = 0;
      step(failures, 'timers', chatId, () => {
        const prompts = deps.prompts();
        if (!prompts) throw Error('prompt_queue_unavailable');
        ({ resumed: resumedTimers, held: heldTimers } = prompts.reopenSession(chatId, now()));
      });
      step(failures, 'watches', chatId, () => {
        stoppedWatches = deps.stoppedWatches(chatId);
      });
      step(failures, 'notify', chatId, () => deps.changed?.(chatId));
      log.info('Chat reopened', {
        stage: 'reopen',
        code: 'chat_reopened',
        conversationId: chatId,
        resumedTimers: resumedTimers.length,
        heldTimers: heldTimers.length,
        stoppedWatches,
        failures: failures.map((f) => f.stage),
      });
      return { status: 'reopened', resumedTimers, heldTimers, stoppedWatches, failures };
    },
  };
}
export type ChatRetirement = ReturnType<typeof createChatRetirement>;
