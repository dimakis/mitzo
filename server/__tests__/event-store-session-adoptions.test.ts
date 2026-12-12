import { afterEach, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventStore } from '../event-store.js';

// A worker rotation's successor prepares its session on its predecessor's
// workspace (docs/features/worker-rotation.md, "Workspace transfer"). The
// schema, not only code, keeps the custody invariants of both tables: one
// writer per tree, always.
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const receipt = (operation: string, session: string, workspace: string) =>
  JSON.stringify({ allocationOperationId: operation, sessionId: session, workspaceId: workspace });
const LEGACY_DDL = `CREATE TABLE ordinary_session_preparations (
  operation_id TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE, workspace_id TEXT NOT NULL UNIQUE,
  receipt TEXT NOT NULL, metadata TEXT NOT NULL)`;

/** A database written by the previous release (ws-1 prepared for session-1), then upgraded. */
function upgraded() {
  const root = mkdtempSync(join(tmpdir(), 'mitzo-adoptions-'));
  roots.push(root);
  const path = join(root, 'events.db');
  const legacy = new Database(path);
  legacy.exec(LEGACY_DDL);
  legacy
    .prepare('INSERT INTO ordinary_session_preparations VALUES (?,?,?,?,?)')
    .run('op-1', 'session-1', 'ws-1', receipt('op-1', 'session-1', 'ws-1'), '{}');
  legacy.close();
  new EventStore(path).close();
  return { db: new Database(path), path };
}
const prepare = (db: Database.Database, operation: string, session: string, workspace: string) =>
  db
    .prepare('INSERT INTO ordinary_session_preparations VALUES (?,?,?,?,?)')
    .run(operation, session, workspace, receipt(operation, session, workspace), '{}');
/** What `prepareOrdinarySession` does for an adoption: hand on, then insert. */
const adopt = (
  db: Database.Database,
  input: {
    operation: string;
    session: string;
    holder: string;
    predecessor: string;
    workspace?: string;
  },
) =>
  db.transaction(() => {
    const workspace = input.workspace ?? 'ws-1';
    db.prepare(
      `UPDATE ordinary_session_adoptions SET state='released', released_by=?
        WHERE workspace_id=? AND session_id=? AND state='active'`,
    ).run(input.operation, workspace, input.predecessor);
    db.prepare(
      `INSERT INTO ordinary_session_adoptions
        (operation_id, session_id, workspace_id, rotation_holder, predecessor_session_id, receipt, metadata)
        VALUES (?,?,?,?,?,?,?)`,
    ).run(
      input.operation,
      input.session,
      workspace,
      input.holder,
      input.predecessor,
      receipt(input.operation, input.session, workspace),
      '{}',
    );
  })();
const states = (db: Database.Database) =>
  db
    .prepare('SELECT session_id, state FROM ordinary_session_adoptions ORDER BY rowid')
    .all() as Array<{ session_id: string; state: string }>;

it('keeps one ordinary preparation per workspace in the schema', () => {
  const { db } = upgraded();
  expect(() => prepare(db, 'op-2', 'session-2', 'ws-1')).toThrow(
    /UNIQUE constraint failed: ordinary_session_preparations\.workspace_id/,
  );
  db.close();
});

it('refuses two launches holding one tree at the same time, and a repeat of one launch', () => {
  const { db } = upgraded();
  adopt(db, {
    operation: 'op-a',
    session: 'succ-a',
    holder: 'rotation-1',
    predecessor: 'session-1',
  });
  // A second, concurrent launch from the same predecessor.
  expect(() =>
    adopt(db, {
      operation: 'op-b',
      session: 'succ-b',
      holder: 'rotation-2',
      predecessor: 'session-1',
    }),
  ).toThrow(/not from the workspace holder/);
  // The same launch again (even from the current holder).
  expect(() =>
    adopt(db, {
      operation: 'op-c',
      session: 'succ-c',
      holder: 'rotation-1',
      predecessor: 'succ-a',
    }),
  ).toThrow(/UNIQUE constraint failed/);
  // The partial unique index is the last line: one active adoption per workspace.
  const index = db
    .prepare("SELECT sql FROM sqlite_master WHERE name='ordinary_session_adoptions_active'")
    .get() as { sql: string };
  expect(index.sql.replace(/\s+/g, ' ')).toMatch(
    /UNIQUE INDEX .*\(workspace_id\) WHERE state = 'active'/,
  );
  expect(states(db)).toEqual([{ session_id: 'succ-a', state: 'active' }]);
  db.close();
});

it('hands the tree along the chain only from its holder, and a give-back restores the previous holder', () => {
  const { db, path } = upgraded();
  adopt(db, { operation: 'op-2', session: 'w2', holder: 'rotation-1', predecessor: 'session-1' });
  // The original owner is no longer the holder once the tree moved on.
  expect(() =>
    adopt(db, { operation: 'op-x', session: 'wx', holder: 'rotation-x', predecessor: 'session-1' }),
  ).toThrow(/not from the workspace holder/);
  adopt(db, { operation: 'op-3', session: 'w3', holder: 'rotation-2', predecessor: 'w2' });
  expect(states(db)).toEqual([
    { session_id: 'w2', state: 'released' },
    { session_id: 'w3', state: 'active' },
  ]);
  db.close();
  const events = new EventStore(path);
  events.returnSessionAdoption('w3');
  events.returnSessionAdoption('w3');
  events.close();
  const reopened = new Database(path);
  expect(states(reopened)).toEqual([
    { session_id: 'w2', state: 'active' },
    { session_id: 'w3', state: 'returned' },
  ]);
  // A later attempt of w2's rotation (its own launch identity) may adopt again.
  adopt(reopened, {
    operation: 'op-4',
    session: 'w4',
    holder: 'rotation-2:attempt-2',
    predecessor: 'w2',
  });
  reopened.close();
});

