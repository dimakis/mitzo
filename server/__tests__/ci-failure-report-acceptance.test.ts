// THROWAWAY acceptance fixture for the CI failure report. Reverted before merge.
import process from 'node:process';
import { expect, it } from 'vitest';

const noise = [
  'Every required actual App case must pass exactly once with zero skips',
  'Incomplete native repository evidence for subscription',
  "Vitest report unavailable: Error: ENOENT: no such file or directory, open '/tmp/native-ci-x/run.json'",
  'Native repository process did not complete successfully',
];

it('passes while printing the native-evidence noise that once filled the annotation cap', () => {
  for (let index = 0; index < 12; index++)
    process.stderr.write(
      `::error file=server/__tests__/native-local-repository-read-registration.test.ts,line=1::subscription: Error: ${noise[index % noise.length]}\n`,
    );
  expect(true).toBe(true);
});

it('deliberately fails so the real failure must appear first', () => {
  const receipt = { state: 'admitted', attempts: 2 };
  expect(receipt).toEqual({ state: 'completed', attempts: 2 });
});
