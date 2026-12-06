import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { manualClock } from '../src/clock.ts';
import { getAddress } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { openStore, StoredRecordError, storedSigned } from '../src/store.ts';
import { signedRecordJson } from './order-fixture.ts';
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
const KEY = generatePrivateKey();
const ack = (t: bigint) => storedSigned('DeliveryAck', signedRecordJson('DeliveryAck', 'deliveryAck', { ackedAt: t }, KEY));
const receipt = (t: bigint) => storedSigned('ReleaseReceipt', signedRecordJson('ReleaseReceipt', 'releaseReceipt', { releasedAt: t }, KEY));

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
  assert.equal(readReservation(db, h(1))?.providerSigner, getAddress('0x00000000000000000000000000000000000000a1'));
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
  const a = recordDelivery(db, h(1), ack(1n), receipt(1n));
  const b = recordDelivery(db, h(1), ack(2n), receipt(2n));
  assert.deepEqual(a.receipt, receipt(1n));
  assert.deepEqual(b.receipt, receipt(1n));
  assert.deepEqual(b.ack, ack(1n));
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

test('authorization accepts equal signed times and preserves the fee and state', t => {
  const db = freshStore();
  t.after(() => db.close());
  const fee = (1n << 100n) + 1n;
  const req = request({ requestedAt: T0, quoteExpiry: T0, mandateExpiry: T0, agreedFee: fee });
  const outcome = reserve(db, manualClock(T0), req);
  assert.equal(outcome.kind, 'reserved', 'equal signed times were refused');
  const row = readReservation(db, req.orderId);
  assert.ok(row?.agreedFee === fee, 'stored fee changed');
  assert.equal(row.state, 'RESERVED', 'stored state changed');
  db.prepare('UPDATE reservations SET agreed_fee = NULL WHERE order_id = ?').run(req.orderId);
  assert.equal(readReservation(db, req.orderId)?.agreedFee, null, 'legacy fee changed');
});

test('an invalid clock refuses the request and an unexpected clock error propagates', t => {
  const db = freshStore();
  t.after(() => db.close());
  const denied = reserve(db, { nowSeconds: () => -1n }, request());
  assert.deepEqual(denied, { kind: 'refused', status: 503, code: 'CLOCK_OUT_OF_RANGE' });
  const error = new Error('clock unavailable');
  assert.throws(() => reserve(db, { nowSeconds() { throw error; } }, request()), e => e === error, 'clock error was replaced');
  assert.equal(countReservations(db), 0, 'clock failure wrote a reservation');
});

test('an insert that produced no row stops the reservation', t => {
  const db = freshStore();
  t.after(() => db.close());
  db.exec('CREATE TRIGGER skip_insert BEFORE INSERT ON reservations BEGIN SELECT RAISE(IGNORE); END');
  assert.throws(() => reserve(db, manualClock(T0), request()), { message: 'reservation row missing after insert' });
  assert.equal(countReservations(db), 0);
});

test('an unreserved delivery fails without echoing the order', t => {
  const db = freshStore();
  t.after(() => db.close());
  assert.throws(() => recordDelivery(db, h(1), ack(1n), receipt(1n)), e =>
    e instanceof Error && e.message === 'no reservation for delivery', 'unexpected missing reservation response');
  assert.equal(countReservations(db), 0);
});

// The provider signer goes through the one strict reader when it is written and when the row is read:
// a bad mixed-case checksum, zero or a value that is not an address is refused, and a single-case form
// is held and read as its checksummed form.
const SIGNER = '0x00000000000000000000000000000000000a1b2c';
function badChecksum(address: string): string {
  const c = getAddress(address);
  const i = [...c].findIndex((ch, k) => k > 1 && /[a-f]/i.test(ch));
  return c.slice(0, i) + (c[i] === c[i]!.toLowerCase() ? c[i]!.toUpperCase() : c[i]!.toLowerCase()) + c.slice(i + 1);
}
const MALFORMED_SIGNERS: readonly (readonly [string, string])[] = [
  ['a bad checksum', badChecksum(SIGNER)],
  ['zero', `0x${'0'.repeat(40)}`],
  ['a marker', 'RESERVATION-SIGNER-MARKER'],
];

test('reserve given a malformed provider signer: refused, and no row is written', () => {
  for (const [form, bad] of MALFORMED_SIGNERS) {
    const db = freshStore();
    assert.throws(() => reserve(db, manualClock(T0), request({ providerSigner: bad as Hex })), form);
    assert.equal(countReservations(db), 0, form);
  }
});

test('a reservation row whose stored provider signer is malformed is refused on reading', () => {
  for (const [form, bad] of MALFORMED_SIGNERS) {
    const db = freshStore();
    reserve(db, manualClock(T0), request({ providerSigner: SIGNER }));
    db.prepare('UPDATE reservations SET provider_signer = ?').run(bad);
    assert.throws(() => readReservation(db, h(1)), StoredRecordError, form);
  }
});

test('reserve holds a single-case provider signer, and reads it back, as its checksummed form', () => {
  for (const form of [SIGNER, `0x${SIGNER.slice(2).toUpperCase()}`]) {
    const db = freshStore();
    const r = reserve(db, manualClock(T0), request({ providerSigner: form as Hex }));
    assert.equal(r.kind === 'reserved' && r.row.providerSigner, getAddress(SIGNER));
    assert.equal((db.prepare('SELECT provider_signer AS p FROM reservations').get() as { p: string }).p, getAddress(SIGNER));
  }
});
