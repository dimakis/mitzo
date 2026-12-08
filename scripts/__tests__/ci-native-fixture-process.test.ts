import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it } from 'vitest';
import { stopNativeFixtureProcess } from '../ci-native-fixture-process.mjs';

const roots: string[] = [];
const children: ChildProcess[] = [];
const groups: number[] = [];
const locked: string[] = [];
afterEach(() => {
  for (const child of children.splice(0))
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  for (const group of groups.splice(0))
    try {
      process.kill(-group, 'SIGKILL');
    } catch (error) {
      // ESRCH: the group already ended, the expected outcome.
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  for (const directory of locked.splice(0)) chmodSync(directory, 0o700);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Mirrors the native app-server: it writes its home inside the fixture root
 * while handling SIGTERM, so removing the root before exit races that write. */
async function writerOnTerm(root: string, ignoreTerm = false) {
  const program = ignoreTerm
    ? `process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);`
    : `const { mkdirSync, writeFileSync } = require('node:fs');
       process.on('SIGTERM', () => setTimeout(() => {
         mkdirSync(process.argv[1] + '/home/sessions', { recursive: true });
         writeFileSync(process.argv[1] + '/home/sessions/flushed', 'late');
         process.exit(0);
       }, 300));
       console.log('ready'); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['-e', program, root], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.push(child);
  await once(child.stdout!, 'data');
  return child;
}

it('removes the fixture root only after the native process has finished writing it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mitzo-native-cleanup-'));
  roots.push(root);
  const child = await writerOnTerm(root);
  await expect(stopNativeFixtureProcess(child, root)).resolves.toEqual({ graceful: true });
  expect(child.exitCode).toBe(0);
  // A kill-then-remove cleanup returns while the process is still shutting down;
  // its late write then recreates the root (or makes removal fail ENOTEMPTY).
  await delay(500);
  expect(existsSync(root)).toBe(false);
});

it('escalates to SIGKILL when the process ignores SIGTERM past the grace period', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mitzo-native-cleanup-'));
  roots.push(root);
  const child = await writerOnTerm(root, true);
  await expect(stopNativeFixtureProcess(child, root, { graceMs: 200 })).resolves.toEqual({
    graceful: false,
  });
  expect(child.signalCode).toBe('SIGKILL');
  expect(existsSync(root)).toBe(false);
});

it('removes the root when the process has already exited', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mitzo-native-cleanup-'));
  roots.push(root);
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  children.push(child);
  await once(child, 'exit');
  await expect(stopNativeFixtureProcess(child, root)).resolves.toEqual({ graceful: true });
  expect(existsSync(root)).toBe(false);
});

it('retires descendants that keep writing the root after the group leader exits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mitzo-native-cleanup-'));
  roots.push(root);
  // The leader starts a command that writes the fixture home every 20 ms, then
  // exits promptly on SIGTERM, as the app-server does with a running command.
  // The command ignores SIGTERM, so only the final group SIGKILL retires it.
  const writer = `const { mkdirSync, writeFileSync } = require('node:fs');
    process.on('SIGTERM', () => {});
    setInterval(() => {
      mkdirSync(process.argv[1] + '/home/sessions', { recursive: true });
      writeFileSync(process.argv[1] + '/home/sessions/' + Date.now(), 'x');
    }, 20);`;
  const leader = `const { spawn } = require('node:child_process');
    spawn(process.execPath, ['-e', ${JSON.stringify(writer)}, process.argv[1]], { stdio: 'ignore' });
    process.on('SIGTERM', () => process.exit(0));
    setTimeout(() => console.log('ready'), 200); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['-e', leader, root], {
    stdio: ['ignore', 'pipe', 'inherit'],
    detached: true,
  });
  children.push(child);
  groups.push(child.pid!);
  await once(child.stdout!, 'data');
  await expect(stopNativeFixtureProcess(child, root)).resolves.toEqual({ graceful: true });
  // Waiting for the leader alone leaves the command writing: the root reappears.
  await delay(300);
  expect(existsSync(root)).toBe(false);
});

it('removes the root without signalling when the spawn never produced a process', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mitzo-native-cleanup-'));
  roots.push(root);
  const child = spawn(join(root, 'missing-executable'), [], { stdio: 'ignore', detached: true });
  children.push(child);
  await once(child, 'error');
  expect(child.pid).toBeUndefined();
  await expect(stopNativeFixtureProcess(child, root)).resolves.toEqual({ graceful: true });
  expect(existsSync(root)).toBe(false);
});

it('reports the removal error code and the remaining fixture entries', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mitzo-native-cleanup-'));
  roots.push(root);
  const sealed = join(root, 'home', 'sealed');
  mkdirSync(sealed, { recursive: true });
  writeFileSync(join(sealed, 'state'), 'x');
  chmodSync(sealed, 0o500);
  locked.push(sealed);
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  children.push(child);
  await once(child, 'exit');
  const failure: NodeJS.ErrnoException = await stopNativeFixtureProcess(child, root, {
    removeRetries: 1,
    retryDelayMs: 1,
  }).then(
    () => {
      throw Error('Expected removal to fail');
    },
    (error: NodeJS.ErrnoException) => error,
  );
  // Node reports the unremovable child (EACCES/EPERM) or its parent (ENOTEMPTY,
  // macOS) depending on the platform; either way the code and entries are named.
  expect(failure.code).toMatch(/^(EACCES|EPERM|ENOTEMPTY)$/);
  expect(failure.message).toBe(
    `Fixture root removal failed (${failure.code}); remaining: home/sealed/state`,
  );
});
