import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fieldLeaf, invoiceFields, recordCommitment } from '@euthyna/shared';
import { allLeaves, commitmentFromLeaves, leafFor } from '../src/records/leaves.ts';

const fixture = JSON.parse(
  readFileSync(new URL('../../../packages/shared/fixtures/order-fixture.json', import.meta.url), 'utf8'),
);
const orderId = fixture.records.mandate.message.orderId;

test('the root from nine leaves equals the shared recordCommitment and the signed mandate', () => {
  const leaves = allLeaves(orderId, fixture.invoice, fixture.fieldValueSalts);
  const root = commitmentFromLeaves(orderId, leaves);
  assert.equal(root, recordCommitment(orderId, fixture.invoice, fixture.fieldValueSalts));
  assert.equal(root, fixture.records.mandate.message.recordCommitment);
});

test('a leaf from one value equals the shared leaf from the whole invoice, for every field', () => {
  invoiceFields.forEach((name, i) => {
    const salt = fixture.fieldValueSalts[name];
    assert.equal(leafFor(orderId, i, salt, fixture.invoice[name]), fieldLeaf(orderId, i, salt, fixture.invoice), name);
  });
});

test('a changed value or a swapped leaf changes the root', () => {
  const leaves = allLeaves(orderId, fixture.invoice, fixture.fieldValueSalts);
  const i = invoiceFields.indexOf('payee_account_ref');
  const forged = [...leaves];
  forged[i] = leafFor(orderId, i, fixture.fieldValueSalts.payee_account_ref, 'OTHER-ACCOUNT');
  assert.notEqual(commitmentFromLeaves(orderId, forged), fixture.records.mandate.message.recordCommitment);
  const swapped = [...leaves];
  [swapped[0], swapped[1]] = [swapped[1]!, swapped[0]!];
  assert.notEqual(commitmentFromLeaves(orderId, swapped), fixture.records.mandate.message.recordCommitment);
});
