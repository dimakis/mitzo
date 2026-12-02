// Vitest globalSetup: runs in the main process before workers are created, so
// every worker and child process inherits only the isolated environment.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolatedEnvironment } from '../../scripts/lib/test-environment.mjs';

export default function setup() {
  // Physical path: a lexical /var alias would differ from realpath-based fixtures.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mitzo-vitest-')));
  const home = join(root, 'home');
  const repoPath = join(root, 'repo');
  mkdirSync(home);
  mkdirSync(repoPath);
  const isolated = isolatedEnvironment(process.env, { home, repoPath });
  for (const name of Object.keys(process.env)) if (!(name in isolated)) delete process.env[name];
  Object.assign(process.env, isolated);
  return () => {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      // A leftover temp directory must not mask test results; keep it visible.
      console.warn(
        JSON.stringify({
          stage: 'test_environment_cleanup',
          code: (error as NodeJS.ErrnoException).code ?? 'cleanup_failed',
          path: root,
        }),
      );
    }
  };
}
