import type { DatabaseSync } from 'node:sqlite';

// Tables in the release service's private store. Signed records are kept as the JSON the
// service received or produced, beside the hash columns the state rules read.
export function migrateVaultStore(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mandates (
      order_id        TEXT PRIMARY KEY,
      mandate_hash    TEXT NOT NULL,
      mandate_json    TEXT NOT NULL,
      allowed_fields  TEXT NOT NULL,
      invoice_json    TEXT NOT NULL,
      salts_json      TEXT NOT NULL,
      created_at      INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS reservations (
      order_id              TEXT PRIMARY KEY,
      acceptance_hash       TEXT NOT NULL,
      release_request_hash  TEXT NOT NULL,
      provider_signer       TEXT NOT NULL,
      delivery_id           TEXT NOT NULL,
      names_json            TEXT NOT NULL,
      agreed_fee            TEXT NOT NULL,
      authorized_at         INTEGER NOT NULL,
      state                 TEXT NOT NULL CHECK (state IN ('RESERVED', 'DELIVERED')),
      ack_json              TEXT,
      receipt_json          TEXT
    ) STRICT;

    CREATE TABLE IF NOT EXISTS routes (
      provider_signer  TEXT PRIMARY KEY,
      base_url         TEXT NOT NULL,
      payout_address   TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS outbound_requests (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      provider_signer  TEXT NOT NULL,
      method           TEXT NOT NULL,
      path             TEXT NOT NULL,
      body_bytes       INTEGER NOT NULL,
      sent_at          INTEGER NOT NULL,
      state            TEXT NOT NULL CHECK (state IN ('PENDING', 'DISPATCHED'))
    ) STRICT;

    CREATE TABLE IF NOT EXISTS payables_status (
      order_id    TEXT PRIMARY KEY,
      status      TEXT NOT NULL,
      result_json TEXT NOT NULL,
      updated_at  INTEGER NOT NULL
    ) STRICT;
  `);
}
