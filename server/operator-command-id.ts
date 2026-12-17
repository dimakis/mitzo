/** Command ID prefixes admitted on behalf of timers, PR wakes, peer agents and
 * group deliveries. Every other queued ordinary command came from the operator. */
const AUTOMATED_COMMAND_PREFIXES = ['session-prompt:', 'agent-message:', 'collaboration'];
export function isOperatorCommandId(commandId: string) {
  return !AUTOMATED_COMMAND_PREFIXES.some((prefix) => commandId.startsWith(prefix));
}
