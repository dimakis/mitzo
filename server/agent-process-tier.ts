import { accessSync, constants } from 'node:fs';
import { isAbsolute } from 'node:path';

/** Launch an agent process one macOS scheduling tier below the server.
 *
 * launchd starts the server as Interactive (com.mitzo.server.plist) and children
 * inherit its tier, so an agent's full test run would otherwise compete with the
 * server's event loop as an equal and stall every chat. Descendants inherit the
 * clamp. It only yields under contention: agents still use every idle core.
 * `nice` is not enough on macOS; it does not protect a busy peer in the same tier.
 * taskpolicy execs the target, so its pid, descriptors, signals and exit status
 * are the target's own. */
export function agentProcessCommand(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): [string, string[]] {
  return platform === 'darwin'
    ? ['/usr/sbin/taskpolicy', ['-c', 'utility', command, ...args]]
    : [command, [...args]];
}

/** taskpolicy's exit status when it could not start the target. */
const TASKPOLICY_LAUNCH_FAILED = 66;

/** The error a direct spawn would have raised for a target taskpolicy could not
 * start. Undefined when the target itself may have exited with that status. */
export function agentLaunchFailure(command: string, exitCode: number | null): Error | undefined {
  if (exitCode !== TASKPOLICY_LAUNCH_FAILED || !isAbsolute(command)) return undefined;
  try {
    accessSync(command, constants.X_OK);
    return undefined;
  } catch (error) {
    return error as Error;
  }
}
