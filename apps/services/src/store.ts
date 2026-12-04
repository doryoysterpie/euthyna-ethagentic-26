import { DatabaseSync } from 'node:sqlite';

// Each service holds exactly one connection to its own store. node:sqlite is synchronous,
// so a transaction opened here runs to completion before the event loop serves the next call.
export function openStore(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

/**
 * Runs `work` inside BEGIN IMMEDIATE ... COMMIT, rolling back if it throws.
 * `work` must be synchronous and local: no network call may happen inside a write transaction.
 */
export function writeTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
