// Runs a development command without the caller's service environment: the
// same isolation Vitest applies (scripts/lib/test-environment.mjs). REPO_PATH
// and HOME always point at a fresh per-run directory, removed when the command
// exits, so a dev server started from an agent shell cannot open live MGMT,
// Telos or credential state. dotenv still loads this checkout's .env for other
// variables, but never overrides REPO_PATH or HOME. To run a dev server against
// a real workspace deliberately, start it directly (npx tsx watch server/index.ts).
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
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

let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  try {
    rmSync(root, { recursive: true, force: true });
  } catch (error) {
    // Keep the command's own outcome; report the leftover directory.
    console.error(
      JSON.stringify({
        stage: 'dev_environment_cleanup',
        code: error?.code ?? 'cleanup_failed',
        path: root,
      }),
    );
  }
}

const child = spawn(command, args, {
  stdio: 'inherit',
  env: isolatedEnvironment(process.env, { home, repoPath }),
});
const forward = (signal) => child.kill(signal);
const signals = ['SIGINT', 'SIGTERM'];
for (const signal of signals) process.on(signal, forward);
child.on('error', (cause) => {
  console.error(`Isolated command could not start: ${cause.code ?? 'spawn_failed'} (${command})`);
  process.exitCode = 1;
  cleanup();
});
child.on('exit', (code, signal) => {
  cleanup();
  if (signal) {
    // Re-raise so callers see the signal, not a successful exit.
    for (const name of signals) process.off(name, forward);
    process.kill(process.pid, signal);
  } else process.exitCode = code ?? 1;
});
