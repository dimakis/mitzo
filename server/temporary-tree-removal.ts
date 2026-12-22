import { spawn } from 'node:child_process';
import { agentProcessCommand } from './agent-process-tier.js';
import { createLogger } from './logger.js';

const log = createLogger('temporary-tree-removal');

/** Delete an agent's scratch tree outside the server process.
 *
 * An agent can leave whole workspaces here: hundreds of thousands of files.
 * rmSync stops every chat until the last one is gone, and fs.promises.rm fills
 * the shared libuv pool, which delays every other file read just as long. The
 * child is detached so a server restart does not interrupt it. */
export function removeTemporaryTree(path: string): void {
  const failed = (detail: Record<string, unknown>) =>
    log.warn('SDK temporary cleanup failed', {
      stage: 'sdk_cleanup',
      code: 'sdk_temporary_cleanup_failed',
      path,
      ...detail,
    });
  try {
    const child = spawn(...agentProcessCommand('/bin/rm', ['-rf', '--', path]), {
      detached: true,
      stdio: 'ignore',
    });
    child.once('error', (err) => failed({ err }));
    child.once('exit', (exitCode, signal) => {
      if (exitCode !== 0) failed({ exitCode, signal });
    });
    child.unref();
  } catch (err) {
    failed({ err });
  }
}
