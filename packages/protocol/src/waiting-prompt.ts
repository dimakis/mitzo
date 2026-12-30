import type { FinishedMessage } from './types.js';

/** Command ID prefixes admitted on behalf of timers, PR wakes, peer agents and
 * group deliveries. Every other queued ordinary command came from the operator. */
const AUTOMATED_COMMAND_PREFIXES = ['session-prompt:', 'agent-message:', 'collaboration'];
export function isOperatorCommandId(commandId: string) {
  return !AUTOMATED_COMMAND_PREFIXES.some((prefix) => commandId.startsWith(prefix));
}

/**
 * An operator prompt waiting behind another turn. It belongs in "Up next", not
 * in the transcript, until its own turn starts.
 *
 * `queued` alone is not enough: every accepted send passes through it, also to
 * an idle chat. The server records `behindTurn` with it when another command
 * was active or ahead, so every device and every reload agrees. Until that
 * arrives, the sending client knows it handed the prompt off during a turn.
 */
export function isWaitingPrompt(
  message: Pick<FinishedMessage, 'messageId'> & {
    role?: string;
    commandState?: string;
    queuedBehindTurn?: boolean;
    handedOffMidTurn?: boolean;
    steersMessageId?: string;
    agentMessage?: unknown;
    symposiumProvenance?: unknown;
  },
): boolean {
  if (
    message.role !== 'user' ||
    message.symposiumProvenance ||
    message.agentMessage ||
    message.steersMessageId ||
    !isOperatorCommandId(message.messageId)
  )
    return false;
  return (
    (message.commandState === 'queued' &&
      !!(message.queuedBehindTurn || message.handedOffMidTurn)) ||
    (message.commandState === 'sending' && !!message.handedOffMidTurn)
  );
}

/**
 * A prompt that waited takes its transcript position from the event that
 * started its turn. Returns that sequence when another row started in between;
 * otherwise its original position is already correct.
 */
export function waitedPromptPosition(
  startedSeq: number | undefined,
  runningSeq: number,
  rows: ReadonlyArray<{ startedSeq?: number } | null | undefined>,
): number | undefined {
  if (startedSeq === undefined || startedSeq >= runningSeq) return undefined;
  return rows.some(
    (row) =>
      row?.startedSeq !== undefined && row.startedSeq > startedSeq && row.startedSeq < runningSeq,
  )
    ? runningSeq
    : undefined;
}
