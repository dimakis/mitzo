import { resolve } from 'path';
import { mergeConfig } from 'vitest/config';
import base from '../../vitest.config';

// The repository configuration, limited to the isolation probe.
export default mergeConfig(base, {
  test: {
    root: resolve(__dirname, '../..'),
    include: ['tests/support/hostile-environment.probe.ts'],
  },
});
