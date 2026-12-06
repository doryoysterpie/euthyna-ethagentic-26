// Every store write and every store read of a signed record runs the record parser, with the same
// bounds as a record received on the wire: every time within 0..MAX_SECONDS. The records here are
// signed as the issuers at 0594de5 signed them, which bounded uint64 at 2^64 - 1, with their clocks
// at MAX_SECONDS - 10: a quote 600 seconds from expiry, a mandate 3600 seconds from expiry, and an
// acknowledgement and a result read at 2^63. A provider or buyer store holding one refuses it with a
// fixed message when it is read, refuses to write it, and the provider's cached acknowledgement
// route answers 500 STORE_RECORD_INVALID instead of serving it.

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { RecordName } from '@euthyna/shared';
import type { Signed } from '../src/records/wire.ts';
import { generatePrivateKey } from 'viem/accounts';
import { migrateBuyerStore, readStoredRelease, storeRelease } from '../src/buyer/release-store.ts';
import { MAX_SECONDS } from '../src/clock.ts';
import { providerApp } from '../src/provider/app.ts';
import { findOrCreateDelivery, findOrCreateResult, migrateProviderStore, readDelivery, readQuote, readResult, saveQuote } from '../src/provider/store.ts';
import { parseFields } from '../src/provider/parsers.ts';
import { openStore, StoredRecordError, storedSigned } from '../src/store.ts';
import { readOrder } from '../src/vault/orders.ts';
import { signedRecordJson } from './order-fixture.ts';
import { startWorld } from './world.ts';

const NEAR = MAX_SECONDS - 10n;
const KEY = generatePrivateKey();
const MARKER = 'stored-bounds-marker';

const oldIssuer = <N extends RecordName>(name: N, fixtureKey: string, times: Record<string, bigint>) => signedRecordJson(name, fixtureKey, times, KEY);

const quoteJson = oldIssuer('QuoteEnvelope', 'alpha', { quotedAt: NEAR, quoteExpiry: NEAR + 600n });
const ackJson = oldIssuer('DeliveryAck', 'deliveryAck', { ackedAt: 1n << 63n });
const resultJson = oldIssuer('VerificationResult', 'result', { completedAt: 1n << 63n });
const mandateJson = oldIssuer('Mandate', 'mandate', { issuedAt: NEAR, expiry: NEAR + 3600n });
const ID: `0x${string}` = `0x${'11'.repeat(32)}`;
const QUOTE_OPENING = JSON.stringify({ requiredFields: ['vendor_id', 'payee_account_ref'], quoteFieldsSalt: ID });
const RESULT_OPENING = JSON.stringify({ verdictCode: 1, resultOutcomeSalt: ID });
const FIELDS = { quoteHash: ID, fields: parseFields([{ index: 0, name: 'vendor_id', value: 'V-1', fieldValueSalt: ID }]) };
const FIELDS_JSON = JSON.stringify(FIELDS);

/**
 * A signed record as an issuer outside the bounds would hand it to the store: the in-range fixture
 * record, read by the record parser, with `times` written over its message. The store's writers take
 * parsed records, so this is the only way such a record reaches one.
 */
const outOfRange = <N extends RecordName>(name: N, fixtureKey: string, times: Record<string, bigint>): Signed<N> => {
  const ok = storedSigned(name, oldIssuer(name, fixtureKey, {}));
  return { ...ok, message: { ...ok.message, ...times } };
};

const fixed = (err: unknown) => err instanceof StoredRecordError && err.message === 'a stored record is outside the shape or bounds of its type';

function providerDb() {
  const db = openStore(join(mkdtempSync(join(tmpdir(), 'stored-bounds-')), 'p.sqlite'));
  migrateProviderStore(db);
  return db;
}
const count = (db: ReturnType<typeof providerDb>, table: string) => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);

test('a quote signed at MAX_SECONDS - 10 with a 600-second TTL, already stored, is refused when read', () => {
  const db = providerDb();
  db.prepare('INSERT INTO quotes (quote_hash, order_id, quote_json, opening_json) VALUES (?, ?, ?, ?)').run(ID, ID, quoteJson, QUOTE_OPENING);
  assert.throws(() => readQuote(db, ID), fixed);
});

