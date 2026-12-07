import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../logger.js', () => ({
  createLogger: () => ({ warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
const { SeatStore } = await import('../seat-store.js');

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'seat-repositories-'));
  warn.mockReset();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A store seeded before the repositories column existed, after `prepare` ran. */
function legacyStore(prepare: (store: InstanceType<typeof SeatStore>) => void) {
  const path = join(dir, `legacy-${crypto.randomUUID()}.db`);
  const store = new SeatStore(path);
  store.seedDefaultSeats();
  prepare(store);
  store.close();
  const raw = new Database(path);
  raw.exec('ALTER TABLE seats DROP COLUMN repositories');
  raw.close();
  return new SeatStore(path);
}

it('leaves a renamed or archived Mitzo seat without the seed repositories', () => {
  const renamed = legacyStore((store) => store.updateSeat('mitzo', { title: 'Mitzo PO' }));
  expect(renamed.seat('mitzo').repositories).toEqual([]);
  renamed.close();
  const archived = legacyStore((store) => store.archiveSeat('mitzo'));
  expect(archived.seat('mitzo').repositories).toEqual([]);
  archived.close();
  const untouched = legacyStore(() => {});
  expect(untouched.seat('mitzo').repositories).toEqual([
    { repo: 'dimakis/mitzo', mergeOrder: true },
  ]);
  untouched.close();
});

it('reads unreadable stored repositories as none and reports each seat once, by id', () => {
  const path = join(dir, 'corrupt.db');
  const store = new SeatStore(path);
  store.seedDefaultSeats();
  const raw = new Database(path);
  raw.prepare("UPDATE seats SET repositories='{not json' WHERE id='mitzo'").run();
  raw.prepare(`UPDATE seats SET repositories='[{"repo":"no slash"}]' WHERE id='work-cos'`).run();
  raw.close();
  for (let read = 0; read < 3; read += 1) {
    expect(store.seat('mitzo').repositories).toEqual([]);
    expect(store.seat('work-cos').repositories).toEqual([]);
    store.mergeOrderOwners();
  }
  expect(warn).toHaveBeenCalledTimes(2);
  expect(warn).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({
      code: 'seat_repositories_invalid',
      seat: 'mitzo',
      causeType: 'SyntaxError',
    }),
  );
  expect(warn).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ code: 'seat_repositories_invalid', seat: 'work-cos' }),
  );
  store.close();
});
