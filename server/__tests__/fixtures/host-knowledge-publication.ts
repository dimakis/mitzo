import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Minimal publisher selection fixture; no runtime, credentials or model. */
export function hostKnowledgePublication(
  root: string,
  id: string,
  content: string,
  mode = '0644',
  agents?: string,
) {
  const directory = join(root, id);
  const seed = join(directory, 'mgmt');
  mkdirSync(join(seed, 'memory/Observations'), { recursive: true });
  const documents: Record<string, string> = { 'memory/Observations/lesson.md': content };
  if (agents !== undefined) documents['AGENTS.md'] = agents;
  const files: Record<string, { sha256: string; mode: string }> = {};
  for (const [path, text] of Object.entries(documents)) {
    writeFileSync(join(seed, path), text);
    chmodSync(join(seed, path), Number.parseInt(mode, 8));
    files[path] = { sha256: createHash('sha256').update(text).digest('hex'), mode };
  }
  const baseline = Buffer.from(JSON.stringify({ startingCommit: id.repeat(40), files }));
  writeFileSync(join(directory, 'baseline.json'), baseline);
  return {
    seed,
    sourceCommit: id.repeat(40),
    baselineSha256: createHash('sha256').update(baseline).digest('hex'),
  };
}
