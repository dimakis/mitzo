// Runs a development command without the caller's service environment: the
// same isolation Vitest applies (scripts/lib/test-environment.mjs). REPO_PATH
// and HOME point at a fresh per-run directory, so a dev server started from an
// agent shell cannot open live MGMT, Telos or credential state. Configuration
// for the dev server comes from this checkout's own .env, which dotenv loads
// for any variable not already set.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import console from 'node:console';
import { isolatedEnvironment } from './lib/test-environment.mjs';

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error('Usage: node scripts/run-isolated.mjs <command> [args...]');
  process.exit(2);
}
const root = realpathSync(mkdtempSync(join(tmpdir(), 'mitzo-dev-')));
const home = join(root, 'home');
const repoPath = join(root, 'repo');
mkdirSync(home);
mkdirSync(repoPath);
console.error(
  `Isolated development environment at ${root}: inherited service and credential variables removed.`,
);
const child = spawn(command, args, {
  stdio: 'inherit',
  env: isolatedEnvironment(process.env, { home, repoPath }),
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
child.on('error', (cause) => {
  console.error(`Isolated command could not start: ${cause.code ?? 'spawn_failed'} (${command})`);
  process.exitCode = 1;
});
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
