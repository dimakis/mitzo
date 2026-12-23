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
 * the receipt and logged; the fence still holds, and retiring again repeats
 * the steps. A turn already running is not interrupted: it finishes (it may
 * still push or merge), and the receipt and log say so (`whileRunning`).
 * Reopen clears the mark, then resumes exactly the timers retirement paused
 * (one whose last check is still uncertain, or whose other chat is still
 * retired, stays paused, reported as held). It does not restart Watches,
 * since another chat may own those PRs now: the receipt reports how many of
 * the Watches retirement stopped remain stopped, so the operator can restart
 * those the chat still owns.
 */
export interface ChatRetirementDeps {
  events: {
    getSession(id: string): { retired?: SessionRetirement | null } | null;
    setSessionRetirement(id: string, retired: SessionRetirement | null): boolean;
    /** The PR Watches retirement stopped (kept with the mark; Reopen clears it). */
    retiredWatches(id: string): string[];
    setRetiredWatches(id: string, ids: string[]): void;
  };
  /** The prompt queue, when it is running. */
  prompts(): {
    retireSession(id: string, now?: number): string[];
    reopenSession(id: string, now?: number): { resumed: string[]; held: string[] };
  } | null;
  watches: {
    /** The chat's Watches a stop would pause (watching, not already paused or finished). */
    running(id: string): string[];
    /** Stop the chat's PR Watches reversibly (PR Watch `stopped`). */
    stop(id: string): void;
    /** How many of these Watches are still stopped (paused, not superseded). */
    stillStopped(id: string, ids: string[]): number;
  };
  /** Whether the chat is running a turn now (it is not interrupted). */
  isBusy?(id: string): boolean;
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
      /** The chat was running a turn: it finishes that turn (not interrupted). */
      whileRunning: boolean;
      failures: ChatRetirementStepFailure[];
    }
  | { status: 'unavailable' };

export type ChatReopenReceipt =
  | {
      status: 'reopened';
      resumedTimers: string[];
      /** Paused still: their last check's receipt is uncertain, or their other chat is retired. */
      heldTimers: string[];
      /** PR Watches retirement stopped that remain stopped; restart those the chat still owns. */
      stoppedWatches: number;
      failures: ChatRetirementStepFailure[];
    }
  | { status: 'not_retired' | 'unavailable' };

