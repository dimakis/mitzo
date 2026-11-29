#!/usr/bin/env node
/**
 * Deploy-time runtime defaults: add a key to the release .env only when the
 * operator has not set it. Any existing assignment wins, including `report`,
 * `off` or an empty value, so an explicit operator choice is never overridden.
 *
 *   node scripts/runtime-env-defaults.mjs --env-file .env
 *
 * Prints one JSON line naming each managed key, its effective value and whether
 * the default was applied.
 */
import console from 'node:console';
import process from 'node:process';
import { chmod, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Managed keys and their deploy defaults. Values are policy modes, never secrets. */
export const RUNTIME_ENV_DEFAULTS = Object.freeze({
  // Dimitri chose apply mode for Deploy 3 (29 Nov 2026). The first sweep after
  // each start is still a dry run, so the first deletions are auditable.
  MITZO_DISK_RETENTION: 'apply',
});

const escape = (key) => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Pure: the .env text with missing defaults appended. */
export function applyRuntimeEnvDefaults(text, defaults = RUNTIME_ENV_DEFAULTS) {
  const lines = text.split('\n');
  const decisions = [];
  const additions = [];
  for (const [key, value] of Object.entries(defaults)) {
    const pattern = new RegExp(`^\\s*(?:export\\s+)?${escape(key)}\\s*=(.*)$`);
    const existing = lines.map((line) => pattern.exec(line)).filter(Boolean);
    if (existing.length) {
      // dotenv takes the last assignment; report the value the server will use.
      const raw = existing
        .at(-1)[1]
        .trim()
        .replace(/^(['"])(.*)\1$/, '$2');
      decisions.push({ key, value: raw, source: 'operator', applied: false });
    } else {
      additions.push(`${key}=${value}`);
      decisions.push({ key, value, source: 'deploy-default', applied: true });
    }
  }
  if (!additions.length) return { text, decisions };
  const base = text === '' || text.endsWith('\n') ? text : `${text}\n`;
  return { text: `${base}${additions.join('\n')}\n`, decisions };
}

/** Apply defaults to an .env file in place, keeping its mode (normally 0600). */
export async function applyRuntimeEnvDefaultsToFile(envFile, defaults = RUNTIME_ENV_DEFAULTS) {
  const current = await readFile(envFile, 'utf8');
  const result = applyRuntimeEnvDefaults(current, defaults);
  if (result.text !== current) {
    const mode = (await stat(envFile)).mode & 0o777;
    const pending = `${envFile}.defaults-${randomUUID()}`;
    await writeFile(pending, result.text, { flag: 'wx', mode });
    await chmod(pending, mode);
    await rename(pending, envFile);
  }
  return result.decisions;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--env-file') {
    console.error('Usage: node scripts/runtime-env-defaults.mjs --env-file FILE');
    process.exitCode = 2;
  } else {
    try {
      const decisions = await applyRuntimeEnvDefaultsToFile(args[1]);
      console.log(JSON.stringify({ check: 'runtime-env-defaults', decisions }));
    } catch (error) {
      const code = /^[A-Za-z0-9_]{1,64}$/.test(error?.code ?? '') ? error.code : 'defaults_failed';
      console.error(JSON.stringify({ check: 'runtime-env-defaults', status: 'fail', code }));
      process.exitCode = 1;
    }
  }
}
