import { afterEach, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventStore } from '../event-store.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// A worker rotation's successor prepares a second session on its predecessor's
// workspace (docs/features/worker-rotation.md, "Workspace transfer"): the
// table-level UNIQUE(workspace_id) of earlier releases moves into code.
it('migrates the one-session-per-workspace constraint into code without losing receipts', () => {
  const root = mkdtempSync(join(tmpdir(), 'mitzo-preparations-'));
  roots.push(root);
  const path = join(root, 'events.db');
  const legacy = new Database(path);
  legacy.exec(`CREATE TABLE ordinary_session_preparations (
    operation_id TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE, workspace_id TEXT NOT NULL UNIQUE,
    receipt TEXT NOT NULL, metadata TEXT NOT NULL);
    INSERT INTO ordinary_session_preparations VALUES ('op-1','session-1','workspace-1','{}','{}');`);
  legacy.close();

  const events = new EventStore(path);
  events.close();
  const db = new Database(path);
  const unique = (
    db.prepare("PRAGMA index_list('ordinary_session_preparations')").all() as Array<{
      name: string;
      unique: number;
    }>
  ).filter((index) => index.unique === 1);
  const uniqueColumns = unique.flatMap((index) =>
    (db.prepare(`PRAGMA index_info('${index.name}')`).all() as Array<{ name: string }>).map(
      (column) => column.name,
    ),
  );
  expect(uniqueColumns.sort()).toEqual(['operation_id', 'session_id']);
  expect(db.prepare('SELECT * FROM ordinary_session_preparations').all()).toEqual([
    {
      operation_id: 'op-1',
      session_id: 'session-1',
      workspace_id: 'workspace-1',
      receipt: '{}',
      metadata: '{}',
    },
  ]);
  // A second session on the same workspace is now possible at the table level.
  db.prepare(
    "INSERT INTO ordinary_session_preparations VALUES ('op-2','session-2','workspace-1','{}','{}')",
  ).run();
  db.close();
  // Reopening is a no-op.
  new EventStore(path).close();
});
