/**
 * The frontend reaches the Mitzo server through packages/client. Direct REST
 * calls from frontend/src are tracked here as a shrinking baseline: a new
 * `file|route` pair fails CI, and so does a baseline pair that no longer exists.
 * Direct fetch/WebSocket/EventSource use and server imports are an ESLint rule.
 * See docs/protocol/client-boundary.md.
 */
import fs from 'node:fs';
import path from 'node:path';

export const BASELINE_FILE = 'frontend/client-boundary-baseline.json';

/** Not shipped app code: tests, test helpers and the preview's mock network. */
const SKIPPED_DIRS = new Set(['__tests__', 'test-utils', 'preview', 'node_modules']);
const ROUTE = /[`'"](\/api\/[^`'"\s]*)[`'"]/g;

function sourceFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) out.push(...sourceFiles(full));
    } else if (/\.tsx?$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/** `${...}` segments become `:p`; query strings are dropped. */
export function normalizeRoute(route) {
  return route
    .replace(/\$\{[^}]*\}/g, ':p')
    .replace(/\?.*$/, '')
    .replace(/(:p)+/g, ':p');
}

/** Sorted, unique `frontend-relative-file|route` pairs. */
export function scanClientBoundary(root) {
  const pairs = new Set();
  for (const file of sourceFiles(path.join(root, 'frontend/src'))) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    for (const match of fs.readFileSync(file, 'utf8').matchAll(ROUTE))
      pairs.add(`${relative}|${normalizeRoute(match[1])}`);
  }
  return [...pairs].sort();
}

/** A missing baseline is empty, so every direct call is reported as new. */
export function readBaseline(root) {
  const file = path.join(root, BASELINE_FILE);
  if (!fs.existsSync(file)) return [];
  return JSON.parse(fs.readFileSync(file, 'utf8')).bypasses;
}

export function writeBaseline(root, bypasses) {
  const body = {
    $comment:
      'Direct /api calls from frontend/src that bypass packages/client. Shrink only: run npm run fix:client-boundary after moving a call behind packages/client. See docs/protocol/client-boundary.md.',
    bypasses,
  };
  fs.writeFileSync(path.join(root, BASELINE_FILE), JSON.stringify(body, null, 2) + '\n');
}

export function compareWithBaseline(current, baseline) {
  const known = new Set(baseline);
  const now = new Set(current);
  return {
    added: current.filter((pair) => !known.has(pair)),
    removed: baseline.filter((pair) => !now.has(pair)),
  };
}
