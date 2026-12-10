import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  WIRE_CATALOG,
  WireFixtureSchema,
  findWireEntry,
  type WireFixture,
} from '../src/wire-catalog.js';
import { IncomingWsMessageV2 } from '../src/ws-schemas-v2.js';
import { findSensitiveValues } from '../src/wire-fixture-scrub.js';

const FIXTURE_ROOT = path.resolve(__dirname, '../fixtures/wire');
const REPO_ROOT = path.resolve(__dirname, '../../..');

interface LoadedFixture {
  file: string;
  fixture: WireFixture;
}

function loadFixtures(): LoadedFixture[] {
  const out: LoadedFixture[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.json') && !full.includes(`${path.sep}scenarios${path.sep}`))
        out.push({
          file: path.relative(FIXTURE_ROOT, full),
          fixture: WireFixtureSchema.parse(JSON.parse(fs.readFileSync(full, 'utf8'))),
        });
    }
  };
  walk(FIXTURE_ROOT);
  return out;
}

const fixtures = loadFixtures();

describe('wire catalog', () => {
  it('has one entry per channel, direction and type', () => {
    const keys = WIRE_CATALOG.map((e) => `${e.channel}/${e.direction}/${e.type}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('lists every client → server command the server accepts', () => {
    const accepted = IncomingWsMessageV2.options.map((o) => o.shape.type.value).sort();
    const catalogued = WIRE_CATALOG.filter(
      (e) => e.channel === 'chat' && e.direction === 'client-to-server',
    )
      .map((e) => e.type)
      .sort();
    expect(catalogued).toEqual(accepted);
  });
});

describe('wire fixtures', () => {
  it.each(WIRE_CATALOG.map((e) => [`${e.channel}/${e.direction}/${e.type}`, e] as const))(
    '%s has at least one fixture',
    (_key, entry) => {
      const found = fixtures.some(
        ({ fixture }) =>
          fixture.channel === entry.channel &&
          fixture.direction === entry.direction &&
          fixture.type === entry.type,
      );
      expect(found, `add packages/protocol/fixtures/wire/${_key}/<name>.json`).toBe(true);
    },
  );

  it.each(fixtures.map((f) => [f.file, f] as const))('%s validates', (file, { fixture }) => {
    expect(file.split(path.sep).slice(0, 3)).toEqual([
      fixture.channel,
      fixture.direction,
      fixture.type,
    ]);
    const entry = findWireEntry(fixture.channel, fixture.direction, fixture.type);
    expect(entry, `${fixture.type} is not in WIRE_CATALOG`).toBeDefined();
    const message = fixture.message as Record<string, unknown>;
    if (fixture.channel === 'chat') expect(message.type).toBe(fixture.type);
    else expect(message.event).toBe(fixture.type);
    const parsed = entry!.schema.safeParse(fixture.message);
    expect(parsed.error?.issues ?? []).toEqual([]);
    if (fixture.source === 'captured') expect(fixture.capturedBy).toBeTruthy();
  });

  // Only the scenario that records a captured fixture re-checks it. A fixture
  // whose scenario is gone, or no longer records it, would go stale unnoticed.
  const captured = fixtures.filter(({ fixture }) => fixture.source === 'captured');
  it.each(captured.map((f) => [f.file, f] as const))(
    '%s is still recorded by its capture scenario',
    (file, { fixture }) => {
      const scenario = path.join(REPO_ROOT, fixture.capturedBy ?? '');
      expect(fs.existsSync(scenario), `${fixture.capturedBy} does not exist`).toBe(true);
      const source = fs.readFileSync(scenario, 'utf8');
      const name = path.basename(file, '.json');
      expect(
        source.includes(`type: '${fixture.type}'`) && source.includes(`name: '${name}'`),
        `${fixture.capturedBy} no longer records ${fixture.type}/${name}: delete or re-record it`,
      ).toBe(true);
    },
  );

  it('contains no credential-, cookie- or personal-path-like values', () => {
    const findings = fixtures.flatMap(({ file, fixture }) =>
      findSensitiveValues(fixture).map((f) => `${file}: ${f}`),
    );
    const scenarioDir = path.join(FIXTURE_ROOT, 'scenarios');
    if (fs.existsSync(scenarioDir))
      for (const name of fs.readdirSync(scenarioDir))
        findings.push(
          ...findSensitiveValues(
            JSON.parse(fs.readFileSync(path.join(scenarioDir, name), 'utf8')),
          ).map((f) => `scenarios/${name}: ${f}`),
        );
    expect(findings).toEqual([]);
  });
});

describe('fixture scrub detector', () => {
  it.each([
    ['a JWT', { token: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJlLXZhbHVl' }],
    ['a bearer header', { headers: { authorization: 'Bearer abcdef0123456789abcdef' } }],
    ['a provider key', { text: 'key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA' }],
    ['a GitHub token', { text: 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' }],
    ['a cookie', { header: 'mitzo_token=abc123; Path=/; HttpOnly' }],
    ['a cookie field', { cookie: 'anything' }],
    ['a home path', { cwd: '/Users/someone/projects/app' }],
    ['a Linux home path', { cwd: '/home/someone/app' }],
    ['a personal email', { text: 'mail me at person@company.com' }],
    ['a long secret-like value', { secret: 'Zm9vYmFyYmF6cXV4cXV1eGZvb2JhcmJhenF1eHF1dXg' }],
    ['a file URL home path', { uri: 'file:///Users/someone/projects/app' }],
    [
      'a secret-like value under a key ending in "id"',
      { paid: 'Zm9vYmFyYmF6cXV4cXV1eGZvb2Jh0123' },
    ],
    ['a secret-like array element', { values: ['Zm9vYmFyYmF6cXV4cXV1eGZvb2Jh0123'] }],
  ])('flags %s', (_label, value) => {
    expect(findSensitiveValues(value)).not.toEqual([]);
  });

  it.each([
    ['a UUID', { sessionId: '2f1c0d9b-4e01-4a2d-9a7e-6b1f3a528c1e' }],
    ['a fixture path', { cwd: '/tmp/mitzo-fixture/workspace/README.md' }],
    ['an example email', { text: 'user@example.com' }],
    ['a sha256 digest field', { sha256: 'a'.repeat(64) }],
    ['an opaque identifier field', { commandId: 'agent-message:Zm9vYmFyYmF6cXV4cXV1eGZvb2Jh0123' }],
    ['ordinary prose', { text: 'Run the tests and report back.' }],
  ])('allows %s', (_label, value) => {
    expect(findSensitiveValues(value)).toEqual([]);
  });
});

describe('fixture counts', () => {
  it('reports captured and synthetic counts per channel', () => {
    const counts: Record<string, { captured: number; synthetic: number }> = {};
    for (const { fixture } of fixtures) {
      const key = `${fixture.channel}/${fixture.direction}`;
      counts[key] ??= { captured: 0, synthetic: 0 };
      counts[key][fixture.source]++;
    }
    console.info('[wire-fixtures] counts', JSON.stringify(counts));
    expect(Object.keys(counts).length).toBeGreaterThan(0);
  });
});
