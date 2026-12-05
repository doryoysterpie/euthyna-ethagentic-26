import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openStore } from '../src/store.ts';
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
    return { orderId: '0x01', fieldsJson: `{"n":${n}}`, ackJson: `{"ack":${n}}` };
  };
  const a = findOrCreateDelivery(db, '0xd1', make(1));
  const b = findOrCreateDelivery(db, '0xd1', make(2));
  assert.equal(a.created, true);
  assert.equal(b.created, false);
  assert.equal(b.delivery.ackJson, '{"ack":1}');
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
  findOrCreateDelivery(db, '0xd1', () => ({ orderId: '0x01', fieldsJson: '{}', ackJson: '{}' }));
  let runs = 0;
  const run = (n: number) => () => {
    runs++;
    return { resultJson: `{"r":${n}}`, openingJson: `{"o":${n}}` };
  };
  const first = findOrCreateResult(db, '0xd1', run(1));
  const second = findOrCreateResult(db, '0xd1', run(2));
  assert.equal(first.created, true);
  assert.deepEqual(second, { created: false, result: { resultJson: '{"r":1}', openingJson: '{"o":1}' } });
  assert.equal(runs, 1);
  assert.equal(checkCount(db), 1n);
});

for (const start of [(1n << 53n) - 1n, (1n << 63n) - 2n]) {
  test(`the check counter at ${start} counts one more check exactly`, () => {
    const db = store();
    findOrCreateDelivery(db, '0xd1', () => ({ orderId: '0x01', fieldsJson: '{}', ackJson: '{}' }));
    db.prepare("INSERT INTO counters (name, value) VALUES ('checks', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value").run(start);
    findOrCreateResult(db, '0xd1', () => ({ resultJson: '{}', openingJson: '{}' }));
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
    const fresh = { orderId: 'order', fieldsJson: '[]', ackJson: '{}' };
    const result = findOrCreateDelivery(db, 'delivery', () => fresh);
    assert.deepEqual(result.delivery, { deliveryId: 'delivery', ...fresh }, 'incomplete delivery record');
  } finally {
    db.close();
  }
});

test('a quote digest returns its first stored record and opening', () => {
  const db = store();
  try {
    const quote = { quoteHash: 'quote', orderId: 'order', quoteJson: 'first', openingJson: 'opening' };
    assert.equal(readQuote(db, quote.quoteHash), undefined, 'unknown quote returned a record');
    saveQuote(db, quote);
    saveQuote(db, { ...quote, quoteJson: 'second', openingJson: 'other' });
    assert.deepEqual(readQuote(db, quote.quoteHash), quote, 'stored quote or opening changed');
  } finally {
    db.close();
  }
});
