import { agentProcessCommand } from '../../agent-process-tier.js';

/** What a spawn actually runs: its command and arguments without the scheduling
 * clamp. Spawn wrappers must inspect this, or a guard that matches the executable
 * sees only the launcher. */
export function launchedCommand(
  command: string,
  argv: readonly string[] = [],
): { command: string; argv: readonly string[]; clamped: boolean } {
  const [launcher, [...prefix]] = agentProcessCommand('', []);
  prefix.pop();
  const clamped =
    command === launcher && prefix.every((argument, index) => argv[index] === argument);
  return clamped
    ? { command: argv[prefix.length], argv: argv.slice(prefix.length + 1), clamped }
    : { command, argv, clamped };
}
