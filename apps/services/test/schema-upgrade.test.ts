// The vault store's schema version. A store written before versions (the two shapes earlier heads
// wrote, at c48e920 and at 18be516) is rebuilt to version 2 keeping every row; any other shape
// or a newer version stops the service and changes nothing.

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { migrateVaultStore, StoreVersionError, VAULT_SCHEMA_VERSION } from '../src/vault/schema.ts';

const COMMON = `
  CREATE TABLE mandates (order_id TEXT PRIMARY KEY, mandate_hash TEXT NOT NULL, mandate_json TEXT NOT NULL,
    allowed_fields TEXT NOT NULL, invoice_json TEXT NOT NULL, salts_json TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
  CREATE TABLE routes (provider_signer TEXT PRIMARY KEY, base_url TEXT NOT NULL, payout_address TEXT NOT NULL) STRICT;
  CREATE TABLE payables_status (order_id TEXT PRIMARY KEY, status TEXT NOT NULL, result_json TEXT NOT NULL, updated_at INTEGER NOT NULL) STRICT;`;

/** The two shapes written before versions. */
const SHAPES = {
  c48e920: `${COMMON}
    CREATE TABLE reservations (order_id TEXT PRIMARY KEY, acceptance_hash TEXT NOT NULL, release_request_hash TEXT NOT NULL,
      provider_signer TEXT NOT NULL, delivery_id TEXT NOT NULL, names_json TEXT NOT NULL, authorized_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('RESERVED', 'DELIVERED')), ack_json TEXT, receipt_json TEXT) STRICT;
    CREATE TABLE outbound_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, provider_signer TEXT NOT NULL, method TEXT NOT NULL,
      path TEXT NOT NULL, body_bytes INTEGER NOT NULL, sent_at INTEGER NOT NULL) STRICT;`,
  '18be516': `${COMMON}
    CREATE TABLE reservations (order_id TEXT PRIMARY KEY, acceptance_hash TEXT NOT NULL, release_request_hash TEXT NOT NULL,
      provider_signer TEXT NOT NULL, delivery_id TEXT NOT NULL, names_json TEXT NOT NULL, agreed_fee TEXT NOT NULL,
      authorized_at INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('RESERVED', 'DELIVERED')), ack_json TEXT, receipt_json TEXT) STRICT;
    CREATE TABLE outbound_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, provider_signer TEXT NOT NULL, method TEXT NOT NULL,
      path TEXT NOT NULL, body_bytes INTEGER NOT NULL, sent_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('PENDING', 'DISPATCHED'))) STRICT;`,
} as const;

const R = (n: number) => `0x${String(n).repeat(64).slice(0, 64)}`;