/** A seat retirement left a step undone; thrown so the seat retries it. */
export class ChatRetirementIncomplete extends Error {
  constructor(readonly failures: ChatRetirementStepFailure[]) {
    super(`retire_incomplete:${failures.map((f) => `${f.stage}=${f.code}`).join(',')}`);
    this.name = 'ChatRetirementIncomplete';
  }
}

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
  const busy = (chatId: string) => {
    try {
      return !!deps.isBusy?.(chatId);
    } catch (error) {
      log.warn('Chat activity could not be read during retirement', {
        stage: 'retire',
        code: 'chat_activity_unreadable',
        conversationId: chatId,
        errorName: error instanceof Error ? error.constructor.name : typeof error,
      });
      return false;
    }
  };
  const retire = (chatId: string, by: SessionRetirement['by']): ChatRetirementReceipt => {
    const meta = deps.events.getSession(chatId);
    if (!meta) return { status: 'unavailable' };
    const failures: ChatRetirementStepFailure[] = [];
    const existing = meta.retired ?? null;
    const retired = existing ?? { at: now(), by };
    if (!existing && !deps.events.setSessionRetirement(chatId, retired))
      return { status: 'unavailable' };
    const whileRunning = busy(chatId);
    // Repeated on an already retired chat too: it finishes a retirement
    // whose later steps failed, and is idempotent otherwise.
    let pausedTimers: string[] = [];
    step(failures, 'timers', chatId, () => {
      const prompts = deps.prompts();
      // Without the queue nothing was paused: say so, never apparent success.
      if (!prompts) throw Error('prompt_queue_unavailable');
      pausedTimers = prompts.retireSession(chatId, now());
    });
    step(failures, 'watches', chatId, () => {
      // Only Watches this retirement stops are Reopen's to report: one the
      // user had already paused is not overstated as stopped by retirement.
      const running = deps.watches.running(chatId);
      if (running.length) {
        const kept = deps.events.retiredWatches(chatId);
        deps.events.setRetiredWatches(chatId, [...new Set([...kept, ...running])]);
      }
      deps.watches.stop(chatId);
    });
    step(failures, 'notify', chatId, () => deps.changed?.(chatId));
    const fields = {
      stage: 'retire',
      conversationId: chatId,
      by: retired.by,
      pausedTimers: pausedTimers.length,
      failures: failures.map((f) => `${f.stage}:${f.code}`),
    };
    if (whileRunning)
      // The fence admits nothing new, but the running turn finishes (it may
      // push or merge): visible, never silent.
      log.warn('Chat retired while running a turn; that turn is not interrupted', {
        ...fields,
        code: 'retired_while_running',
      });
    else
      log.info('Chat retired', {
        ...fields,
        code: existing ? 'chat_already_retired' : 'chat_retired',
      });
    return {
      status: existing ? 'already_retired' : 'retired',
      retired,
      pausedTimers,
      whileRunning,
      failures,
    };
  };
  const reopen = (chatId: string): ChatReopenReceipt => {
    const meta = deps.events.getSession(chatId);
    if (!meta) return { status: 'unavailable' };
    if (!meta.retired) return { status: 'not_retired' };
    let stoppedIds: string[] = [];
    const failures: ChatRetirementStepFailure[] = [];
    step(failures, 'watches', chatId, () => {
      stoppedIds = deps.events.retiredWatches(chatId);
    });
    if (!deps.events.setSessionRetirement(chatId, null)) return { status: 'unavailable' };
    let resumedTimers: string[] = [];
    let heldTimers: string[] = [];
    let stoppedWatches = 0;
    step(failures, 'timers', chatId, () => {
      const prompts = deps.prompts();
      if (!prompts) throw Error('prompt_queue_unavailable');
      ({ resumed: resumedTimers, held: heldTimers } = prompts.reopenSession(chatId, now()));
    });
    step(failures, 'watches', chatId, () => {
      stoppedWatches = stoppedIds.length ? deps.watches.stillStopped(chatId, stoppedIds) : 0;
    });
    step(failures, 'notify', chatId, () => deps.changed?.(chatId));
    const fields = {
      stage: 'reopen',
      conversationId: chatId,
      resumedTimers: resumedTimers.length,
      heldTimers: heldTimers.length,
      stoppedWatches,
      failures: failures.map((f) => `${f.stage}:${f.code}`),
    };
    if (failures.length)
      log.error('Chat reopened with steps undone', { ...fields, code: 'chat_reopen_incomplete' });
    else log.info('Chat reopened', { ...fields, code: 'chat_reopened' });
    return { status: 'reopened', resumedTimers, heldTimers, stoppedWatches, failures };
  };
  return {
    isRetired(chatId: string): boolean {
      return !!deps.events.getSession(chatId)?.retired;
    },
    retire,
    reopen,
    /**
     * The seat closing a worker's row. 'gone': the chat no longer exists
     * (final). Throws ChatRetirementIncomplete when a step failed, so the seat
     * retries it (retiring again repeats the steps).
     */
    retireForSeat(chatId: string): 'retired' | 'gone' {
      const receipt = retire(chatId, 'seat');
      if (receipt.status === 'unavailable') return 'gone';
      if (receipt.failures.length) throw new ChatRetirementIncomplete(receipt.failures);
      return 'retired';
    },
    /**
     * The seat re-adding a worker it retired: Reopen it. A chat the operator
     * retired stays retired ('not_seat_retired'): only the operator reopens it.
     * Failed steps are logged by reopen and returned (Reopen is not repeatable:
     * the mark is already cleared).
     */
    reopenForSeat(
      chatId: string,
    ):
      | { status: 'reopened'; failures: ChatRetirementStepFailure[] }
      | { status: 'not_seat_retired' | 'gone' } {
      const meta = deps.events.getSession(chatId);
      if (!meta) return { status: 'gone' };
      if (meta.retired?.by !== 'seat') return { status: 'not_seat_retired' };
      const receipt = reopen(chatId);
      if (receipt.status !== 'reopened')
        return { status: receipt.status === 'unavailable' ? 'gone' : 'not_seat_retired' };
      return { status: 'reopened', failures: receipt.failures };
    },
  };
}
export type ChatRetirement = ReturnType<typeof createChatRetirement>;
