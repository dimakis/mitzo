#!/usr/bin/env node
/**
 * Release retention: keep the live release and one rollback, prune the rest.
 *
 *   node scripts/prune-releases.mjs --root DIR --live DIR [--previous DIR] [--dry-run]
 *
 * A release is exactly a `main-<12 hex commit>` directory (what create-release.sh
 * writes) directly under the release root. Nothing else in that root is ever
 * selected: the root also holds non-release state such as the pinned
 * `knowledge-builder-*` repository used by knowledge publication, and in-progress
 * `.build.*` directories. Releases referenced by a launchd agent or used as a
 * process working directory are kept, as is any release whose runtime declarations
 * the canonical runtime .env (--env-file) still selects: the next release renews
 * from them. Each decision is printed as one JSON line.
 */
import console from 'node:console';
import process from 'node:process';
import { execFile } from 'node:child_process';
import { appendFile, lstat, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'dotenv';
import { runtimeDeclarationFileKeys } from './lib/release-runtime-declarations.mjs';

const RELEASE_NAME = /^main-[0-9a-f]{12}$/;
const JOURNAL = '.release-retention.jsonl';

/** Allocated size via `du -sk`; 0 when it cannot be measured (reported as such). */
function directoryBytes(path) {
  return new Promise((done) =>
    execFile('du', ['-skx', path], { timeout: 120_000 }, (error, stdout) => {
      const kib = Number(String(stdout).trim().split(/\s+/)[0]);
      done(Number.isFinite(kib) && String(stdout).trim() ? kib * 1024 : 0);
    }),
  );
}

/** Working directories of running processes (macOS/Linux `lsof`). */
export function processWorkingDirectories() {
  return new Promise((done) =>
    execFile(
      'lsof',
      ['-a', '-d', 'cwd', '-F', 'n'],
      { maxBuffer: 16 * 1024 * 1024, timeout: 30_000 },
      (error, stdout) => {
        // lsof exits 1 when some processes are unreadable; its output is still valid.
        const paths = new Set(
          stdout
            .split('\n')
            .filter((line) => line.startsWith('n/'))
            .map((line) => line.slice(1)),
        );
        if (error && !paths.size) console.error(JSON.stringify({ warning: 'lsof_unavailable' }));
        done(paths);
      },
    ),
  );
}

/** Release names mentioned by any launchd agent definition. */
export async function launchAgentReferences(
  root,
  agents = join(homedir(), 'Library', 'LaunchAgents'),
) {
  const names = new Set();
  const entries = await readdir(agents).catch(() => []);
  for (const entry of entries) {
    if (!entry.endsWith('.plist')) continue;
    const text = await readFile(join(agents, entry), 'utf8').catch(() => '');
    for (const match of text.matchAll(/[^<>"\s]+/g)) {
      const path = match[0];
      if (dirname(path) === root || path.startsWith(`${root}/`))
        names.add(path.slice(root.length + 1).split('/')[0]);
    }
  }
  return names;
}

/** Release names whose runtime declarations the canonical runtime .env selects. */
export async function runtimeDeclarationReferences(root, envFile) {
  const names = new Set();
  if (!envFile) return names;
  const text = await readFile(envFile, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const env = parse(text);
  for (const name of runtimeDeclarationFileKeys)
    if (env[name]?.startsWith(`${root}/`))
      names.add(env[name].slice(root.length + 1).split('/')[0]);
  return names;
}

/** `MITZO_RELEASE_RETENTION=off` in the process environment or the runtime .env
 * (the same file the release copies) disables pruning. */
export async function releaseRetentionDisabled({ envFile, env = process.env } = {}) {
  if (env.MITZO_RELEASE_RETENTION !== undefined) return env.MITZO_RELEASE_RETENTION === 'off';
  if (!envFile) return false;
  const text = await readFile(envFile, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const value = text
    .split('\n')
    .map((line) => /^\s*MITZO_RELEASE_RETENTION\s*=\s*["']?([^"'\s#]*)["']?/.exec(line)?.[1])
    .filter((match) => match !== undefined)
    .at(-1);
  return value === 'off';
}

export async function pruneReleases({
  root,
  live,
  previous,
  apply = true,
  inUse = async () => processWorkingDirectories(),
  referenced = async () => new Set(),
  configured = async () => new Set(),
  log = () => {},
}) {
  const releaseRoot = await realpath(resolve(root));
  const liveName = basename(resolve(live));
  if (dirname(resolve(live)) !== releaseRoot && dirname(resolve(live)) !== resolve(root))
    throw new Error(`The live release must be directly under ${releaseRoot}`);
  const entries = [];
  for (const entry of await readdir(releaseRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !RELEASE_NAME.test(entry.name)) continue;
    const info = await lstat(join(releaseRoot, entry.name));
    if (!info.isSymbolicLink()) entries.push({ name: entry.name, mtimeMs: info.mtimeMs });
  }
  if (!entries.some((entry) => entry.name === liveName))
    throw new Error(`The live release ${liveName} is not present under ${releaseRoot}`);
  const previousName =
    previous && dirname(resolve(previous)) === dirname(resolve(live))
      ? basename(resolve(previous))
      : undefined;
  const rollback =
    (previousName && previousName !== liveName && entries.some((e) => e.name === previousName)
      ? previousName
      : undefined) ??
    entries.filter((entry) => entry.name !== liveName).sort((a, b) => b.mtimeMs - a.mtimeMs)[0]
      ?.name;
  const working = await inUse();
  const agentReferences = await referenced(releaseRoot);
  const configReferences = await configured(releaseRoot);
  const result = { kept: [], pruned: [], reasons: {} };
  for (const { name } of entries) {
    const path = join(releaseRoot, name);
    const busy = [...working].some((cwd) => cwd === path || cwd.startsWith(`${path}/`));
    const reason =
      name === liveName
        ? 'live'
        : name === rollback
          ? 'rollback'
          : busy
            ? 'in-use'
            : agentReferences.has(name)
              ? 'launch-agent'
              : configReferences.has(name)
                ? 'runtime-config'
                : undefined;
    result.reasons[name] = reason ?? 'beyond-retention';
    if (reason) {
      result.kept.push(name);
      log({ release: name, action: 'keep', reason });
      continue;
    }
    result.pruned.push(name);
    const entry = {
      release: name,
      directory: path,
      action: apply ? 'prune' : 'would-prune',
      reason: 'beyond-retention',
      policy: 'release-retention',
      live: liveName,
      rollback: rollback ?? null,
    };
    if (!apply) {
      log(entry);
      continue;
    }
    const freedBytes = await directoryBytes(path);
    await rm(path, { recursive: true, force: true });
    const record = { ...entry, freedBytes, at: new Date().toISOString() };
    log(record);
    // Durable, append-only evidence of every deletion; the server shows the
    // latest entries in GET /api/disk.
    await appendFile(join(releaseRoot, JOURNAL), JSON.stringify(record) + '\n', { mode: 0o600 });
  }
  return result;
}

async function main(argv) {
  const value = (flag) => {
    const index = argv.indexOf(flag);
    return index === -1 ? undefined : argv[index + 1];
  };
  const root = value('--root');
  const live = value('--live');
  if (!root || !live) {
    console.error(
      'usage: prune-releases.mjs --root DIR --live DIR [--previous DIR] [--env-file FILE] [--dry-run]',
    );
    process.exit(2);
  }
  if (await releaseRetentionDisabled({ envFile: value('--env-file') })) {
    console.log(
      JSON.stringify({ module: 'release-retention', action: 'skip', reason: 'disabled' }),
    );
    return;
  }
  await pruneReleases({
    root,
    live,
    previous: value('--previous'),
    apply: !argv.includes('--dry-run'),
    referenced: (releaseRoot) => launchAgentReferences(releaseRoot),
    configured: (releaseRoot) => runtimeDeclarationReferences(releaseRoot, value('--env-file')),
    log: (line) => console.log(JSON.stringify({ module: 'release-retention', ...line })),
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main(process.argv.slice(2)).catch((error) => {
    console.error(JSON.stringify({ module: 'release-retention', error: String(error.message) }));
    process.exit(1);
  });
