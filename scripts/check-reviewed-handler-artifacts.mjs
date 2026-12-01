import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, URL } from 'node:url';
import { relative, resolve, sep } from 'node:path';
import process from 'node:process';

/**
 * Reviewed handler source registration and fingerprints.
 *
 *   --source  verify the registration from source (no compiled output needed)
 *   --write   write the compiled fingerprint snapshot (run by compile:server)
 *   (default) verify the compiled snapshot against the current sources
 *   --fix     sort the registration list in the source manifest
 *   --print   print the current fingerprints as JSON
 *
 * Every mode re-checks the registration: sorted, unique, inside the repository
 * and present on disk. Fingerprints are always hashed from the actual sources.
 */
const fix = process.argv.includes('--fix');
const write = process.argv.includes('--write');
const root = fileURLToPath(new URL('..', import.meta.url));
const manifestPath = resolve(root, 'server/connections/reviewed-handler-artifacts.ts');
const compiledPath = resolve(root, 'dist/connections/reviewed-handler-artifacts.js');
const sourceMode = process.argv.includes('--source') || fix;
const {
  reviewedHandlerImplementationRevision,
  reviewedConnectionsRuntimeImplementationRevision,
  reviewedHandlerFingerprintSnapshot,
  reviewedHandlerSourceFiles,
  reviewedHandlerSourceFingerprint,
} = await import(
  sourceMode
    ? '../server/connections/reviewed-handler-artifacts.ts'
    : '../dist/connections/reviewed-handler-artifacts.js'
);
const { checkReviewedHandlerRegistration, sortReviewedHandlerRegistration } =
  await import('./lib/reviewed-handler-registration.mjs');

if (fix) {
  const prettier = await import('prettier');
  const sorted = sortReviewedHandlerRegistration(await readFile(manifestPath, 'utf8'));
  const options = (await prettier.resolveConfig(manifestPath)) ?? {};
  await writeFile(
    manifestPath,
    await prettier.format(sorted.source, { ...options, filepath: manifestPath }),
  );
  process.stdout.write(
    sorted.moved
      ? `Sorted ${sorted.moved} reviewed source registration(s).\n`
      : 'Reviewed source registrations already sorted.\n',
  );
  process.exit(0);
}

const files = [...reviewedHandlerSourceFiles];
checkReviewedHandlerRegistration(files);
const sourceDirectory = resolve(root, 'server/connections');
const current = {};
for (const file of files) {
  const path = resolve(sourceDirectory, file);
  const inside = relative(root, path);
  if (inside.startsWith(`..${sep}`) || inside === '..' || resolve(root, inside) !== path)
    throw Error(`Registered reviewed source is outside the repository: ${file}`);
  try {
    current[file] = reviewedHandlerSourceFingerprint(await readFile(path, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT')
      throw Error(`Registered reviewed source is missing: ${file}. Remove its registration.`, {
        cause: error,
      });
    throw error;
  }
}
const snapshotPath = resolve(compiledPath, '..', reviewedHandlerFingerprintSnapshot);

if (process.argv.includes('--print')) {
  // Let stdout drain: exiting immediately truncates piped output at 64 KiB.
  process.stdout.write(`${JSON.stringify(current, null, 2)}\n`);
} else if (write) {
  await writeFile(snapshotPath, `${JSON.stringify(current, null, 2)}\n`);
  // stderr: compile:server output is piped by print:* scripts and must stay clean.
  process.stderr.write(
    `Wrote ${files.length} reviewed handler fingerprints to ${relative(root, snapshotPath)}.\n`,
  );
} else {
  if (!sourceMode) {
    let snapshot;
    try {
      snapshot = JSON.parse(await readFile(snapshotPath, 'utf8'));
    } catch (error) {
      throw Error(
        `Compiled reviewed handler fingerprints are unavailable at ${relative(root, snapshotPath)}. Rebuild with npm run compile:server.`,
        { cause: error },
      );
    }
    const names = new Set([...files, ...Object.keys(snapshot)]);
    const mismatches = [...names].filter((file) => current[file] !== snapshot[file]);
    if (mismatches.length > 0)
      throw new Error(
        `Compiled reviewed handler fingerprints are stale: ${mismatches.join(', ')}. ` +
          'Rebuild with npm run compile:server.',
      );
  }
  process.stdout.write(
    `Reviewed handler artifacts verified (${files.length} sources) for ${reviewedHandlerImplementationRevision}; Connections runtime ${reviewedConnectionsRuntimeImplementationRevision}.\n`,
  );
}
