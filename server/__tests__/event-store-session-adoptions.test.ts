import { afterEach, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventStore } from '../event-store.js';

// A worker rotation's successor prepares its session on its predecessor's
// workspace (docs/features/worker-rotation.md, "Workspace transfer"). The
// schema, not only code, keeps the custody invariants of both tables.
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const receipt = (operation: string, session: string, workspace: string) =>
  JSON.stringify({ allocationOperationId: operation, sessionId: session, workspaceId: workspace });
const LEGACY_DDL = `CREATE TABLE ordinary_session_preparations (
  operation_id TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE, workspace_id TEXT NOT NULL UNIQUE,
  receipt TEXT NOT NULL, metadata TEXT NOT NULL)`;

function upgraded() {
  const root = mkdtempSync(join(tmpdir(), 'mitzo-adoptions-'));
  roots.push(root);
  const path = join(root, 'events.db');
  // A database written by the previous release.
  const legacy = new Database(path);
  legacy.exec(LEGACY_DDL);
  legacy
    .prepare('INSERT INTO ordinary_session_preparations VALUES (?,?,?,?,?)')
    .run('op-1', 'session-1', 'ws-1', receipt('op-1', 'session-1', 'ws-1'), '{}');
  legacy.close();
  new EventStore(path).close();
  return new Database(path);
}
const adopt = (db: Database.Database, operation: string, session: string, holder: string) =>
  db
    .prepare(
      `INSERT INTO ordinary_session_adoptions
        (operation_id, session_id, workspace_id, rotation_holder, receipt, metadata) VALUES (?,?,?,?,?,?)`,
    )
    .run(operation, session, 'ws-1', holder, receipt(operation, session, 'ws-1'), '{}');

it('keeps one ordinary preparation per workspace in the schema', () => {
  const db = upgraded();
  expect(() =>
    db
      .prepare('INSERT INTO ordinary_session_preparations VALUES (?,?,?,?,?)')
      .run('op-2', 'session-2', 'ws-1', receipt('op-2', 'session-2', 'ws-1'), '{}'),
  ).toThrow(/UNIQUE constraint failed: ordinary_session_preparations\.workspace_id/);
  db.close();
});

it('refuses a second adoption of a workspace by one rotation launch in the schema', () => {
  const db = upgraded();
  adopt(db, 'op-a', 'successor-a', 'rotation-1');
  expect(() => adopt(db, 'op-b', 'successor-b', 'rotation-1')).toThrow(
    /UNIQUE constraint failed: ordinary_session_adoptions\.workspace_id, ordinary_session_adoptions\.rotation_holder/,
  );
  // A later rotation (or a re-flushed attempt) has its own launch identity.
  expect(() => adopt(db, 'op-c', 'successor-c', 'rotation-1:attempt-2')).not.toThrow();
  // Each row is bound to its own receipt and rotation identity.
  expect(() =>
    db
      .prepare(
        `INSERT INTO ordinary_session_adoptions
          (operation_id, session_id, workspace_id, rotation_holder, receipt, metadata) VALUES (?,?,?,?,?,?)`,
      )
      .run(
        'op-d',
        'successor-d',
        'ws-1',
        'rotation-2',
        receipt('op-d', 'successor-d', 'ws-9'),
        '{}',
      ),
  ).toThrow(/CHECK constraint failed/);
  expect(() => adopt(db, 'op-e', 'successor-e', '')).toThrow(/CHECK constraint failed/);
  db.close();
});

it('keeps ordinary and adopted session identities disjoint in the schema', () => {
  const db = upgraded();
  expect(() => adopt(db, 'op-1', 'successor', 'rotation-1')).toThrow(/already prepared/);
  expect(() => adopt(db, 'op-x', 'session-1', 'rotation-1')).toThrow(/already prepared/);
  adopt(db, 'op-a', 'successor-a', 'rotation-1');
  expect(() =>
    db
      .prepare('INSERT INTO ordinary_session_preparations VALUES (?,?,?,?,?)')
      .run('op-a', 'session-9', 'ws-9', receipt('op-a', 'session-9', 'ws-9'), '{}'),
  ).toThrow(/already adopted/);
  db.close();
});

it('is additive: the previous release’s table and statements keep working, and reopening is a no-op', () => {
  const db = upgraded();
  const definition = (
    db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='ordinary_session_preparations'",
      )
      .get() as { sql: string }
  ).sql;
  expect(definition.replace(/\s+/g, ' ')).toBe(LEGACY_DDL.replace(/\s+/g, ' '));
  // The previous release's own statements, unchanged.
  db.prepare('INSERT INTO ordinary_session_preparations VALUES (?,?,?,?,?)').run(
    'op-2',
    'session-2',
    'ws-2',
    receipt('op-2', 'session-2', 'ws-2'),
    '{}',
  );
  db.prepare('UPDATE ordinary_session_preparations SET receipt=? WHERE operation_id=?').run(
    receipt('op-2', 'session-2', 'ws-2'),
    'op-2',
  );
  expect(
    db
      .prepare('SELECT operation_id FROM ordinary_session_preparations WHERE session_id=?')
      .get('session-2'),
  ).toEqual({ operation_id: 'op-2' });
  const path = db.name;
  db.close();
  new EventStore(path).close();
});