/** Fills a store of either shape: two orders, one DELIVERED with its ack and receipt, one RESERVED, three logged requests. */
function fill(db: DatabaseSync, shape: keyof typeof SHAPES): void {
  db.exec(SHAPES[shape]);
  const fee = shape === '18be516';
  db.prepare('INSERT INTO mandates VALUES (?, ?, ?, ?, ?, ?, ?)').run(R(1), R(2), '{"m":1}', '["vendor_id"]', '{"i":1}', '{"s":1}', 9_223_372_036_854_775_807n);
  db.prepare('INSERT INTO mandates VALUES (?, ?, ?, ?, ?, ?, ?)').run(R(3), R(4), '{"m":2}', '["vendor_id"]', '{"i":2}', '{"s":2}', 1_800_000_000n);
  const reservation = (order: string, state: string, ack: string | null, receipt: string | null, at: bigint) =>
    fee
      ? db.prepare('INSERT INTO reservations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(order, R(5), R(6), R(7), R(8), '["vendor_id"]', '3000000', at, state, ack, receipt)
      : db.prepare('INSERT INTO reservations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(order, R(5), R(6), R(7), R(8), '["vendor_id"]', at, state, ack, receipt);
  reservation(R(1), 'DELIVERED', '{"ack":"bytes as stored"}', '{"receipt":"bytes as stored"}', 9_007_199_254_740_993n);
  reservation(R(3), 'RESERVED', null, null, 1_800_000_001n);
  db.prepare('INSERT INTO routes VALUES (?, ?, ?)').run(R(7), 'http://provider-alpha:8080', R(9).slice(0, 42));
  for (const [path, at] of [['/deliver', 1_800_000_001n], ['/deliveries/x/ack', 1_800_000_002n], ['/deliver', 1_800_000_003n]] as const) {
    if (fee) db.prepare("INSERT INTO outbound_requests (provider_signer, method, path, body_bytes, sent_at, state) VALUES (?, 'POST', ?, 10, ?, 'DISPATCHED')").run(R(7), path, at);
    else db.prepare("INSERT INTO outbound_requests (provider_signer, method, path, body_bytes, sent_at) VALUES (?, 'POST', ?, 10, ?)").run(R(7), path, at);
  }
  db.exec('DELETE FROM outbound_requests WHERE id = 3');
  db.prepare('INSERT INTO payables_status VALUES (?, ?, ?, ?)').run(R(1), 'CHECK_MATCHED', '{"result":1}', 1_800_000_009n);
}

/** Every row of every table, integers read as bigint, and the outbound sequence. */
function rows(db: DatabaseSync): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const t of ['mandates', 'reservations', 'routes', 'outbound_requests', 'payables_status', 'sqlite_sequence']) {
    const s = db.prepare(`SELECT * FROM ${t} ORDER BY 1`);
    s.setReadBigInts(true);
    out[t] = s.all().map((r) => ({ ...r }));
  }
  return out;
}
const version = (db: DatabaseSync) => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;

for (const shape of Object.keys(SHAPES) as Array<keyof typeof SHAPES>) {
  test(`a store of the ${shape} shape is rebuilt to version 2: reservations, receipts and acknowledgements kept byte for byte, logged requests INDETERMINATE`, () => {
    const db = new DatabaseSync(':memory:');
    fill(db, shape);
    const before = rows(db);
    migrateVaultStore(db);
    assert.equal(version(db), VAULT_SCHEMA_VERSION);
    const after = rows(db);
    for (const t of ['mandates', 'routes', 'payables_status', 'sqlite_sequence']) assert.deepEqual(after[t], before[t], t);
    assert.deepEqual(
      after.reservations,
      before.reservations!.map((r) => ({ ...(r as object), agreed_fee: shape === '18be516' ? '3000000' : null })),
    );
    assert.deepEqual(
      after.outbound_requests,
      before.outbound_requests!.map((r) => ({ ...(r as object), state: 'INDETERMINATE' })),
    );
    // A second start changes nothing; new rows continue the old sequence.
    migrateVaultStore(db);
    assert.deepEqual(rows(db), after);
    const next = db.prepare("INSERT INTO outbound_requests (provider_signer, method, path, body_bytes, sent_at, state) VALUES ('s', 'GET', '/', 0, 1, 'PENDING')").run();
    assert.equal(Number(next.lastInsertRowid), 4);
  });
}

test('a fresh store is created at version 2', () => {
  const db = new DatabaseSync(':memory:');
  migrateVaultStore(db);
  assert.equal(version(db), VAULT_SCHEMA_VERSION);
  assert.throws(() => db.exec("INSERT INTO outbound_requests (provider_signer, method, path, body_bytes, sent_at, state) VALUES ('s', 'GET', '/', 0, 1, 'SENT')"), /CHECK constraint/);
});

test('a store of an unknown shape, or at a version newer than 2, stops the service and changes nothing', () => {
  const extra = new DatabaseSync(':memory:');
  fill(extra, 'c48e920');
  extra.exec('ALTER TABLE reservations ADD COLUMN surprise TEXT');
  const before = rows(extra);
  assert.throws(() => migrateVaultStore(extra), StoreVersionError);
  assert.deepEqual(rows(extra), before);
  assert.equal(version(extra), 0);

  const newer = new DatabaseSync(':memory:');
  migrateVaultStore(newer);
  newer.exec('PRAGMA user_version = 3');
  assert.throws(() => migrateVaultStore(newer), /schema version 3/);
});
