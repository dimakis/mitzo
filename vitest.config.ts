import { configDefaults, defineConfig } from 'vitest/config';
import { availableParallelism } from 'node:os';
import { resolve } from 'path';
import CiUnitSequencer from './scripts/ci-unit-sequencer';

/** RFC 863 discard port on loopback: nothing listens, so a request fails fast. */
const TEST_DISCARD_URL = 'http://127.0.0.1:9';

export default defineConfig({
  resolve: {
    alias: {
      'vitest-environment-node-compatible-dom': resolve(
        __dirname,
        'tests/support/node-compatible-dom.ts',
      ),
      // Resolve workspace packages to local source (worktree-safe)
      '@mitzo/protocol/database-backup': resolve(
        __dirname,
        'packages/protocol/src/database-backup.ts',
      ),
      '@mitzo/protocol/telos-sqlite-owners': resolve(
        __dirname,
        'packages/protocol/src/telos-sqlite-owners.ts',
      ),
      '@mitzo/protocol/event-store': resolve(__dirname, 'packages/protocol/src/event-store.ts'),
      '@mitzo/protocol/collaboration-forward-custody': resolve(
        __dirname,
        'packages/protocol/src/collaboration-forward-custody.ts',
      ),
      '@mitzo/protocol/wire-catalog': resolve(__dirname, 'packages/protocol/src/wire-catalog.ts'),
      '@mitzo/protocol': resolve(__dirname, 'packages/protocol/src/index.ts'),
      '@mitzo/client/hooks': resolve(__dirname, 'packages/client/src/hooks/index.ts'),
      '@mitzo/client': resolve(__dirname, 'packages/client/src/index.ts'),
      '@mitzo/harness': resolve(__dirname, 'packages/harness/src/index.ts'),
      // With npm workspaces, deps are hoisted to root node_modules
      react: resolve(__dirname, 'node_modules/react'),
      'react-dom': resolve(__dirname, 'node_modules/react-dom'),
      'react-router-dom': resolve(__dirname, 'node_modules/react-router-dom'),
      '@testing-library/react': resolve(__dirname, 'node_modules/@testing-library/react'),
      '@testing-library/jest-dom': resolve(__dirname, 'node_modules/@testing-library/jest-dom'),
      '@testing-library/user-event': resolve(__dirname, 'node_modules/@testing-library/user-event'),
    },
  },
  test: {
    // Several agents run suites on one host beside the live service, so a local
    // run leaves it cores and memory. CI runners are dedicated and keep Vitest's
    // default. `--maxWorkers` or VITEST_MAX_WORKERS overrides this.
    ...(process.env.CI
      ? {}
      : { maxWorkers: Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2))) }),
    // Removes inherited service/credential variables and points REPO_PATH and
    // HOME at per-run temporary directories before any worker starts.
    globalSetup: [resolve(__dirname, 'tests/support/isolated-test-environment.ts')],
    // Every worker refuses loopback connections to live local service ports.
    // Each test also records its resolved timeout for the CI duration budget.
    // Under a CI step deadline, a stuck worker answers SIGUSR2 with a Node report.
    setupFiles: [
      resolve(__dirname, 'tests/support/live-service-port-guard.ts'),
      resolve(__dirname, 'tests/support/test-timeout-meta.ts'),
      resolve(__dirname, 'tests/support/ci-hang-report.ts'),
    ],
    sequence: { sequencer: CiUnitSequencer },
    // The native/configuration adapter reads literal values from the shared
    // stylesheet; do not replace its ?raw import with Vitest's empty CSS stub.
    css: { include: [/tokens\.css/] },
    exclude: [
      ...configDefaults.exclude,
      '**/dist/**', // Workspace builds emit test copies; run their source only.
      '**/.claude/worktrees/**',
      '**/.cursor/worktrees/**',
      'tests/browser/**',
      'tests/offline/**',
    ],
    env: {
      NODE_ENV: 'test',
      // Model metadata is offline test data; tests never fetch the public catalog.
      MITZO_MODEL_LIMITS_CATALOG_FILE: resolve(
        __dirname,
        'server/__tests__/fixtures/empty-model-limits.json',
      ),
      // The free-space floor reads the host volume; suites that only allocate
      // test workspaces must not fail on a nearly full dev disk. Floor tests set it.
      MITZO_DISK_FLOOR_GB: '0',
      // Runtimes never clone the host's real dependency store into test
      // workspaces. Build-cache tests pass their own fake store.
      MITZO_WORKSPACE_BUILD_CACHES: 'off',
      AUTH_PASSPHRASE: 'test-passphrase-for-vitest',
      AUTH_SECRET: 'test-secret-that-is-definitely-long-enough-for-hs256',
      COOKIE_MAX_AGE_HOURS: '1',
      // Local host services default to fixed localhost ports, where the
      // developer's live services listen. Tests point them at the discard
      // port; suites that exercise a service set their own fake. Guarded by
      // server/__tests__/test-service-defaults.test.ts.
      CONTEXGIN_URL: TEST_DISCARD_URL,
      YAPPER_PROXY_TARGET: TEST_DISCARD_URL,
      CENTAUR_URL: TEST_DISCARD_URL,
    },
  },
});
