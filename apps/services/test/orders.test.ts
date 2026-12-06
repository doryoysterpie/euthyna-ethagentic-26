import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fixture } from './order-fixture.ts';
import { test } from 'node:test';
import { commitFieldSet, recordCommitment, invoiceFields } from '@euthyna/shared';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { manualClock } from '../src/clock.ts';
import { signedBy } from '../src/records/wire.ts';
import { createOrder, mandateView, parseBankPolicy, parseInvoice, readOrder } from '../src/vault/orders.ts';
import { migrateVaultStore } from '../src/vault/schema.ts';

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

test('create-order for a zero or malformed buyer or vault is refused, and no mandate row is written', () => {
  const { db, policy, deps } = setup();
  const rows = () => Number((db.prepare('SELECT COUNT(*) AS n FROM mandates').get() as { n: number }).n);
  const zero = `0x${'0'.repeat(40)}`;
  for (const bad of [zero, 'ORDER-ADDRESS-MARKER'] as `0x${string}`[]) {
    for (const [what, over] of [['buyer', { buyerAgent: bad }], ['vault', { domain: { ...domain, verifyingContract: bad } }]] as const) {
      let refused: unknown;
      try {
        createOrder({ ...deps, ...over }, policy, parseInvoice(fixture.invoice));
      } catch (err) {
        refused = err;
      }
      assert.equal(rows(), 0, `a mandate row was written for ${what} ${bad}`);
      assert.ok(refused instanceof Error && !refused.message.includes(bad), `${what} ${bad} was not refused, or the message quotes it`);
    }
  }
  createOrder(deps, policy, parseInvoice(fixture.invoice));
  assert.equal(rows(), 1, 'the valid order was not stored');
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
  assert.throws(() => parseInvoice({ ...fixture.invoice, R6_MARKER: 'x' }), (err: unknown) => err instanceof Error && err.message === 'invoice has an unknown field');
});
