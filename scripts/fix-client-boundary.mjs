#!/usr/bin/env node
// Rewrites the client-boundary baseline. Refuses to add entries unless
// --allow-additions is given: new direct calls belong in packages/client.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compareWithBaseline,
  readBaseline,
  scanClientBoundary,
  writeBaseline,
} from './lib/client-boundary.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const current = scanClientBoundary(root);
const { added, removed } = compareWithBaseline(current, readBaseline(root));

if (added.length && !process.argv.includes('--allow-additions')) {
  console.error('New direct /api calls in frontend/src; move them behind packages/client:');
  for (const pair of added) console.error(`  + ${pair}`);
  process.exit(1);
}
writeBaseline(root, current);
console.log(
  `client boundary baseline: ${current.length} entries (-${removed.length} +${added.length})`,
);
