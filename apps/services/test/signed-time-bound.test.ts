// Every issuer bounds the times it signs at MAX_SECONDS before it signs: with the clock at
// MAX_SECONDS - 10 and a TTL above 10 seconds, the bank refuses the Mandate and each provider refuses
// its quote, and no store gains a row. A stored record holding a time above MAX_SECONDS is refused
// when it is read back.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { MAX_SECONDS, manualClock } from '../src/clock.ts';
import { IntegerRangeError, signedToWire } from '../src/records/wire.ts';
import { StoredRecordError } from '../src/store.ts';
import { createOrder, parseBankPolicy, parseInvoice, readOrder } from '../src/vault/orders.ts';
import { ALLOWED, fixture, startWorld, storeChange } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
before(async () => {
  w = await startWorld();
});
after(() => w.close());

const NEAR = MAX_SECONDS - 10n;

test('createOrder with the clock at MAX_SECONDS - 10 and a 3600-second TTL refuses before signing and stores nothing', () => {
  const policy = parseBankPolicy({ allowedFields: ALLOWED, maxFee: '5000000', mandateTtlSeconds: 3600 });
  const before = w.snapshot();
  assert.throws(
    () => createOrder({ db: w.vaultDb, clock: manualClock(NEAR), domain: w.domain, buyerAgent: w.pinned.buyerAgent, bankKey: w.keys.bank }, policy, parseInvoice(fixture.invoice)),
    (err: unknown) => err instanceof IntegerRangeError && err.message === 'Mandate.expiry is above 2^63 - 1',
  );
  assert.deepEqual(storeChange(before, w.snapshot()), {}, 'a store changed');
});

test('bankctl create-order with its clock near MAX_SECONDS - 10 and a 3600-second TTL exits 1 and stores no order', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bankctl-bound-'));
  mkdirSync(join(dir, 'vault'));
  writeFileSync(join(dir, 'addresses.json'), JSON.stringify(w.pinned));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DATA_DIR: dir,
    BANK_POLICY_FILE: join(dir, 'vault', 'bank-policy.json'),
    ADDRESSES_FILE: join(dir, 'addresses.json'),
    BANK_AUTHORITY_PRIVATE_KEY: w.keys.bank,
    RECORD_CHAIN_ID: String(w.domain.chainId),
    RECORD_VERIFYING_CONTRACT: w.domain.verifyingContract,
  };
  delete env.TEST_CLOCK_OFFSET_SECONDS;
  const bankctl = resolve(import.meta.dirname, '..', 'src', 'vault', 'bankctl.ts');
  const run = (command: string, input: unknown, extra: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, [bankctl, command], { input: JSON.stringify(input), encoding: 'utf8', env: { ...env, ...extra } });
  assert.equal(run('set-policy', { allowedFields: ALLOWED, maxFee: '5000000', mandateTtlSeconds: 3600 }).status, 0);
  // The child reads the wall clock plus this offset, so its clock lies at MAX_SECONDS - 10 plus the
  // seconds it takes to start, below MAX_SECONDS and more than 3600 seconds short of room.
  const offset = NEAR - BigInt(Math.floor(Date.now() / 1000));
  const r = run('create-order', fixture.invoice, { TEST_CLOCK_OFFSET_SECONDS: offset.toString() });
  assert.equal(r.status, 1, r.stdout);
  assert.equal(r.stderr, 'bankctl: Mandate.expiry is above 2^63 - 1\n');
  const db = new DatabaseSync(join(dir, 'vault', 'vault.sqlite'));
  try {
    assert.equal(Number((db.prepare('SELECT COUNT(*) AS n FROM mandates').get() as { n: number }).n), 0, 'an order was stored');
  } finally {
    db.close();
  }
});

for (const name of ['alpha', 'beta'] as const) {
  test(`${name} /quote with the clock at MAX_SECONDS - 10 and a 600-second TTL answers 503 INVALID_QUOTE_POLICY and saves no quote`, async () => {
    const { orderId } = w.newOrder();
    const issued = readOrder(w.vaultDb, orderId)!.mandate.message;
    const mandate = w.signMandate({ ...issued, issuedAt: NEAR - 10n, expiry: MAX_SECONDS });
    const saved = w.clock.nowSeconds();
    w.clock.advance(NEAR - saved);
    try {
      const before = w.snapshot();
      const r = await w.call(`${w.urls[name]}/quote`, 'POST', { mandate: signedToWire('Mandate', mandate) });
      assert.deepEqual({ status: r.status, body: JSON.parse(r.text) }, { status: 503, body: { code: 'INVALID_QUOTE_POLICY' } });
      assert.deepEqual(storeChange(before, w.snapshot()), {}, 'a store changed');
    } finally {
      w.clock.advance(saved - w.clock.nowSeconds());
    }
  });
}

test('a stored Mandate whose expiry is MAX_SECONDS + 1 is refused when the order is read back', () => {
  const { orderId } = w.newOrder();
  const row = w.vaultDb.prepare('SELECT mandate_json FROM mandates WHERE order_id = ?').get(orderId) as { mandate_json: string };
  const stored = JSON.parse(row.mandate_json) as { message: Record<string, unknown>; signature: string };
  const message = { ...stored.message, expiry: (MAX_SECONDS + 1n).toString() };
  w.vaultDb.prepare('UPDATE mandates SET mandate_json = ? WHERE order_id = ?').run(JSON.stringify({ ...stored, message }), orderId);
  assert.throws(() => readOrder(w.vaultDb, orderId), (err: unknown) => err instanceof StoredRecordError && err.message === 'a stored record is outside the shape or bounds of its type');
});
