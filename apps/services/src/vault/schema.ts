import type { DatabaseSync } from 'node:sqlite';
import { writeTransaction } from '../store.ts';

// Tables in the release service's private store. Signed records are kept as the JSON the
// service received or produced, beside the hash columns the state rules read.
//
// The store carries its schema version in PRAGMA user_version. Version 2 is the current schema.
// A store at version 0 with tables is a store written before versions: its tables are rebuilt to
// version 2 in one transaction, every row kept. A reservation from such a store has no recorded
// agreed fee (agreed_fee NULL); every outbound row it holds becomes INDETERMINATE, because those
// versions did not record whether the transport was reached. Any other shape, or a version newer
// than 2, stops the service.
//
// outbound_requests.state: PENDING, logged and not yet handed to the transport by this process;
// DISPATCHED, handed to the transport; REFUSED, refused at the dispatch check, nothing sent;
// INDETERMINATE, logged by a process that stopped before marking it, so whether it reached the
// transport is unknown.

export const VAULT_SCHEMA_VERSION = 2;

const TABLES = {
  mandates: `
    CREATE TABLE mandates (
      order_id        TEXT PRIMARY KEY,
      mandate_hash    TEXT NOT NULL,
      mandate_json    TEXT NOT NULL,
      allowed_fields  TEXT NOT NULL,
      invoice_json    TEXT NOT NULL,
      salts_json      TEXT NOT NULL,
      created_at      INTEGER NOT NULL
    ) STRICT`,
  reservations: `
    CREATE TABLE reservations (
      order_id              TEXT PRIMARY KEY,
      acceptance_hash       TEXT NOT NULL,
      release_request_hash  TEXT NOT NULL,
      provider_signer       TEXT NOT NULL,
      delivery_id           TEXT NOT NULL,
      names_json            TEXT NOT NULL,
      agreed_fee            TEXT,
      authorized_at         INTEGER NOT NULL,
      state                 TEXT NOT NULL CHECK (state IN ('RESERVED', 'DELIVERED')),
      ack_json              TEXT,
      receipt_json          TEXT
    ) STRICT`,
  routes: `
    CREATE TABLE routes (
      provider_signer  TEXT PRIMARY KEY,
      base_url         TEXT NOT NULL,
      payout_address   TEXT NOT NULL
    ) STRICT`,
  outbound_requests: `
    CREATE TABLE outbound_requests (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      provider_signer  TEXT NOT NULL,
      method           TEXT NOT NULL,
      path             TEXT NOT NULL,
      body_bytes       INTEGER NOT NULL,
      sent_at          INTEGER NOT NULL,
      state            TEXT NOT NULL CHECK (state IN ('PENDING', 'DISPATCHED', 'REFUSED', 'INDETERMINATE'))
    ) STRICT`,
  payables_status: `
    CREATE TABLE payables_status (
      order_id    TEXT PRIMARY KEY,
      status      TEXT NOT NULL,
      result_json TEXT NOT NULL,
      updated_at  INTEGER NOT NULL
    ) STRICT`,
} as const;
type Table = keyof typeof TABLES;

/** The columns of each table in the two shapes written before versions. */
const UNVERSIONED: Record<Table, ReadonlyArray<readonly string[]>> = {
  mandates: [['order_id', 'mandate_hash', 'mandate_json', 'allowed_fields', 'invoice_json', 'salts_json', 'created_at']],
  reservations: [
    ['order_id', 'acceptance_hash', 'release_request_hash', 'provider_signer', 'delivery_id', 'names_json', 'authorized_at', 'state', 'ack_json', 'receipt_json'],
    ['order_id', 'acceptance_hash', 'release_request_hash', 'provider_signer', 'delivery_id', 'names_json', 'agreed_fee', 'authorized_at', 'state', 'ack_json', 'receipt_json'],
  ],
  routes: [['provider_signer', 'base_url', 'payout_address']],
  outbound_requests: [
    ['id', 'provider_signer', 'method', 'path', 'body_bytes', 'sent_at'],
    ['id', 'provider_signer', 'method', 'path', 'body_bytes', 'sent_at', 'state'],
  ],
  payables_status: [['order_id', 'status', 'result_json', 'updated_at']],
};

export class StoreVersionError extends Error {}

const versionOf = (db: DatabaseSync) => Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
const columnsOf = (db: DatabaseSync, table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
const tablesOf = (db: DatabaseSync) =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'sqlite_sequence'").all() as Array<{ name: string }>).map((t) => t.name).sort();

export function migrateVaultStore(db: DatabaseSync): void {
  writeTransaction(db, () => {
    const version = versionOf(db);
    if (version === VAULT_SCHEMA_VERSION) return;
    if (version !== 0) throw new StoreVersionError(`the vault store is at schema version ${version}; this service reads version ${VAULT_SCHEMA_VERSION}`);
    const present = tablesOf(db);
    if (present.length === 0) {
      for (const sql of Object.values(TABLES)) db.exec(sql);
    } else {
      upgradeUnversioned(db, present);
    }
    db.exec(`PRAGMA user_version = ${VAULT_SCHEMA_VERSION}`);
  });
}

/** Rebuilds each table of a store written before versions to version 2, keeping every row. */
function upgradeUnversioned(db: DatabaseSync, present: readonly string[]): void {
  const names = Object.keys(TABLES).sort();
  if (present.join() !== names.join()) throw new StoreVersionError(`the vault store has tables ${present.join(', ')}, not ${names.join(', ')}`);
  for (const table of names as Table[]) {
    const columns = columnsOf(db, table);
    if (!UNVERSIONED[table].some((shape) => shape.join() === columns.join())) {
      throw new StoreVersionError(`the vault store's ${table} has columns ${columns.join(', ')}, which no earlier version wrote`);
    }
  }
  const readSequence = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'outbound_requests'");
  readSequence.setReadBigInts(true);
  const sequence = readSequence.get() as { seq: bigint } | undefined;
  for (const table of names as Table[]) {
    const columns = columnsOf(db, table);
    db.exec(`ALTER TABLE ${table} RENAME TO ${table}_unversioned`);
    db.exec(TABLES[table]);
    const target = columnsOf(db, table);
    const select = target.map((c) => {
      if (columns.includes(c) && !(table === 'outbound_requests' && c === 'state')) return c;
      if (table === 'outbound_requests' && c === 'state') return "'INDETERMINATE'";
      if (table === 'reservations' && c === 'agreed_fee') return 'NULL';
      throw new StoreVersionError(`no value for ${table}.${c}`);
    });
    db.exec(`INSERT INTO ${table} (${target.join(', ')}) SELECT ${select.join(', ')} FROM ${table}_unversioned`);
    db.exec(`DROP TABLE ${table}_unversioned`);
  }
  if (sequence !== undefined) db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'outbound_requests'").run(sequence.seq);
}
