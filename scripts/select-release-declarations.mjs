#!/usr/bin/env node
/**
 * After a release is live, select its prepared runtime declarations in the
 * canonical runtime .env, so the next release renews from a release that
 * retention keeps.
 *
 *   node scripts/select-release-declarations.mjs --release DIR --runtime-env FILE
 */
import console from 'node:console';
import process from 'node:process';
import { writeReleaseDeclarationSelection } from './lib/release-runtime-declarations.mjs';

const argv = process.argv.slice(2);
const value = (flag) => (argv.indexOf(flag) === -1 ? undefined : argv[argv.indexOf(flag) + 1]);
try {
  const release = value('--release');
  const runtimeEnv = value('--runtime-env');
  if (argv.length !== 4 || !release || !runtimeEnv) throw Error();
  const keys = writeReleaseDeclarationSelection(runtimeEnv, release);
  console.log(
    JSON.stringify({ runtimeDeclarationSelection: keys.length ? 'updated' : 'current', keys }),
  );
} catch {
  // Never print private environment values or parser errors.
  console.error(
    JSON.stringify({
      error: 'runtime_declaration_selection_failed',
      action:
        'The canonical runtime .env still selects an older release, which retention keeps. Point its MITZO_ORDINARY_*_FILE declarations at the live release .env values.',
    }),
  );
  process.exitCode = 1;
}
