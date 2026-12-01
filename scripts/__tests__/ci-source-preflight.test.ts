import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const manifest = (...files: string[]) => `
import {createHash} from 'node:crypto';
export const reviewedHandlerImplementationRevision='handler';
export const reviewedConnectionsRuntimeImplementationRevision='runtime';
export const reviewedHandlerFingerprintSnapshot='reviewed-handler-fingerprints.json';
export const reviewedHandlerSourceFingerprint=(source)=>createHash('sha256').update(source.replace(/\\r\\n/g,'\\n')).digest('hex');
export const reviewedHandlerSourceFiles = Object.freeze([
${files.map((file) => `  '${file}',`).join('\n')}
] as const);
`;

it('checks registrations without compiled output; the build verifies its fingerprint snapshot against the sources', () => {
  const root = mkdtempSync(join(tmpdir(), 'ci-source-preflight-'));
  try {
    mkdirSync(join(root, 'scripts/lib'), { recursive: true });
    mkdirSync(join(root, 'server/connections'), { recursive: true });
    for (const file of [
      'scripts/check-reviewed-handler-artifacts.mjs',
      'scripts/lib/reviewed-handler-registration.mjs',
    ])
      copyFileSync(file, join(root, file));
    const content = 'retained source\n';
    const hash = createHash('sha256').update(content).digest('hex');
    writeFileSync(join(root, 'server/connections/fixture.ts'), content);
    writeFileSync(join(root, 'server/connections/other.ts'), 'other\n');
    const source = join(root, 'server/connections/reviewed-handler-artifacts.ts');
    writeFileSync(source, manifest('fixture.ts', 'other.ts'));
    const run = (...args: string[]) =>
      spawnSync(
        process.execPath,
        [join(root, 'scripts/check-reviewed-handler-artifacts.mjs'), ...args],
        { encoding: 'utf8' },
      );
    // Default mode verifies compiled output, which does not exist yet.
    expect(run().status).not.toBe(0);
    const clean = run('--source');
    expect(clean.status, clean.stderr).toBe(0);
    expect(clean.stdout).toContain('verified (2 sources)');
    const printed = run('--source', '--print');
    expect(printed.status).toBe(0);
    expect(JSON.parse(printed.stdout)['fixture.ts']).toBe(hash);

    // Registration stays reviewed: unsorted, missing or escaping entries fail.
    writeFileSync(source, manifest('other.ts', 'fixture.ts'));
    expect(run('--source').stderr).toContain('not sorted at fixture.ts');
    writeFileSync(source, manifest('fixture.ts', 'missing.ts'));
    expect(run('--source').stderr).toContain('Registered reviewed source is missing: missing.ts');
    writeFileSync(source, manifest('../../../outside.ts'));
    expect(run('--source').stderr).toContain('outside the repository');

    // The compile step writes the snapshot; build:server re-verifies it.
    writeFileSync(source, manifest('fixture.ts', 'other.ts'));
    mkdirSync(join(root, 'dist/connections'), { recursive: true });
    writeFileSync(
      join(root, 'dist/connections/reviewed-handler-artifacts.js'),
      manifest('fixture.ts', 'other.ts').replace(' as const', ''),
    );
    expect(run().stderr).toContain('Compiled reviewed handler fingerprints are unavailable');
    const written = run('--write');
    expect(written.status, written.stderr).toBe(0);
    const snapshot = join(root, 'dist/connections/reviewed-handler-fingerprints.json');
    expect(JSON.parse(readFileSync(snapshot, 'utf8'))).toEqual({
      'fixture.ts': hash,
      'other.ts': createHash('sha256').update('other\n').digest('hex'),
    });
    expect(run().status).toBe(0);
    writeFileSync(join(root, 'server/connections/fixture.ts'), 'changed source\n');
    const stale = run();
    expect(stale.status).not.toBe(0);
    expect(stale.stderr).toContain('Compiled reviewed handler fingerprints are stale: fixture.ts');
    // Source preflight hashes the actual sources, so it has nothing to be stale against.
    expect(run('--source').status).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
