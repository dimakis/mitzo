import type Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { EventStore } from '@mitzo/protocol/event-store';

// The synchronous owner fence reads these fixed statements on every check.
// They are compiled once per connection; each call must still read the current
// row, and a closed store must still refuse.

const stores: EventStore[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
});

it('compiles fence reads once while every read observes the current rows', () => {
  const store = new EventStore(':memory:');
  stores.push(store);
  const session = { id: 'login', expiresAt: Date.now() + 60000 };
  const fence = () => ({
    revoked: store.isAuthSessionRevoked(session),
    command: store.getSendCommand('command'),
    admission: store.getOrdinaryCommandAdmission('command'),
    context: store.getOrdinaryContributorContextEvents('chat').length,
  });
  expect(fence()).toEqual({
    revoked: false,
    command: undefined,
    admission: undefined,
    context: 0,
  });
  const db = (store as unknown as { db: Database.Database }).db;
  const original = db.prepare.bind(db);
  const prepared = vi.spyOn(db, 'prepare').mockImplementation((sql) => original(sql));
  store.revokeAuthSession(session);
  prepared.mockClear();
  expect(fence().revoked).toBe(true);
  original('DELETE FROM auth_revocations').run();
  expect(fence().revoked).toBe(false);
  expect(prepared).not.toHaveBeenCalled();
});

it('refuses fence reads after close', () => {
  const store = new EventStore(':memory:');
  const session = { id: 'login', expiresAt: Date.now() + 60000 };
  expect(store.isAuthSessionRevoked(session)).toBe(false);
  store.close();
  expect(() => store.isAuthSessionRevoked(session)).toThrow();
  expect(() => store.getSendCommand('command')).toThrow();
});
