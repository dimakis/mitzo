import { rmSync } from 'node:fs';

/** Stand-in for temporary-tree-removal in suites whose every spawn is a fake:
 * a faked `rm` would leave each scratch directory behind. */
export function removeTemporaryTree(path: string): void {
  rmSync(path, { recursive: true, force: true });
}
