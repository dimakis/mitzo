import { rmSync } from 'node:fs';
import { setTimeout, clearTimeout } from 'node:timers';

/** Stop a fixture-owned native process, then remove its synthetic root.
 *
 * SIGTERM is a request: the native app-server keeps writing its own home
 * (inside the fixture root) while it shuts down. Removing the root before it
 * exits races those writes and fails with ENOTEMPTY even when every assertion
 * passed. Wait for exit within a bounded grace period, escalate to SIGKILL, and
 * only then remove the root. Removal retries cover descendants that outlive
 * their parent by a moment. A removal failure still throws to the caller. */
export async function stopNativeFixtureProcess(
  child,
  root,
  { graceMs = 5000, removeRetries = 5, retryDelayMs = 100 } = {},
) {
  const running = () => child.exitCode === null && child.signalCode === null;
  let graceful = true;
  if (running()) {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    let timer;
    graceful = await Promise.race([
      exited.then(() => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), graceMs);
      }),
    ]);
    clearTimeout(timer);
    if (!graceful) {
      child.kill('SIGKILL');
      await exited;
    }
  }
  rmSync(root, {
    recursive: true,
    force: true,
    maxRetries: removeRetries,
    retryDelay: retryDelayMs,
  });
  return { graceful };
}
