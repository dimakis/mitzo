import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it } from 'vitest';
import { stopNativeFixtureProcess } from '../ci-native-fixture-process.mjs';

const roots: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0))
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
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
