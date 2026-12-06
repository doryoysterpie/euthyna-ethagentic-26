import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Hex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { signedToWire } from '../src/records/wire.ts';
import { openStore, StoredRecordError, storedSigned } from '../src/store.ts';
import { signedRecordJson } from './order-fixture.ts';
import { parseFields } from '../src/provider/parsers.ts';
import {
  checkCount,
  findOrCreateDelivery,
  findOrCreateResult,
  migrateProviderStore,
  readDelivery,
  readQuote,
  readQuotePolicy,
  readResult,
  saveQuote,
  writeQuotePolicy,
} from '../src/provider/store.ts';

const KEY = generatePrivateKey();
const D1: Hex = `0x${'d1'.repeat(32)}`;
const ORDER: Hex = `0x${'01'.repeat(32)}`;
const salt = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;
const ack = (n: number) => storedSigned('DeliveryAck', signedRecordJson('DeliveryAck', 'deliveryAck', { ackedAt: BigInt(n) }, KEY));
const result = (n: number) => storedSigned('VerificationResult', signedRecordJson('VerificationResult', 'result', { completedAt: BigInt(n) }, KEY));
const fields = { quoteHash: D1, fields: parseFields([{ index: 0, name: 'vendor_id', value: 'V-1', fieldValueSalt: salt(7) }]) };
const quoteRecord = (n: number) => storedSigned('QuoteEnvelope', signedRecordJson('QuoteEnvelope', 'alpha', { quotedAt: BigInt(n), quoteExpiry: BigInt(n + 600) }, KEY));
const quoteOpening = (n: number) => ({ requiredFields: ['vendor_id' as const], quoteFieldsSalt: salt(n) });
const opening = (n: number) => ({ verdictCode: 1 as const, resultOutcomeSalt: salt(n) });
const POLICY = { fee: '4000000', requiredFields: ['vendor_id', 'payee_account_ref'], quoteTtlSeconds: 600 };

function store() {
  const db = openStore(join(mkdtempSync(join(tmpdir(), 'provider-')), 'p.sqlite'));
  migrateProviderStore(db);
  return db;
}

test('one stored delivery per deliveryId: a second call gets the first acknowledgement and stores nothing', () => {
  const db = store();
  let creates = 0;
  const make = (n: number) => () => {
    creates++;
    return { orderId: ORDER, fields, ack: ack(n) };
  };
  const a = findOrCreateDelivery(db, '0xd1', make(1));
  const b = findOrCreateDelivery(db, '0xd1', make(2));
  assert.equal(a.created, true);
  assert.equal(b.created, false);
  assert.deepEqual(b.delivery.ack, ack(1));
  assert.equal(creates, 1);
});

test('a failed verification stores nothing', () => {
  const db = store();
  assert.throws(() =>
    findOrCreateDelivery(db, '0xd2', () => {
      throw new Error('root mismatch');
    }),
  );
  assert.equal(readDelivery(db, '0xd2'), undefined);
});

test('one result and one check per deliveryId', () => {
  const db = store();
  findOrCreateDelivery(db, '0xd1', () => ({ orderId: ORDER, fields, ack: ack(1) }));
  let runs = 0;
  const run = (n: number) => () => {
    runs++;
    return { result: result(n), opening: opening(n) };
  };
  const first = findOrCreateResult(db, '0xd1', run(1));
  const second = findOrCreateResult(db, '0xd1', run(2));
  assert.equal(first.created, true);
  assert.deepEqual(second, { created: false, result: { result: result(1), opening: opening(1) } });
  assert.equal(runs, 1);
  assert.equal(checkCount(db), 1n);
});

for (const start of [(1n << 53n) - 1n, (1n << 63n) - 2n]) {
  test(`the check counter at ${start} counts one more check exactly`, () => {
    const db = store();
    findOrCreateDelivery(db, '0xd1', () => ({ orderId: ORDER, fields, ack: ack(1) }));
    db.prepare("INSERT INTO counters (name, value) VALUES ('checks', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value").run(start);
    findOrCreateResult(db, '0xd1', () => ({ result: result(1), opening: opening(1) }));
    assert.equal(checkCount(db), start + 1n);
  });
}

