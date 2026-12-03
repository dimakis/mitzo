import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { WIRE_CATALOG } from '@mitzo/protocol';

// Every message type the client reacts to must be in the wire catalog, so it
// has a recorded fixture. Types starting with `_` are local transport signals.
const SRC = path.resolve(__dirname, '../src');

function handledTypes(): Map<string, string> {
  const found = new Map<string, string>();
  const patterns = [
    /case '([a-z_]+)':/g,
    /\b(?:msg|message|event|data|parsed)\.type === '([a-z_]+)'/g,
  ];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '__tests__') walk(full);
        continue;
      }
      if (!entry.name.endsWith('.ts')) continue;
      const source = fs.readFileSync(full, 'utf8');
      const scanned =
        entry.name === 'protocol-parser.ts' ? source : source.replace(/case '[a-z_]+':/g, ''); // other switches are not wire types
      for (const pattern of patterns)
        for (const match of scanned.matchAll(pattern))
          if (!found.has(match[1])) found.set(match[1], path.relative(SRC, full));
    }
  };
  walk(SRC);
  return found;
}

describe('wire catalog coverage', () => {
  const catalogued = new Set(WIRE_CATALOG.filter((e) => e.channel === 'chat').map((e) => e.type));
  const handled = [...handledTypes()].filter(
    ([type]) => !type.startsWith('_') || catalogued.has(type),
  );

  it.each(handled)('%s (handled in %s) is in WIRE_CATALOG', (type) => {
    expect(
      catalogued.has(type),
      `add ${type} to packages/protocol/src/wire-catalog.ts and record a fixture`,
    ).toBe(true);
  });
});
