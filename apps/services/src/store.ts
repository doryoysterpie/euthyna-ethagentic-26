import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { RecordName } from '@euthyna/shared';
import { parseStrictJson } from './chain/strict-json.ts';
import { parseSigned, type Signed } from './records/wire.ts';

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
 * A statement whose integer columns are read as bigint. Every read of a stored row goes through
 * this, so an integer beyond 2^53 is read exactly instead of throwing or losing precision.
 */
export function readStatement(db: DatabaseSync, sql: string): StatementSync {
  const stmt = db.prepare(sql);
  stmt.setReadBigInts(true);
  return stmt;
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

/**
 * A stored row that is not in the shape or bounds its writer must give it: a signed record outside
 * its type's intervals (every time within 0..MAX_SECONDS), or JSON that is not the stored shape. The
 * message is fixed and quotes nothing from the row.
 */
export class StoredRecordError extends Error {
  constructor() {
    super('a stored record is outside the shape or bounds of its type');
  }
}

/** Parses stored JSON text strictly (parseStrictJson); throws StoredRecordError, never the parser's message, on text it refuses. */
export function storedJson(text: string): unknown {
  try {
    return parseStrictJson(text);
  } catch {
    throw new StoredRecordError();
  }
}

/**
 * Parses a stored signed record through the record parser, the same bounds and shape every record
 * received on the wire must meet. Every store write and every store read of a signed record goes
 * through this, so a row the parser would refuse is neither written nor served.
 */
export function storedSigned<N extends RecordName>(name: N, text: string): Signed<N> {
  try {
    return parseSigned(name, parseStrictJson(text));
  } catch {
    throw new StoredRecordError();
  }
}
