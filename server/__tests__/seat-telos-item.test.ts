import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SeatStore } from '../seat-store.js';
import {
  ensureSeatTelosItem,
  seatMayUseProfile,
  SeatTelosItemError,
  telosSeatItems,
} from '../seat-telos-item.js';
import { TelosArtifactStore } from '../telos-artifact-store.js';
import { TelosItemStore } from '../telos-item-store.js';
import { createTelosCanonicalData } from './fixtures/telos-canonical-advisor.js';

let dir: string;
let seats: SeatStore;
let telos: ReturnType<typeof createTelosCanonicalData>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'seat-telos-item-'));
  seats = new SeatStore(join(dir, 'seats.db'));
  telos = createTelosCanonicalData();
});
afterEach(() => {
  seats.close();
  telos.close();
  rmSync(dir, { recursive: true, force: true });
});

const profileOf = (itemId: string) => {
  const items = new TelosItemStore(telos.dbPath, { readOnly: true });
  try {
    return { profile: items.itemProfile(itemId), item: items.read(itemId) };
  } finally {
    items.close();
  }
};

it('creates one Telos feature per seat, under its class profile, with a creation receipt', () => {
  const port = telosSeatItems(() => telos.dbPath);
  seats.createSeat({ id: 'ops', title: 'Ops', seatClass: 'work' });
  seats.createSeat({ id: 'home', title: 'Home', seatClass: 'personal' });
  const ops = ensureSeatTelosItem(seats, 'ops', port);
  const home = ensureSeatTelosItem(seats, 'home', port);
  expect(ops).not.toBe(home);
  expect(seats.seat('ops').telosItemId).toBe(ops);
  expect(profileOf(ops)).toMatchObject({
    profile: 'work',
    item: {
      summary: 'CoS seat: Ops — term history',
      workLevel: 'feature',
      status: 'active',
      updates: [{ sessionId: 'seat:ops', note: 'Provisioned by Mitzo for seat ops.' }],
    },
  });
  expect(profileOf(home).profile).toBe('personal');
  // Artifacts can be saved to it.
  const artifacts = new TelosArtifactStore(telos.dbPath);
  try {
    expect(
      artifacts.save({
        itemId: ops,
        filename: 'cos-seat-ops-ledgers.md',
        title: 'CoS seat ops ledger snapshot',
        bytes: Buffer.from('# Ops'),
        sessionId: 'term-1',
        requestId: 'r1',
      }),
    ).toMatchObject({ revision: 1 });
  } finally {
    artifacts.close();
  }
});

it('is idempotent: a lost seat save and a renamed seat reuse the committed item', () => {
  const port = telosSeatItems(() => telos.dbPath);
  seats.createSeat({ id: 'ops', title: 'Ops', seatClass: 'work' });
  const first = ensureSeatTelosItem(seats, 'ops', port);
  // The seat record lost its item (as if the save after creation never landed)
  // and the seat was renamed: the creation receipt still names the same item.
  seats.updateSeat('ops', { telosItemId: null, title: 'Operations' });
  expect(ensureSeatTelosItem(seats, 'ops', port)).toBe(first);
  const items = new TelosItemStore(telos.dbPath, { readOnly: true });
  try {
    expect(items.searchOpen('CoS seat', {})).toHaveLength(1);
  } finally {
    items.close();
  }
});

it('keeps an operator-chosen item and never provisions over it', () => {
  const port = telosSeatItems(() => telos.dbPath);
  seats.createSeat({ id: 'ops', title: 'Ops', seatClass: 'work', telosItemId: 'studio' });
  expect(ensureSeatTelosItem(seats, 'ops', port)).toBe('studio');
  const items = new TelosItemStore(telos.dbPath, { readOnly: true });
  try {
    expect(items.searchOpen('CoS seat', {})).toHaveLength(0);
  } finally {
    items.close();
  }
});

it('reports an unavailable Telos with a stable code and leaves the seat unchanged', () => {
  const port = telosSeatItems(() => join(dir, 'missing', 'telos.db'));
  seats.createSeat({ id: 'ops', title: 'Ops', seatClass: 'work' });
  let error: unknown;
  try {
    ensureSeatTelosItem(seats, 'ops', port);
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(SeatTelosItemError);
  expect((error as SeatTelosItemError).toJSON()).toMatchObject({
    code: 'telos_item_unavailable',
    seat: 'ops',
  });
  expect(seats.seat('ops').telosItemId).toBeNull();
});

it('searches open items by name within the seat label policy', () => {
  const port = telosSeatItems(() => telos.dbPath);
  seats.createSeat({ id: 'home', title: 'Home', seatClass: 'personal' });
  const home = ensureSeatTelosItem(seats, 'home', port);
  // "Home studio" is a manual (work-side) item: a work seat sees it, a personal seat doesn't.
  expect(port.search('home', 'work').map((item) => item.id)).toEqual(['studio']);
  expect(port.search('home', 'personal').map((item) => item.id)).toEqual([home]);
  expect(port.search('100%_', 'work')).toEqual([]);
  expect(port.describe('studio')).toMatchObject({ id: 'studio', summary: 'Home studio' });
  expect(port.describe('nope0000')).toBeNull();
  expect(port.profile('nope0000')).toBeNull();
});

it('finds a personal item behind hundreds of newer work items', () => {
  const port = telosSeatItems(() => telos.dbPath);
  seats.createSeat({ id: 'home', title: 'Home', seatClass: 'personal' });
  const home = ensureSeatTelosItem(seats, 'home', port);
  const insert = telos.db.prepare(
    `INSERT INTO items (id,summary,intent,rationale,acceptance_criteria,profile,priority,context_hints,
     first_seen,last_seen,created_at,updated_at) VALUES (?,?,'','','[]','work',5,'{}',?,?,?,?)`,
  );
  const later = '2999-01-01T00:00:00';
  for (let i = 0; i < 250; i += 1)
    insert.run(`work${String(i).padStart(4, '0')}`, `Work item ${i}`, later, later, later, later);
  expect(port.search('', 'personal').map((item) => item.id)).toEqual([home]);
  expect(port.search('', 'work')).toHaveLength(20);
});

it('creates a new item under the new class after a class change before history', () => {
  const port = telosSeatItems(() => telos.dbPath);
  seats.createSeat({ id: 'side', title: 'Side', seatClass: 'work' });
  const work = ensureSeatTelosItem(seats, 'side', port);
  seats.updateSeat('side', {
    seatClass: 'personal',
    readableLabels: ['personal'],
    telosItemId: null,
  });
  const personal = ensureSeatTelosItem(seats, 'side', port);
  expect(personal).not.toBe(work);
  expect(port.profile(personal)).toBe('personal');
});

it('keeps personal and work history apart', () => {
  expect(seatMayUseProfile('personal', 'personal')).toBe(true);
  expect(seatMayUseProfile('personal', 'work')).toBe(false);
  expect(seatMayUseProfile('personal', 'manual')).toBe(false);
  expect(seatMayUseProfile('work', 'work')).toBe(true);
  expect(seatMayUseProfile('work', 'manual')).toBe(true);
  expect(seatMayUseProfile('work', 'personal')).toBe(false);
});
