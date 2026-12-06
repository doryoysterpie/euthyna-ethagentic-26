import type { DatabaseSync } from 'node:sqlite';
import { parseStrictJson } from '../chain/strict-json.ts';
import { isFieldName } from '../records/leaves.ts';
import { StoredRecordError, storedJson } from '../store.ts';
import { parseReleaseBody } from '../vault/release-checks.ts';

// The buyer's own store. Before its first POST /release for an order, the buyer writes the exact
// release body it is about to send, and the provider it chose. After a restart it sends those
// stored bytes again instead of signing a new acceptance and request, which the vault would
// refuse as a competing acceptance. The first body stored for an order is kept. The order runner
// also stores, in the same transaction, the context it needs to finish the order without asking for
// new quotes: the openings of both quotes and the decision rationale. The body is parsed by the
// vault's own release-body parser, with the record parser's bounds, and the context by its stored
// shape, before either is written and again when it is read; a row outside them throws
// StoredRecordError and is neither written nor sent.

const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
const PROVIDERS = new Set(['alpha', 'beta']);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function isOpening(v: unknown): boolean {
  return (
    isObject(v) &&
    Array.isArray(v.requiredFields) &&
    v.requiredFields.every((n) => typeof n === 'string' && isFieldName(n)) &&
    typeof v.quoteFieldsSalt === 'string' &&
    BYTES32.test(v.quoteFieldsSalt)
  );
}

/** Throws StoredRecordError unless `release` is a body and context the order runner could have written. */
function checkRelease(release: StoredRelease): StoredRelease {
  if (!PROVIDERS.has(release.provider)) throw new StoredRecordError();
  try {
    parseReleaseBody(parseStrictJson(release.body));
  } catch {
    throw new StoredRecordError();
  }
  if (release.context !== undefined) {
    const c = storedJson(release.context);
    if (
      !isObject(c) ||
      typeof c.winner !== 'string' ||
      !PROVIDERS.has(c.winner) ||
      !isObject(c.openings) ||
      !isOpening(c.openings.alpha) ||
      !isOpening(c.openings.beta) ||
      typeof c.decisionRationale !== 'string'
    ) {
      throw new StoredRecordError();
    }
  }
  return release;
}

export function migrateBuyerStore(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS releases (
      order_id  TEXT PRIMARY KEY,
      provider  TEXT NOT NULL,
      body      TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS release_context (
      order_id  TEXT PRIMARY KEY REFERENCES releases (order_id),
      context   TEXT NOT NULL
    )
  `);
}

export interface StoredRelease {
  readonly provider: string;
  /** The release body as sent, byte for byte. */
  readonly body: string;
  /** JSON the order runner stores with the body; absent for a body stored without one. */
  readonly context?: string;
}

export function readStoredRelease(db: DatabaseSync, orderId: string): StoredRelease | undefined {
  const row = db
    .prepare('SELECT r.provider, r.body, c.context FROM releases r LEFT JOIN release_context c ON c.order_id = r.order_id WHERE r.order_id = ?')
    .get(orderId.toLowerCase()) as { provider: string; body: string; context: string | null } | undefined;
  if (row === undefined) return undefined;
  return checkRelease(row.context === null ? { provider: row.provider, body: row.body } : { provider: row.provider, body: row.body, context: row.context });
}

/** Stores the body, and its context if given, unless a body is already stored for the order; returns the stored one. */
export function storeRelease(db: DatabaseSync, orderId: string, release: StoredRelease): StoredRelease {
  const id = orderId.toLowerCase();
  checkRelease(release);
  db.exec('BEGIN IMMEDIATE');
  try {
    const added = db.prepare('INSERT OR IGNORE INTO releases (order_id, provider, body) VALUES (?, ?, ?)').run(id, release.provider, release.body);
    if (Number(added.changes) === 1 && release.context !== undefined) {
      db.prepare('INSERT INTO release_context (order_id, context) VALUES (?, ?)').run(id, release.context);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return readStoredRelease(db, orderId)!;
}
