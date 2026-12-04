import type { DatabaseSync } from 'node:sqlite';

// The buyer's own store. Before its first POST /release for an order, the buyer writes the exact
// release body it is about to send, and the provider it chose. After a restart it sends those
// stored bytes again instead of signing a new acceptance and request, which the vault would
// refuse as a competing acceptance. The first body stored for an order is kept.

export function migrateBuyerStore(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS releases (
      order_id  TEXT PRIMARY KEY,
      provider  TEXT NOT NULL,
      body      TEXT NOT NULL
    )
  `);
}

export interface StoredRelease {
  readonly provider: string;
  /** The release body as sent, byte for byte. */
  readonly body: string;
}

export function readStoredRelease(db: DatabaseSync, orderId: string): StoredRelease | undefined {
  const row = db.prepare('SELECT provider, body FROM releases WHERE order_id = ?').get(orderId.toLowerCase()) as StoredRelease | undefined;
  return row === undefined ? undefined : { provider: row.provider, body: row.body };
}

/** Stores the body unless one is already stored for the order, and returns the stored one. */
export function storeRelease(db: DatabaseSync, orderId: string, release: StoredRelease): StoredRelease {
  db.prepare('INSERT OR IGNORE INTO releases (order_id, provider, body) VALUES (?, ?, ?)').run(orderId.toLowerCase(), release.provider, release.body);
  return readStoredRelease(db, orderId)!;
}