it('lets the custody owner check the event-store holder before it moves anything', () => {
  const { db, path } = upgraded();
  db.close();
  const events = new EventStore(path);
  expect(() => events.assertSessionAdoptableFrom('ws-1', 'session-1', 'succ-a')).not.toThrow();
  expect(() => events.assertSessionAdoptableFrom('ws-1', 'someone', 'succ-a')).toThrow(
    /Another ordinary session/,
  );
  events.close();
  const raw = new Database(path);
  adopt(raw, {
    operation: 'op-a',
    session: 'succ-a',
    holder: 'rotation-1',
    predecessor: 'session-1',
  });
  raw.close();
  const reopened = new EventStore(path);
  // The adopting successor itself (a resumed launch) and its holder are accepted...
  expect(() => reopened.assertSessionAdoptableFrom('ws-1', 'session-1', 'succ-a')).not.toThrow();
  expect(() => reopened.assertSessionAdoptableFrom('ws-1', 'succ-a', 'succ-b')).not.toThrow();
  // ...a stale or concurrent holder is refused.
  expect(() => reopened.assertSessionAdoptableFrom('ws-1', 'session-1', 'succ-b')).toThrow(
    /Another session adoption/,
  );
  reopened.close();
});

it('refuses an ordinary preparation racing an adoption of the same tree, either way round', () => {
  const { db } = upgraded();
  // Adoption first: no ordinary preparation may then claim the tree.
  adopt(db, {
    operation: 'op-a',
    session: 'succ-a',
    holder: 'rotation-1',
    predecessor: 'owner-2',
    workspace: 'ws-2',
  });
  expect(() => prepare(db, 'op-p', 'session-p', 'ws-2')).toThrow(/workspace is adopted/);
  // An ordinary preparation held by someone else: no adoption from another predecessor.
  prepare(db, 'op-3', 'session-3', 'ws-3');
  expect(() =>
    adopt(db, {
      operation: 'op-b',
      session: 'succ-b',
      holder: 'rotation-2',
      predecessor: 'not-the-owner',
      workspace: 'ws-3',
    }),
  ).toThrow(/not from the workspace holder/);
  db.close();
});

it('binds each adoption to its receipt and keeps identities disjoint from ordinary preparations', () => {
  const { db } = upgraded();
  const insert = (values: unknown[]) =>
    db
      .prepare(
        `INSERT INTO ordinary_session_adoptions
          (operation_id, session_id, workspace_id, rotation_holder, predecessor_session_id, receipt, metadata)
          VALUES (?,?,?,?,?,?,?)`,
      )
      .run(...values);
  expect(() =>
    insert([
      'op-d',
      'succ-d',
      'ws-1',
      'rotation-1',
      'session-1',
      receipt('op-d', 'succ-d', 'ws-9'),
      '{}',
    ]),
  ).toThrow(/CHECK constraint failed/);
  expect(() =>
    insert(['op-e', 'succ-e', 'ws-1', '', 'session-1', receipt('op-e', 'succ-e', 'ws-1'), '{}']),
  ).toThrow(/CHECK constraint failed/);
  // Both rows are refused by the schema (whichever trigger SQLite runs first).
  const refused = /already prepared|not from the workspace holder/;
  expect(() =>
    adopt(db, {
      operation: 'op-1',
      session: 'succ',
      holder: 'rotation-1',
      predecessor: 'session-1',
    }),
  ).toThrow(refused);
  expect(() =>
    adopt(db, {
      operation: 'op-y',
      session: 'session-1',
      holder: 'rotation-1',
      predecessor: 'session-0',
    }),
  ).toThrow(refused);
  expect(states(db)).toEqual([]);
  adopt(db, {
    operation: 'op-a',
    session: 'succ-a',
    holder: 'rotation-1',
    predecessor: 'session-1',
  });
  expect(() => prepare(db, 'op-a', 'session-9', 'ws-9')).toThrow(/adopted/);
  db.close();
});

it('is additive: the previous release’s table and statements keep working, and reopening is a no-op', () => {
  const { db, path } = upgraded();
  const definition = (
    db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='ordinary_session_preparations'",
      )
      .get() as { sql: string }
  ).sql;
  expect(definition.replace(/\s+/g, ' ')).toBe(LEGACY_DDL.replace(/\s+/g, ' '));
  // The previous release's own statements, unchanged.
  prepare(db, 'op-2', 'session-2', 'ws-2');
  db.prepare('UPDATE ordinary_session_preparations SET receipt=? WHERE operation_id=?').run(
    receipt('op-2', 'session-2', 'ws-2'),
    'op-2',
  );
  expect(
    db
      .prepare('SELECT operation_id FROM ordinary_session_preparations WHERE session_id=?')
      .get('session-2'),
  ).toEqual({ operation_id: 'op-2' });
  db.close();
  new EventStore(path).close();
});
