import { mergeConfig } from 'vitest/config';
import { resolve } from 'node:path';
import base from '../../vitest.config';

// Black-box parity scenarios: each file drives its own Mitzo server process
// through @mitzo/client. Files run in parallel (each owns a server, port and
// temporary root); scenarios within a file run in order.
export default mergeConfig(base, {
  test: {
    include: ['tests/parity/**/*.scenario.ts'],
    globalSetup: [resolve(__dirname, 'support/global-setup.ts')],
    // Each worker runs a server and Claude Code processes. Locally the
    // repository rule is one worker; CI runners take four.
    maxWorkers: process.env.CI ? 4 : 1,
    testTimeout: 60_000,
    hookTimeout: 90_000,
  },
});
