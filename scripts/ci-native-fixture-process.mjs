import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout, clearTimeout } from 'node:timers';

/** Signal the child's own process group when it leads one (spawned with
 * `detached: true`), otherwise the child alone. A group that already ended is
 * not an error. */
function signal(child, name) {
  try {
    process.kill(-child.pid, name);
    return;
  } catch (error) {
    if (error?.code !== 'ESRCH' && error?.code !== 'EPERM') throw error;
  }
  child.kill(name);
}

/** Relative entries still present below root, bounded, for a removal failure.
 * The fixture root is synthetic; never pass a real home or workspace. */
export function remainingFixtureEntries(root, limit = 20) {
  const found = [];
  const walk = (directory, prefix) => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      found.push(`${prefix || '.'} (${error?.code ?? 'unreadable'})`);
      return;
    }
    for (const entry of entries) {
      if (found.length >= limit) return;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(directory, entry.name), relative);
      else found.push(relative);
    }
  };
  walk(root, '');
  return found;
}

/** Stop a fixture-owned native process tree, then remove its synthetic root.
 *
 * SIGTERM is a request: the native app-server keeps writing its own home
 * (inside the fixture root) while it shuts down, and commands it started can
 * outlive it. Removing the root while any of them still writes fails with
 * ENOTEMPTY even when every assertion passed. Spawn the server with
 * `detached: true` so it leads a process group; this stops the whole group:
 * SIGTERM, wait for the leader within a grace period, then SIGKILL the group so
 * no descendant keeps writing. Removal then retries with linear backoff. A
 * removal failure still throws, carrying its code and remaining entries. */
export async function stopNativeFixtureProcess(
  child,
  root,
  { graceMs = 5000, removeRetries = 10, retryDelayMs = 100 } = {},
) {
  let graceful = true;
  // Signal only a process that started and has not been reaped: a failed spawn
  // has no pid, and a long-exited leader's pid/group id may have been reused.
  const owned =
    Number.isSafeInteger(child.pid) && child.exitCode === null && child.signalCode === null;
  if (owned) {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    signal(child, 'SIGTERM');
    let timer;
    graceful = await Promise.race([
      exited.then(() => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), graceMs);
      }),
    ]);
    clearTimeout(timer);
    if (!graceful) {
      signal(child, 'SIGKILL');
      await exited;
    }
    // The leader we just stopped has exited; retire any descendant still in
    // its group before that group id can be reused.
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if (error?.code !== 'ESRCH' && error?.code !== 'EPERM') throw error;
    }
  }
  try {
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: removeRetries,
      retryDelay: retryDelayMs,
    });
  } catch (error) {
    throw Object.assign(
      new Error(
        `Fixture root removal failed (${error?.code ?? 'unknown'}); remaining: ` +
          (remainingFixtureEntries(root).join(', ') || 'none'),
        { cause: error },
      ),
      { code: error?.code },
    );
  }
  return { graceful };
}
