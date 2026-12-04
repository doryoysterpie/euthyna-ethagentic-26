import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { commitFieldSet, recordCommitment, invoiceFields } from '@euthyna/shared';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { manualClock } from '../src/clock.ts';
import { signedBy } from '../src/records/wire.ts';
import { createOrder, mandateView, parseBankPolicy, parseInvoice, readOrder } from '../src/vault/orders.ts';
import { migrateVaultStore } from '../src/vault/schema.ts';

const fixture = JSON.parse(
  readFileSync(new URL('../../../packages/shared/fixtures/order-fixture.json', import.meta.url), 'utf8'),
);
const domain = fixture.domain;

function setup() {
  const db = new DatabaseSync(':memory:');
  migrateVaultStore(db);
  const bankKey = generatePrivateKey();
  const buyerAgent = privateKeyToAddress(generatePrivateKey());
  const policy = parseBankPolicy({ allowedFields: ['vendor_id', 'payee_account_ref'], maxFee: '5000000', mandateTtlSeconds: 3600 });
  const deps = { db, clock: manualClock(1_800_000_000n), domain, buyerAgent, bankKey };
  return { db, bankKey, buyerAgent, policy, deps };
}

test('create-order signs a mandate that commits to the stored invoice, salts and allowed fields', () => {
  const { db, bankKey, buyerAgent, policy, deps } = setup();
  const { orderId, mandateHash } = createOrder(deps, policy, parseInvoice(fixture.invoice));
  const order = readOrder(db, orderId)!;
  const m = order.mandate.message;
  assert.ok(signedBy(domain, 'Mandate', order.mandate, privateKeyToAddress(bankKey)));
  assert.equal(order.mandateHash, mandateHash);
  assert.equal(m.buyerAgent, buyerAgent);
  assert.equal(m.maxFee, 5_000_000n);
  assert.equal(m.expiry - m.issuedAt, 3600n);
  assert.equal(m.recordCommitment, recordCommitment(orderId, order.invoice, order.salts));
  assert.equal(m.allowedFieldsCommit, commitFieldSet(order.mandatePolicySalt, ['vendor_id', 'payee_account_ref']));
  assert.equal(new Set(Object.values(order.salts)).size, 9);
});

test('the mandate view carries no field value and no value salt', () => {
  const { db, policy, deps } = setup();
  const { orderId } = createOrder(deps, policy, parseInvoice(fixture.invoice));
  const order = readOrder(db, orderId)!;
  const text = JSON.stringify(mandateView(order));
  for (const name of invoiceFields) {
    const value = name === 'line_items' ? JSON.stringify(order.invoice.line_items) : (order.invoice[name] as string);
    assert.ok(!text.includes(value), `value of ${name} leaked`);
    assert.ok(!text.includes(order.salts[name]), `salt of ${name} leaked`);
  }
});

test('policy and invoice input is validated', () => {
  assert.throws(() => parseBankPolicy({ allowedFields: ['vendor_id', 'routing_no'], maxFee: '1', mandateTtlSeconds: 1 }));
  assert.throws(() => parseBankPolicy({ allowedFields: ['vendor_id'], maxFee: 5, mandateTtlSeconds: 1 }));
  const { vendor_id: _v, ...missing } = fixture.invoice;
  assert.throws(() => parseInvoice(missing), /vendor_id/);
  assert.throws(() => parseInvoice({ ...fixture.invoice, extra: 'x' }), /unknown fields/);
});
