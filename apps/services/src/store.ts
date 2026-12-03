import { DatabaseSync } from 'node:sqlite';

// Opens a service's own store with WAL journalling, foreign keys on and a 5-second busy timeout.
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