test('saveQuote refuses a quote signed at MAX_SECONDS - 10 with a 600-second TTL and stores nothing', () => {
  const db = providerDb();
  const quote = outOfRange('QuoteEnvelope', 'alpha', { quotedAt: NEAR, quoteExpiry: NEAR + 600n });
  assert.throws(() => saveQuote(db, { quoteHash: ID, orderId: ID, quote, opening: { requiredFields: ['vendor_id', 'payee_account_ref'], quoteFieldsSalt: ID } }), fixed);
  assert.equal(count(db, 'quotes'), 0);
});

test('an acknowledgement with ackedAt 2^63, already stored, is refused when read, and the cached route answers 500 STORE_RECORD_INVALID, not the record', async () => {
  const db = providerDb();
  db.prepare('INSERT INTO deliveries (delivery_id, order_id, fields_json, ack_json) VALUES (?, ?, ?, ?)').run(ID, ID, FIELDS_JSON, ackJson);
  assert.throws(() => readDelivery(db, ID), fixed);
  const app = providerApp({ name: 'alpha', db } as Parameters<typeof providerApp>[0]);
  const r = await app.request(`/deliveries/${ID}/ack`);
  assert.deepEqual({ status: r.status, body: await r.text() }, { status: 500, body: '{"code":"STORE_RECORD_INVALID"}' });
});

test('findOrCreateDelivery refuses an acknowledgement with ackedAt 2^63 and stores nothing', () => {
  const db = providerDb();
  assert.throws(() => findOrCreateDelivery(db, ID, () => ({ orderId: ID, fields: FIELDS, ack: outOfRange('DeliveryAck', 'deliveryAck', { ackedAt: 1n << 63n }) })), fixed);
  assert.equal(count(db, 'deliveries'), 0);
});

test('a result with completedAt 2^63, already stored, is refused when read; findOrCreateResult refuses to store one and counts no check', () => {
  const db = providerDb();
  db.prepare('INSERT INTO deliveries (delivery_id, order_id, fields_json, ack_json) VALUES (?, ?, ?, ?)').run(ID, ID, FIELDS_JSON, oldIssuer('DeliveryAck', 'deliveryAck', {}));
  assert.throws(() => findOrCreateResult(db, ID, () => ({ result: outOfRange('VerificationResult', 'result', { completedAt: 1n << 63n }), opening: { verdictCode: 1, resultOutcomeSalt: ID } })), fixed);
  assert.equal(count(db, 'results'), 0);
  assert.equal(count(db, 'counters'), 0);
  db.prepare('INSERT INTO results (delivery_id, result_json, opening_json) VALUES (?, ?, ?)').run(ID, resultJson, RESULT_OPENING);
  assert.throws(() => readResult(db, ID), fixed);
});

test('stored text that is not JSON is refused by the fixed message, which quotes nothing from it', () => {
  const db = providerDb();
  db.prepare('INSERT INTO quotes (quote_hash, order_id, quote_json, opening_json) VALUES (?, ?, ?, ?)').run(ID, ID, `{"${MARKER}"`, QUOTE_OPENING);
  assert.throws(() => readQuote(db, ID), (err: unknown) => fixed(err) && !(err as Error).message.includes(MARKER));
});

function buyerDb() {
  const db = openStore(join(mkdtempSync(join(tmpdir(), 'stored-bounds-buyer-')), 'b.sqlite'));
  migrateBuyerStore(db);
  return db;
}
const releaseBody = (mandate: string) =>
  `{"mandate":${mandate},"quotes":[${oldIssuer('QuoteEnvelope', 'alpha', {})},${oldIssuer('QuoteEnvelope', 'beta', {})}],"acceptance":${oldIssuer('OrderAcceptance', 'acceptance', {})},"releaseRequest":${oldIssuer('ReleaseRequest', 'releaseRequest', {})},"requestedFields":["vendor_id"],"quoteFieldsSalt":"${ID}"}`;
const context = JSON.stringify({ winner: 'alpha', openings: { alpha: { requiredFields: ['vendor_id'], quoteFieldsSalt: ID }, beta: { requiredFields: ['vendor_id'], quoteFieldsSalt: ID } }, decisionRationale: 'x' });

