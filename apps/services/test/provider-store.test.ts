import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generatePrivateKey } from 'viem/accounts';
import { openStore } from '../src/store.ts';
import { signedRecordJson } from './order-fixture.ts';
import {
  checkCount,
  findOrCreateDelivery,
  findOrCreateResult,
  migrateProviderStore,
  readDelivery,
  readQuote,
  readQuotePolicy,
  saveQuote,
  writeQuotePolicy,
} from '../src/provider/store.ts';

const KEY = generatePrivateKey();
const D1 = `0x${'d1'.repeat(32)}`;
const ack = (n: number) => signedRecordJson('DeliveryAck', 'deliveryAck', { ackedAt: BigInt(n) }, KEY);
const result = (n: number) => signedRecordJson('VerificationResult', 'result', { completedAt: BigInt(n) }, KEY);
const fieldsJson = JSON.stringify({ quoteHash: D1, fields: [] });
const quoteRecord = (n: number) => signedRecordJson('QuoteEnvelope', 'alpha', { quotedAt: BigInt(n), quoteExpiry: BigInt(n + 600) }, KEY);
const quoteOpening = (n: number) => JSON.stringify({ requiredFields: ['vendor_id'], quoteFieldsSalt: `0x${n.toString(16).padStart(64, '0')}` });
const opening = (n: number) => JSON.stringify({ verdictCode: 1, resultOutcomeSalt: `0x${n.toString(16).padStart(64, '0')}` });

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
    return { orderId: '0x01', fieldsJson, ackJson: ack(n) };
  };
  const a = findOrCreateDelivery(db, '0xd1', make(1));
  const b = findOrCreateDelivery(db, '0xd1', make(2));
  assert.equal(a.created, true);
  assert.equal(b.created, false);
  assert.equal(b.delivery.ackJson, ack(1));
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
  findOrCreateDelivery(db, '0xd1', () => ({ orderId: '0x01', fieldsJson, ackJson: ack(1) }));
  let runs = 0;
  const run = (n: number) => () => {
    runs++;
    return { resultJson: result(n), openingJson: opening(n) };
  };
  const first = findOrCreateResult(db, '0xd1', run(1));
  const second = findOrCreateResult(db, '0xd1', run(2));
  assert.equal(first.created, true);
  assert.deepEqual(second, { created: false, result: { resultJson: result(1), openingJson: opening(1) } });
  assert.equal(runs, 1);
  assert.equal(checkCount(db), 1n);
});

for (const start of [(1n << 53n) - 1n, (1n << 63n) - 2n]) {
  test(`the check counter at ${start} counts one more check exactly`, () => {
    const db = store();
    findOrCreateDelivery(db, '0xd1', () => ({ orderId: '0x01', fieldsJson, ackJson: ack(1) }));
    db.prepare("INSERT INTO counters (name, value) VALUES ('checks', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value").run(start);
    findOrCreateResult(db, '0xd1', () => ({ resultJson: result(1), openingJson: opening(1) }));
    assert.equal(checkCount(db), start + 1n);
  });
}

test('a result needs a stored delivery', () => {
  const db = store();
  assert.throws(() => findOrCreateResult(db, '0xd9', () => ({ resultJson: '{}', openingJson: '{}' })), /no delivery/);
  assert.equal(checkCount(db), 0n);
});

test('the quote policy is replaced at runtime and read back', () => {
  const db = store();
  assert.equal(readQuotePolicy(db), undefined);
  writeQuotePolicy(db, { fee: '4000000' });
  writeQuotePolicy(db, { fee: '6500000' });
  assert.deepEqual(readQuotePolicy(db), { fee: '6500000' });
});

test('a new delivery returns the complete stored record', () => {
  const db = store();
  try {
    const fresh = { orderId: '0x01', fieldsJson, ackJson: ack(1) };
    const { deliveryId, orderId, fieldsJson: storedFields, ackJson } = findOrCreateDelivery(db, '0xd1', () => fresh).delivery;
    assert.deepEqual({ deliveryId, orderId, fieldsJson: storedFields, ackJson }, { deliveryId: '0xd1', ...fresh }, 'incomplete delivery record');
    assert.deepEqual(readDelivery(db, '0xd1')?.ackJson, fresh.ackJson, 'the stored acknowledgement differs');
  } finally {
    db.close();
  }
});

test('a quote digest returns its first stored record and opening', () => {
  const db = store();
  try {
    const quote = { quoteHash: D1, orderId: '0x01', quoteJson: quoteRecord(1), openingJson: quoteOpening(1) };
    assert.equal(readQuote(db, quote.quoteHash), undefined, 'unknown quote returned a record');
    saveQuote(db, quote);
    saveQuote(db, { ...quote, quoteJson: quoteRecord(2), openingJson: quoteOpening(2) });
    const { quoteHash, orderId, quoteJson, openingJson } = readQuote(db, quote.quoteHash)!;
    assert.deepEqual({ quoteHash, orderId, quoteJson, openingJson }, quote, 'stored quote or opening changed');
  } finally {
    db.close();
  }
});
