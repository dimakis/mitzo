import { spawn } from 'node:child_process';
import type { Socket } from 'node:net';
import { agentProcessCommand } from './agent-process-tier.js';
import { createLogger } from './logger.js';

const log = createLogger('temporary-tree-removal');
const MAX_ERROR_BYTES = 4096;

/** The first system error rm reported, without the agent's file names. */
function removalCause(stderr: string): string | undefined {
  return /: ([A-Z][A-Za-z -]{2,60})$/m.exec(stderr)?.[1];
}

/** Delete an agent's scratch tree outside the server process.
 *
 * An agent can leave whole workspaces here: hundreds of thousands of files.
 * rmSync stops every chat until the last one is gone, and fs.promises.rm fills
 * the shared libuv pool, which delays every other file read just as long. The
 * child has its own process group, but launchd can still stop it together with
 * the server, which leaves the rest of the tree on disk. */
export function removeTemporaryTree(path: string): void {
  let reported = false;
  const failed = (detail: Record<string, unknown>) => {
    // A failed spawn emits both `error` and `close`; the first names the cause.
    if (reported) return;
    reported = true;
    log.warn('SDK temporary cleanup failed', {
      stage: 'sdk_cleanup',
      code: 'sdk_temporary_cleanup_failed',
      path,
      ...detail,
    });
  };
  try {
    const child = spawn(...agentProcessCommand('/bin/rm', ['-rf', '--', path]), {
      detached: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.once('error', (err) => failed({ err }));
    let stderr = '';
    // Always drained, so rm never blocks on a full pipe; only the start is kept.
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < MAX_ERROR_BYTES) stderr = (stderr + chunk).slice(0, MAX_ERROR_BYTES);
    });
    child.stderr.once('error', (err) => failed({ err }));
    child.once('close', (exitCode, signal) => {
      if (exitCode !== 0) failed({ exitCode, signal, cause: removalCause(stderr) });
    });
    child.unref();
    (child.stderr as Socket).unref();
  } catch (err) {
    failed({ err });
  }
}