test('the buyer store refuses to store a release body whose mandate was signed at MAX_SECONDS - 10 with a 3600-second TTL, and stores nothing', () => {
  const db = buyerDb();
  assert.throws(() => storeRelease(db, ID, { provider: 'alpha', body: releaseBody(mandateJson), context }), fixed);
  assert.equal(Number((db.prepare('SELECT COUNT(*) AS n FROM releases').get() as { n: number }).n), 0);
});

test('a release body whose mandate was signed at MAX_SECONDS - 10 with a 3600-second TTL, already stored, is refused when read', () => {
  const db = buyerDb();
  db.prepare('INSERT INTO releases (order_id, provider, body) VALUES (?, ?, ?)').run(ID, 'alpha', releaseBody(mandateJson));
  assert.throws(() => readStoredRelease(db, ID), fixed);
});

test('a release body within the bounds, with its context, is stored and read back byte for byte', () => {
  const db = buyerDb();
  const body = releaseBody(oldIssuer('Mandate', 'mandate', {}));
  assert.deepEqual(storeRelease(db, ID, { provider: 'alpha', body, context }), { provider: 'alpha', body, context });
});

test('a stored context that is not the stored shape is refused when read', () => {
  const db = buyerDb();
  db.prepare('INSERT INTO releases (order_id, provider, body) VALUES (?, ?, ?)').run(ID, 'alpha', releaseBody(oldIssuer('Mandate', 'mandate', {})));
  db.prepare('INSERT INTO release_context (order_id, context) VALUES (?, ?)').run(ID, JSON.stringify({ winner: MARKER }));
  assert.throws(() => readStoredRelease(db, ID), (err: unknown) => fixed(err) && !(err as Error).message.includes(MARKER));
});

test('the vault: a mandate signed at MAX_SECONDS - 10 with a 3600-second TTL, already stored, is refused when read, and GET /orders/:id/mandate answers 500 STORE_RECORD_INVALID', async () => {
  const w = await startWorld();
  try {
    const { orderId } = w.newOrder();
    w.vaultDb.prepare('UPDATE mandates SET mandate_json = ? WHERE order_id = ?').run(mandateJson, orderId);
    assert.throws(() => readOrder(w.vaultDb, orderId), fixed);
    const r = await w.call(`${w.urls.vault}/orders/${orderId}/mandate`, 'GET');
    assert.deepEqual({ status: r.status, text: r.text }, { status: 500, text: '{"code":"STORE_RECORD_INVALID"}' });
  } finally {
    w.close();
  }
});

test('the vault: a stored allowed-field opening that is not the stored shape is refused when read, quoting nothing', async () => {
  const w = await startWorld();
  try {
    const { orderId } = w.newOrder();
    w.vaultDb.prepare('UPDATE mandates SET allowed_fields = ? WHERE order_id = ?').run(JSON.stringify({ names: [MARKER] }), orderId);
    assert.throws(() => readOrder(w.vaultDb, orderId), (err: unknown) => fixed(err) && !(err as Error).message.includes(MARKER));
  } finally {
    w.close();
  }
});

test('the vault: a stored receipt with releasedAt 2^63 is refused when POST /orders/:id/result reads it: 500 STORE_RECORD_INVALID and no status recorded', async () => {
  const w = await startWorld();
  try {
    const { orderId } = w.newOrder();
    w.vaultDb
      .prepare(`INSERT INTO reservations (order_id, acceptance_hash, release_request_hash, provider_signer, delivery_id, names_json, agreed_fee, authorized_at, state, ack_json, receipt_json)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'DELIVERED', ?, ?)`)
      .run(orderId, ID, ID, w.pinned.providers.alpha.signer, ID, '["vendor_id"]', '3000000', 1, oldIssuer('DeliveryAck', 'deliveryAck', {}), oldIssuer('ReleaseReceipt', 'releaseReceipt', { releasedAt: 1n << 63n }));
    const result = JSON.parse(oldIssuer('VerificationResult', 'result', {})) as unknown;
    const r = await w.call(`${w.urls.vault}/orders/${orderId}/result`, 'POST', { result, opening: { verdictCode: 1, resultOutcomeSalt: ID } });
    assert.deepEqual({ status: r.status, text: r.text }, { status: 500, text: '{"code":"STORE_RECORD_INVALID"}' });
    assert.equal(Number((w.vaultDb.prepare('SELECT COUNT(*) AS n FROM payables_status').get() as { n: number }).n), 0);
  } finally {
    w.close();
  }
});
