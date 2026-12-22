import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../logger.js', () => ({ createLogger: () => ({ warn }) }));
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
import { removeTemporaryTree } from '../temporary-tree-removal.js';

let root: string;
beforeEach(() => {
  warn.mockReset();
  root = mkdtempSync(join(tmpdir(), 'mitzo-tree-removal-'));
});
afterEach(() => {
  chmodSync(root, 0o700);
  rmSync(root, { recursive: true, force: true });
});

it('leaves the deletion to the child instead of holding the event loop', () => {
  const tree = join(root, 'scratch');
  mkdirSync(tree);
  const stderr = Object.assign(new PassThrough(), { unref: vi.fn() });
  const child = Object.assign(new EventEmitter(), { stderr, unref: vi.fn() });
  vi.mocked(spawn).mockReturnValueOnce(child as never);
  removeTemporaryTree(tree);
  expect(existsSync(tree)).toBe(true);
  expect(child.unref).toHaveBeenCalledOnce();
  expect(stderr.unref).toHaveBeenCalledOnce();
});

it('removes only the given tree', async () => {
  const tree = join(root, 'scratch');
  mkdirSync(join(tree, 'nested'), { recursive: true });
  writeFileSync(join(tree, 'nested', 'file'), 'x');
  writeFileSync(join(root, 'sibling'), 'kept');
  removeTemporaryTree(tree);
  await vi.waitFor(() => expect(existsSync(tree)).toBe(false), 5_000);
  expect(existsSync(join(root, 'sibling'))).toBe(true);
  expect(warn).not.toHaveBeenCalled();
});

it.skipIf(process.getuid?.() === 0)('reports a tree it could not remove', async () => {
  const tree = join(root, 'scratch');
  mkdirSync(tree);
  chmodSync(root, 0o500);
  removeTemporaryTree(tree);
  await vi.waitFor(
    () =>
      expect(warn).toHaveBeenCalledWith(
        'SDK temporary cleanup failed',
        expect.objectContaining({
          code: 'sdk_temporary_cleanup_failed',
          path: tree,
          exitCode: 1,
          cause: 'Permission denied',
        }),
      ),
    5_000,
  );
});