test('a result needs a stored delivery', () => {
  const db = store();
  assert.throws(() => findOrCreateResult(db, '0xd9', () => ({ result: result(1), opening: opening(1) })), /no delivery/);
  assert.equal(checkCount(db), 0n);
});

test('the quote policy is replaced at runtime and read back as the policy parser reads it', () => {
  const db = store();
  assert.equal(readQuotePolicy(db), undefined);
  writeQuotePolicy(db, POLICY);
  writeQuotePolicy(db, { ...POLICY, fee: '6500000', extra: 'dropped' });
  assert.deepEqual(readQuotePolicy(db), { ...POLICY, fee: '6500000' });
});

test('a new delivery returns the complete stored record, and the store holds it as written from the parsed values', () => {
  const db = store();
  try {
    const fresh = { orderId: ORDER, fields, ack: ack(1) };
    const made = findOrCreateDelivery(db, '0xd1', () => fresh).delivery;
    assert.deepEqual(made, { deliveryId: '0xd1', ...fresh }, 'incomplete delivery record');
    assert.deepEqual(readDelivery(db, '0xd1'), made, 'the stored delivery differs');
    const row = { ...(db.prepare('SELECT ack_json, fields_json FROM deliveries').get() as { ack_json: string; fields_json: string }) };
    assert.deepEqual(row, { ack_json: JSON.stringify(signedToWire('DeliveryAck', fresh.ack)), fields_json: JSON.stringify(fields) });
  } finally {
    db.close();
  }
});

test('a quote digest returns its first stored record and opening', () => {
  const db = store();
  try {
    const quote = { quoteHash: D1, orderId: ORDER, quote: quoteRecord(1), opening: quoteOpening(1) };
    assert.equal(readQuote(db, quote.quoteHash), undefined, 'unknown quote returned a record');
    saveQuote(db, quote);
    saveQuote(db, { ...quote, quote: quoteRecord(2), opening: quoteOpening(2) });
    assert.deepEqual(readQuote(db, quote.quoteHash), quote, 'stored quote or opening changed');
  } finally {
    db.close();
  }
});

// Every write and every read of the store runs its parser (round 7, minor 5): what a parser refuses
// is neither written nor read, and a read returns only the members the parser reads.
test('writeQuotePolicy refuses [] and every policy parseQuotePolicy refuses, and writes nothing', () => {
  const db = store();
  writeQuotePolicy(db, POLICY);
  for (const bad of [[], {}, { ...POLICY, requiredFields: [] }, { ...POLICY, fee: 4000000 }]) {
    assert.throws(() => writeQuotePolicy(db, bad), JSON.stringify(bad));
  }
  assert.deepEqual(readQuotePolicy(db), POLICY);
  db.prepare('UPDATE quote_policy SET policy_json = ?').run('[]');
  assert.throws(() => readQuotePolicy(db), StoredRecordError);
});

test('a delivery with fields: [] is neither written nor read', () => {
  const db = store();
  assert.throws(() => findOrCreateDelivery(db, '0xd1', () => ({ orderId: ORDER, fields: { quoteHash: D1, fields: [] }, ack: ack(1) })), StoredRecordError);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM deliveries').get()!.n, 0);
  findOrCreateDelivery(db, '0xd1', () => ({ orderId: ORDER, fields, ack: ack(1) }));
  db.prepare('UPDATE deliveries SET fields_json = ?').run(JSON.stringify({ quoteHash: D1, fields: [] }));
  assert.throws(() => readDelivery(db, '0xd1'), StoredRecordError);
});

for (const [what, column, text] of [
  ['a result opening with an extra member', 'opening_json', JSON.stringify({ ...opening(1), note: 'extra' })],
  ['a fields record with an extra member', 'fields_json', JSON.stringify({ ...fields, note: 'extra' })],
] as const) {
  test(`${what} in the store is refused on read`, () => {
    const db = store();
    findOrCreateDelivery(db, '0xd1', () => ({ orderId: ORDER, fields, ack: ack(1) }));
    findOrCreateResult(db, '0xd1', () => ({ result: result(1), opening: opening(1) }));
    db.prepare(`UPDATE ${column === 'opening_json' ? 'results' : 'deliveries'} SET ${column} = ?`).run(text);
    assert.throws(() => (column === 'opening_json' ? readResult(db, '0xd1') : readDelivery(db, '0xd1')), StoredRecordError);
  });
}
