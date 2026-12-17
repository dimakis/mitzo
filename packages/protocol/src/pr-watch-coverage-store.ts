import type Database from 'better-sqlite3';
import { PrWatchCoverageRequestSchema, type PrWatchCoverageRequest } from './pr-watch-coverage.js';

/** Retained coverage requests, one row per repository. Borrows EventStore's
 * SQLite owner; callers own authorization and the connection change. */
export class PrWatchCoverageStore {
  constructor(private readonly db: Database.Database) {
    db.exec(
      'CREATE TABLE IF NOT EXISTS pr_watch_coverage(repository TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, data TEXT NOT NULL)',
    );
  }
  private parse(row: { data: string } | undefined) {
    return row ? PrWatchCoverageRequestSchema.parse(JSON.parse(row.data)) : undefined;
  }
  get(repository: string): PrWatchCoverageRequest | undefined {
    return this.parse(
      this.db
        .prepare('SELECT data FROM pr_watch_coverage WHERE repository=?')
        .get(repository.toLowerCase()) as { data: string } | undefined,
    );
  }
  find(id: string): PrWatchCoverageRequest | undefined {
    return this.parse(
      this.db.prepare('SELECT data FROM pr_watch_coverage WHERE id=?').get(id) as
        { data: string } | undefined,
    );
  }
  list(limit = 50): PrWatchCoverageRequest[] {
    return (
      this.db
        .prepare(
          "SELECT data FROM pr_watch_coverage ORDER BY json_extract(data,'$.requestedAt') DESC LIMIT ?",
        )
        .all(limit) as { data: string }[]
    ).map((r) => this.parse(r)!);
  }
  /** Replace the repository's row only when it still holds `expected` (by id),
   * or none when `expected` is null. False when another writer got there first. */
  put(next: PrWatchCoverageRequest, expected: { id: string; state: string } | null): boolean {
    const value = PrWatchCoverageRequestSchema.parse(next);
    const key = value.repository.toLowerCase();
    return this.db.transaction(() => {
      const current = this.get(key);
      if (
        expected === null
          ? current
          : current?.id !== expected.id || current.state !== expected.state
      )
        return false;
      if (current && current.id !== value.id)
        this.db.prepare('DELETE FROM pr_watch_coverage WHERE repository=?').run(key);
      this.db
        .prepare(
          'INSERT INTO pr_watch_coverage(repository,id,data) VALUES(?,?,?) ON CONFLICT(repository) DO UPDATE SET id=excluded.id, data=excluded.data',
        )
        .run(key, value.id, JSON.stringify(value));
      return true;
    })();
  }
  /** Remove a settled request only while it is still `expected`. */
  retire(expected: { id: string; state: string }): boolean {
    return this.db.transaction(() => {
      const current = this.find(expected.id);
      if (!current || current.state !== expected.state) return false;
      this.db.prepare('DELETE FROM pr_watch_coverage WHERE id=?').run(expected.id);
      return true;
    })();
  }
}
