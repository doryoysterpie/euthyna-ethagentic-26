// parseBankPolicy and parseInvoice on the inputs the order tests do not reach, with the exact
// message each refusal gives.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseBankPolicy, parseInvoice } from '../src/vault/orders.ts';
import { fixture } from './world.ts';

const refuses = (fn: () => unknown, message: string) => assert.throws(fn, (err: unknown) => err instanceof Error && err.message === message, message);

test('an allowlist that is empty, not a list, or holds a non-field name is refused with its message', () => {
  const msg = 'policy.allowedFields must be a non-empty list of invoice field names';
  for (const allowedFields of [[], 'vendor_id', ['vendor_id', 'nope'], ['vendor_id', 7]]) {
    refuses(() => parseBankPolicy({ allowedFields, maxFee: '1', mandateTtlSeconds: 1 }), msg);
  }
});

test('an invoice that is not an object is refused with its message', () => {
  for (const raw of [null, 'invoice', 7]) refuses(() => parseInvoice(raw), 'invoice must be an object');
});

test('line_items that is not a list of objects is refused: a string, strings, nulls, nested lists, one bad entry among objects', () => {
  const msg = 'invoice.line_items must be a list of objects';
  const good = fixture.invoice.line_items as unknown[];
  assert.ok(good.length > 0);
  for (const line_items of ['x', ['a'], [null], [[]], [[{}]], [...good, 'a'], [...good, null]]) {
    refuses(() => parseInvoice({ ...fixture.invoice, line_items }), msg);
  }
  assert.deepEqual(parseInvoice({ ...fixture.invoice }).line_items, good);
});

test('bank policy refuses fees with a leading sign or trailing space using the same diagnostic', () => {
  for (const maxFee of ['+7', '7 ']) {
    refuses(
      () => parseBankPolicy({ allowedFields: ['vendor_id'], maxFee, mandateTtlSeconds: 1 }),
      'policy.maxFee must be a decimal string',
    );
  }
});
