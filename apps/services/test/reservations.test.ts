import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { manualClock } from '../src/clock.ts';
import { openStore } from '../src/store.ts';
import { migrateVaultStore } from '../src/vault/schema.ts';
import {
  countReservations,
  readReservation,
  recordDelivery,
  reserve,
  type Hex,
  type ReservationRequest,
} from '../src/vault/reservations.ts';

const h = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;

function freshStore(): DatabaseSync {
  const db = openStore(join(mkdtempSync(join(tmpdir(), 'vault-')), 'vault.sqlite'));
  migrateVaultStore(db);
  return db;
}

const T0 = 1_800_000_000n;
function request(overrides: Partial<ReservationRequest> = {}): ReservationRequest {
  return {
    orderId: h(1),
    acceptanceHash: h(0xa1),
    releaseRequestHash: h(0xb1),
    providerSigner: '0x00000000000000000000000000000000000000a1',
    deliveryId: h(0xd1),
    names: ['vendor_id', 'payee_account_ref'],
    agreedFee: 4_000_000n,
    requestedAt: T0 - 10n,
    quoteExpiry: T0 + 600n,
    mandateExpiry: T0 + 3600n,
    ...overrides,
  };
}

test('two competing acceptances: one reservation and one 409 ORDER_RESERVED', () => {
  const db = freshStore();
  const clock = manualClock(T0);
  const first = reserve(db, clock, request());
  const second = reserve(
    db,
    clock,
    request({
      acceptanceHash: h(0xa2),
      releaseRequestHash: h(0xb2),
      providerSigner: '0x00000000000000000000000000000000000000b2',
      deliveryId: h(0xd2),
    }),
  );
  assert.equal(first.kind, 'reserved');
  assert.deepEqual(second, { kind: 'refused', status: 409, code: 'ORDER_RESERVED' });
  assert.equal(countReservations(db), 1);
  assert.equal(readReservation(db, h(1))?.providerSigner, '0x00000000000000000000000000000000000000a1');
});

test('an identical retry after quote expiry is a retry carrying the original authorizedAt', () => {
  const db = freshStore();
  const clock = manualClock(T0);
  reserve(db, clock, request());
  clock.advance(1200n);
  const retry = reserve(db, clock, request());
  assert.equal(retry.kind, 'retry');
  assert.equal(retry.kind === 'retry' ? retry.row.authorizedAt : -1n, T0);
});

test('the receipt is written once and every later caller gets the first one', () => {
  const db = freshStore();
  const clock = manualClock(T0);
  reserve(db, clock, request());
  const a = recordDelivery(db, h(1), '{"ack":1}', '{"receipt":1}');
  const b = recordDelivery(db, h(1), '{"ack":2}', '{"receipt":2}');
  assert.equal(a.receiptJson, '{"receipt":1}');
  assert.equal(b.receiptJson, '{"receipt":1}');
  assert.equal(b.ackJson, '{"ack":1}');
  const again = reserve(db, clock, request());
  assert.equal(again.kind, 'delivered');
});

test('a first authorization past quote expiry is refused and leaves no row', () => {
  const db = freshStore();
  const out = reserve(db, manualClock(T0 + 601n), request());
  assert.deepEqual(out, { kind: 'refused', status: 403, code: 'QUOTE_EXPIRED' });
  assert.equal(countReservations(db), 0);
});

test('a first authorization past mandate expiry is refused and leaves no row', () => {
  const db = freshStore();
  const out = reserve(db, manualClock(T0 + 100n), request({ quoteExpiry: T0 + 7200n, mandateExpiry: T0 + 99n }));
  assert.deepEqual(out, { kind: 'refused', status: 403, code: 'MANDATE_EXPIRED' });
  assert.equal(countReservations(db), 0);
});

test('a request signed later than the service clock is refused and leaves no row', () => {
  const db = freshStore();
  const out = reserve(db, manualClock(T0), request({ requestedAt: T0 + 1n }));
  assert.deepEqual(out, { kind: 'refused', status: 403, code: 'TIMESTAMP_ORDER' });
  assert.equal(countReservations(db), 0);
});

test('the primary key alone refuses a second row for the same order', () => {
  const db = freshStore();
  reserve(db, manualClock(T0), request());
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO reservations (order_id, acceptance_hash, release_request_hash, provider_signer,
             delivery_id, names_json, agreed_fee, authorized_at, state) VALUES (?, ?, ?, ?, ?, '[]', '0', 0, 'RESERVED')`,
        )
        .run(h(1), h(2), h(3), '0x0', h(4)),
    /UNIQUE constraint failed/,
  );
});
