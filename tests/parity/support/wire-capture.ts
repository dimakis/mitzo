import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { format, resolveConfig } from 'prettier';
import { expect } from 'vitest';
import {
  findSensitiveValues,
  findWireEntry,
  type WireChannel,
  type WireDirection,
  type WireFixture,
} from '@mitzo/protocol/wire-catalog';
import { repoRoot } from './parity-server.js';

const FIXTURE_ROOT = join(repoRoot, 'packages/protocol/fixtures/wire');

/** `PARITY_CAPTURE=write` records fixtures; every other run compares with them. */
const recording = process.env.PARITY_CAPTURE === 'write';

/** What every recorded clock reading becomes: 2026-01-01T00:00:00Z. */
export const FIXTURE_TIME_MS = 1_767_225_600_000;

/**
 * The parts of a message that differ on every run, made stable: this run's
 * identifiers become the given ones wherever they appear, and each clock
 * reading (a number under a key ending in `At`) becomes FIXTURE_TIME_MS.
 * Nothing else is changed.
 *
 * An empty identifier is refused: it would be inserted between every character
 * of every string. It means the message no longer carries the value the
 * scenario read the identifier from.
 */
export function stabilised(value: unknown, stableIds: Record<string, string>): unknown {
  for (const [actual, stable] of Object.entries(stableIds))
    if (!actual)
      throw new Error(
        `The identifier to record as ${stable} is empty: the message no longer carries it.`,
      );
  return replaced(value, stableIds, '');
}

function replaced(value: unknown, stableIds: Record<string, string>, key: string): unknown {
  if (typeof value === 'string')
    return Object.entries(stableIds).reduce(
      (text, [actual, stable]) => text.replaceAll(actual, stable),
      value,
    );
  if (typeof value === 'number') return key.endsWith('At') ? FIXTURE_TIME_MS : value;
  if (Array.isArray(value)) return value.map((item) => replaced(item, stableIds, key));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [name, replaced(item, stableIds, name)]),
    );
  return value;
}

export interface WireCapture {
  channel: WireChannel;
  direction: WireDirection;
  type: string;
  /** File name under the type's fixture directory, without `.json`. */
  name: string;
  description: string;
  /** Repository path of the scenario file that records this fixture. */
  capturedBy: string;
  /** The message exactly as the device received or sent it. */
  message: unknown;
  /** Identifiers that differ per run (session ids), mapped to stable ones. */
  stableIds?: Record<string, string>;
}

/**
 * A message the server under test really exchanged, kept as a `captured`
 * fixture in packages/protocol/fixtures/wire.
 *
 * The received message must satisfy its catalog schema as it arrived. An
 * ordinary run then requires the committed fixture to equal it, so a server
 * that changes what it sends fails here until the fixture is re-recorded with
 * `npm run capture:wire-fixtures` (docs/protocol/wire-fixtures.md).
 */
export async function captureWireFixture(capture: WireCapture) {
  const key = `${capture.channel}/${capture.direction}/${capture.type}`;
  const entry = findWireEntry(capture.channel, capture.direction, capture.type);
  if (!entry) throw new Error(`${key} is not in WIRE_CATALOG`);
  expect(
    entry.schema.safeParse(capture.message).error?.issues ?? [],
    `${key} as received does not satisfy its catalog schema`,
  ).toEqual([]);

  const fixture: WireFixture = {
    fixtureVersion: 1,
    channel: capture.channel,
    direction: capture.direction,
    type: capture.type,
    source: 'captured',
    capturedBy: capture.capturedBy,
    description: capture.description,
    message: stabilised(capture.message, capture.stableIds ?? {}),
  };
  expect(findSensitiveValues(fixture), `${key} would record a sensitive value`).toEqual([]);

  const file = join(FIXTURE_ROOT, key, `${capture.name}.json`);
  const path = relative(repoRoot, file);
  if (recording) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      await format(JSON.stringify(fixture), { ...(await resolveConfig(file)), filepath: file }),
    );
    return;
  }
  if (!existsSync(file))
    throw new Error(`${path} is not recorded. Run npm run capture:wire-fixtures and commit it.`);
  expect(
    JSON.parse(readFileSync(file, 'utf8')),
    `${path} no longer matches what the server sends. If the change is intended, follow ` +
      'docs/protocol/wire-fixtures.md and re-record with npm run capture:wire-fixtures.',
  ).toEqual(fixture);
}
