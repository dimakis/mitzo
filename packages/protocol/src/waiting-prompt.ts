import type { FinishedMessage } from './types.js';

/** Command ID prefixes admitted on behalf of timers, PR wakes, peer agents and
 * group deliveries. Every other queued ordinary command came from the operator. */
const AUTOMATED_COMMAND_PREFIXES = ['session-prompt:', 'agent-message:', 'collaboration'];
export function isOperatorCommandId(commandId: string) {
  return !AUTOMATED_COMMAND_PREFIXES.some((prefix) => commandId.startsWith(prefix));
}

/**
 * An operator prompt waiting behind the current turn. It belongs in "Up next",
 * not in the transcript, until its own turn starts.
 *
 * `queued` alone is not enough: every accepted send passes through it on the
 * sending client, and Codex records it for each command. A prompt waits when
 * the server recorded `queued` (unless this client sent it to an idle chat), or
 * when this client sent it during a turn and nothing has started it yet.
 */
export function isWaitingPrompt(
  message: Pick<FinishedMessage, 'messageId'> & {
    role?: string;
    commandState?: string;
    commandStateSeq?: number;
    sentWhileRunning?: boolean;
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
  if (message.sentWhileRunning)
    return message.commandState === 'sending' || message.commandState === 'queued';
  return (
    message.commandState === 'queued' &&
    message.commandStateSeq !== undefined &&
    message.sentWhileRunning !== false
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
