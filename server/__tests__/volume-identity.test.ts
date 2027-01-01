import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setDeviceShift } from './fixtures/renumbered-volume.js';
import { currentIdentity } from '../volume-identity.js';

vi.mock('node:fs', async (original) =>
  (await import('./fixtures/renumbered-volume.js')).renumberedFs(await original()),
);
let root: string, path: string, recorded: { dev: number; ino: number };
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mitzo-volume-')));
  path = join(root, 'task');
  mkdirSync(path);
  const { dev, ino } = lstatSync(path);
  recorded = { dev, ino };
});
afterEach(() => {
  setDeviceShift(() => 0);
  rmSync(root, { recursive: true, force: true });
});

it('follows a renumbered volume and keeps the record’s number type', () => {
  expect(currentIdentity(path, recorded)).toBe(recorded);
  setDeviceShift(() => 1);
  const { dev, ino } = recorded;
  expect(currentIdentity(path, recorded)).toEqual({ dev: dev + 1, ino });
  expect(currentIdentity(path, { dev: String(dev), ino: String(ino), mode: '7' })).toEqual({
    dev: String(dev + 1),
    ino: String(ino),
    mode: '7',
  });
  expect(currentIdentity(path, { dev: BigInt(dev), ino: BigInt(ino) }).dev).toBe(BigInt(dev + 1));
});
it.each([
  ['a replaced directory', () => (renameSync(path, `${path}-before`), mkdirSync(path))],
  ['a missing path', () => rmSync(path, { recursive: true })],
  [
    'a symlink to the original',
    () => (renameSync(path, `${path}-moved`), symlinkSync(`${path}-moved`, path)),
  ],
])('keeps the record, so the caller refuses, for %s', (_name, change) => {
  change();
  setDeviceShift(() => 1);
  expect(currentIdentity(path, recorded)).toBe(recorded);
});
it('keeps the record when another volume is mounted at the path', () => {
  setDeviceShift((current) => (current === path ? 1 : 0));
  expect(currentIdentity(path, recorded)).toBe(recorded);
});
it('keeps the record when the path now runs through a symlink', () => {
  renameSync(root, `${root}-moved`);
  symlinkSync(`${root}-moved`, root);
  setDeviceShift(() => 1);
  expect(currentIdentity(path, recorded)).toBe(recorded);
  unlinkSync(root);
  renameSync(`${root}-moved`, root);
});
