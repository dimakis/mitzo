import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../logger.js', () => ({ createLogger: () => ({ warn }) }));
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

it('returns before a tree is deleted, then removes only that tree', async () => {
  const tree = join(root, 'scratch');
  mkdirSync(join(tree, 'nested'), { recursive: true });
  writeFileSync(join(tree, 'nested', 'file'), 'x');
  writeFileSync(join(root, 'sibling'), 'kept');
  removeTemporaryTree(tree);
  // Deletion inside this call would hold the server's event loop.
  expect(existsSync(join(tree, 'nested', 'file'))).toBe(true);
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
        expect.objectContaining({ code: 'sdk_temporary_cleanup_failed', path: tree, exitCode: 1 }),
      ),
    5_000,
  );
});
