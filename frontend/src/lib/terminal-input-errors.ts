/** Rejected before dispatch because the terminal is not connected. */
export const TERMINAL_INPUT_NOT_CONNECTED = 'terminal_input_not_connected';
/** Rejected before dispatch because earlier input is still being delivered. */
export const TERMINAL_INPUT_BACKLOGGED = 'terminal_input_backlogged';

export class TerminalInputRejected extends Error {
  constructor(
    readonly code: typeof TERMINAL_INPUT_NOT_CONNECTED | typeof TERMINAL_INPUT_BACKLOGGED,
  ) {
    super(code);
  }
}

/** What happened to input the operator typed, phrased for the terminal page. */
export function terminalInputFailureMessage(cause: unknown): string {
  if (cause instanceof TerminalInputRejected)
    return cause.code === TERMINAL_INPUT_BACKLOGGED
      ? 'Input is arriving faster than the terminal accepts it. That input was not sent.'
      : 'Terminal is not connected. That input was not sent.';
  return 'Input was not acknowledged. Check the terminal before retrying.';
}
