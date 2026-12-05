import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { WIRE_CATALOG, type WireChannel } from '@mitzo/protocol/wire-catalog';

// Every message type a client reacts to must be in the wire catalog, so it has
// a recorded fixture. Types starting with `_` are local transport signals.
const ROOT = path.resolve(__dirname, '../../..');
const CLIENT_SRC = path.join(ROOT, 'packages/client/src');
const FRONTEND_SRC = path.join(ROOT, 'frontend/src');

/** Client code that inspects its own outgoing commands, not server messages. */
const OUTBOUND_CHECKS = new Set(['send', 'switch_session']);

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__' && entry.name !== 'node_modules') out.push(...sources(full));
    } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

function scan(files: string[], patterns: RegExp[], keep = (_file: string) => (s: string) => s) {
  const found = new Map<string, string>();
  for (const file of files) {
    const text = keep(file)(fs.readFileSync(file, 'utf8'));
    for (const pattern of patterns)
      for (const match of text.matchAll(pattern))
        if (!found.has(match[1])) found.set(match[1], path.relative(ROOT, file));
  }
  return [...found];
}

function catalogued(channel: WireChannel, direction: 'server-to-client' | 'client-to-server') {
  return new Set(
    WIRE_CATALOG.filter((e) => e.channel === channel && e.direction === direction).map(
      (e) => e.type,
    ),
  );
}

describe('wire catalog coverage', () => {
  const chatIn = catalogued('chat', 'server-to-client');
  const chatOut = catalogued('chat', 'client-to-server');
  const handled = scan(
    sources(CLIENT_SRC),
    [/case '([a-z_]+)':/g, /\b(?:msg|message|event|data|parsed)\.type === '([a-z_]+)'/g],
    // Only the parser's switch is over wire types; other switches are local.
    (file) => (text) =>
      file.endsWith('protocol-parser.ts') ? text : text.replace(/case '[a-z_]+':/g, ''),
  ).filter(([type]) => !type.startsWith('_') || chatIn.has(type));

  it.each(handled)('chat type %s (handled in %s) is catalogued', (type) => {
    if (OUTBOUND_CHECKS.has(type)) {
      expect(chatOut.has(type), `${type} is not a catalogued client → server command`).toBe(true);
      return;
    }
    expect(
      chatIn.has(type),
      `add server → client ${type} to packages/protocol/src/wire-catalog.ts and record a fixture`,
    ).toBe(true);
  });

  const eventsIn = catalogued('events', 'server-to-client');
  const listened = scan(
    [...sources(CLIENT_SRC), ...sources(FRONTEND_SRC)],
    [/\beventBus\.on\(\s*'([a-z_]+)'/g],
  );

  it('finds EventBus listeners to check', () => {
    expect(listened.length).toBeGreaterThan(0);
  });

  it.each(listened)('broadcast %s (listened to in %s) is catalogued', (name) => {
    expect(
      eventsIn.has(name),
      `add events broadcast ${name} to packages/protocol/src/wire-catalog.ts and record a fixture`,
    ).toBe(true);
  });
});
