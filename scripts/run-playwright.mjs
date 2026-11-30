// Runs the Playwright CLI with the host's shared browsers when they match the
// installed Playwright version. Playwright resolves its browser directory
// before a config file loads, so the selection must be in the process
// environment at launch. An explicit PLAYWRIGHT_BROWSERS_PATH always wins.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import process from 'node:process';
import console from 'node:console';
import { hostPlaywrightBrowsers } from './lib/dependency-store.mjs';

const selection = await hostPlaywrightBrowsers();
if (['not_seeded', 'version_mismatch'].includes(selection.status))
  console.error(
    `Playwright browsers: host copy ${selection.status}; using Playwright's default browser directory.`,
  );
const env =
  selection.status === 'shared'
    ? { ...process.env, PLAYWRIGHT_BROWSERS_PATH: selection.path }
    : process.env;
const cli = join(
  dirname(createRequire(import.meta.url).resolve('playwright/package.json')),
  'cli.js',
);
const child = spawn(process.execPath, [cli, ...process.argv.slice(2)], { stdio: 'inherit', env });
child.on('error', (cause) => {
  console.error(`Playwright could not start: ${cause.code ?? 'spawn_failed'}`);
  process.exitCode = 1;
});
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
