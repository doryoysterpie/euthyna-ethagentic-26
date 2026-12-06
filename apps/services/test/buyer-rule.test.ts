import assert from 'node:assert/strict';
import { test } from 'node:test';
import { invoiceFields, type FieldName } from '@euthyna/shared';
import { chooseQuote } from '../src/buyer/rule.ts';

const ALLOWED: FieldName[] = ['vendor_id', 'payee_account_ref'];
const terms = { maxFee: 5_000_000n, allowedFields: ALLOWED };

test('Order #1 terms: alpha needs nine fields, beta wins at 4.00', () => {
  const d = chooseQuote(terms, [
    { provider: 'alpha', fee: 2_000_000n, requiredFields: [...invoiceFields] },
    { provider: 'beta', fee: 4_000_000n, requiredFields: ALLOWED },
  ]);
  assert.equal(d.winner?.provider, 'beta');
  assert.equal(d.winner?.fee, 4_000_000n);
  assert.match(d.rationale, /alpha: rejected, requires 9 fields, 7 not allowed/);
});

test('Order #4 terms: both comply, alpha wins at the lower fee 3.00', () => {
  const d = chooseQuote(terms, [
    { provider: 'alpha', fee: 3_000_000n, requiredFields: ALLOWED },
    { provider: 'beta', fee: 4_000_000n, requiredFields: ALLOWED },
  ]);
  assert.equal(d.winner?.provider, 'alpha');
  assert.equal(d.winner?.fee, 3_000_000n);
});

test('the lowest fee wins regardless of the order the quotes arrive in', () => {
  const d = chooseQuote(terms, [
    { provider: 'beta', fee: 4_000_000n, requiredFields: ALLOWED },
    { provider: 'alpha', fee: 3_000_000n, requiredFields: ['vendor_id'] },
  ]);
  assert.equal(d.winner?.provider, 'alpha');
});

test('a fee above the cap is rejected even when it is the only quote with allowed fields', () => {
  const d = chooseQuote(terms, [
    { provider: 'alpha', fee: 2_000_000n, requiredFields: [...invoiceFields] },
    { provider: 'beta', fee: 6_500_000n, requiredFields: ALLOWED },
  ]);
  assert.equal(d.winner, undefined);
  assert.match(d.rationale, /NO_ELIGIBLE_PROVIDER/);
});

test('a fee exactly at the cap complies', () => {
  const d = chooseQuote(terms, [{ provider: 'beta', fee: 5_000_000n, requiredFields: ALLOWED }]);
  assert.equal(d.winner?.provider, 'beta');
});
