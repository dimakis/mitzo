import { beforeEach } from 'vitest';

declare module '@vitest/runner' {
  interface TaskMeta {
    /** The test's resolved timeout, read by scripts/ci-unit-duration-budget.mjs. */
    timeoutMs?: number;
  }
}

// Reporters do not receive a test's timeout; record it so the unit duration
// budget can hold each test to a fraction of its own deadline.
beforeEach(({ task }) => {
  task.meta.timeoutMs = task.timeout;
});
