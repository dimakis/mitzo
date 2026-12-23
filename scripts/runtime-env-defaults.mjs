#!/usr/bin/env node
/**
 * Deploy-time runtime defaults: add a key to the release .env only when the
 * operator has not set it. Any existing assignment wins, including `report`,
 * `off` or an empty value, so an explicit operator choice is never overridden.
 *
 *   node scripts/runtime-env-defaults.mjs --runtime-env .env
 *
 * (Not `--env-file`: Node intercepts that flag even after the script name and
 * loads or rejects the file itself.)
 *
 * Prints one JSON line naming each managed key, its effective value and whether
 * the default was applied, and appends it to logs/deploy-checks.jsonl beside
 * the .env (the release's deploy-check journal).
 */
import console from 'node:console';
import process from 'node:process';
import { appendFile, chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const CHECK = 'runtime-env-defaults';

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
  if (args.length !== 2 || args[0] !== '--runtime-env') {
    console.error('Usage: node scripts/runtime-env-defaults.mjs --runtime-env FILE');
    process.exitCode = 2;
  } else {
    const envFile = resolve(args[1]);
    let outcome;
    try {
      outcome = { status: 'pass', decisions: await applyRuntimeEnvDefaultsToFile(envFile) };
    } catch (error) {
      const code = /^[A-Za-z0-9_]{1,64}$/.test(error?.code ?? '') ? error.code : 'defaults_failed';
      outcome = { status: 'fail', state: 'defaults', reason: code };
    }
    // Same line format and journal as the other deploy checks.
    const line = JSON.stringify({ at: new Date().toISOString(), check: CHECK, ...outcome });
    console.log(line);
    try {
      const logs = join(dirname(envFile), 'logs');
      await mkdir(logs, { recursive: true });
      await appendFile(join(logs, 'deploy-checks.jsonl'), `${line}\n`);
    } catch (error) {
      console.error(
        JSON.stringify({
          check: CHECK,
          warning: 'log_write_failed',
          code: error?.code ?? 'unknown',
        }),
      );
    }
    process.exitCode = outcome.status === 'pass' ? 0 : 1;
  }
}
