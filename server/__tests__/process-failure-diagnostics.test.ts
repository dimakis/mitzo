import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { fatalErrorDiagnostic } from '../process-failure-diagnostics.js';

it('logs a stage-coded diagnostic for a fatal rejection without changing Node exit behaviour', () => {
  // Only a real process proves the exit contract: an `unhandledRejection`
  // listener would silently keep a failed server alive.
  const install = `const d = await import('./server/process-failure-diagnostics.ts');
    d.installFatalErrorDiagnostics(process, {
      error: (message, fields) => process.stdout.write(JSON.stringify({ message, ...fields })),
    });`;
  const run = (diagnostics: boolean) =>
    spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `${diagnostics ? install : ''} Promise.reject(new Error('boom'));`,
      ],
      {
        cwd: process.cwd(),
        env: { PATH: process.env.PATH, TMPDIR: tmpdir() },
        encoding: 'utf8',
        timeout: 15_000,
      },
    );
  const baseline = run(false);
  const observed = run(true);

  expect(baseline.stderr).toContain('Error: boom');
  expect(baseline.status).toBe(1);
  expect(observed.status).toBe(baseline.status);
  expect(observed.stderr).toContain('Error: boom');
  expect(JSON.parse(observed.stdout)).toMatchObject({
    message: 'fatal process error',
    stage: 'unhandled_rejection',
    code: 'UNCODED',
    name: 'Error',
    error: 'boom',
  });
});

it('omits the inspected value of a non-Error rejection reason', () => {
  const wrapped = Object.assign(new Error('The promise rejected with the reason "token=secret".'), {
    code: 'ERR_UNHANDLED_REJECTION',
  });
  expect(fatalErrorDiagnostic(wrapped, 'unhandledRejection')).toEqual({
    stage: 'unhandled_rejection',
    code: 'ERR_UNHANDLED_REJECTION',
    name: 'Error',
  });
  expect(fatalErrorDiagnostic('token=secret', 'uncaughtException')).toEqual({
    stage: 'uncaught_exception',
    code: 'NON_ERROR_THROWN',
    reasonType: 'string',
  });
});
