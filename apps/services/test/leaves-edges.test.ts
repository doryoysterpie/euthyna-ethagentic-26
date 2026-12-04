// leafFor and commitmentFromLeaves on an index or a leaf count outside the invoice's nine fields.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { invoiceFields } from '@euthyna/shared';
import { commitmentFromLeaves, leafFor } from '../src/records/leaves.ts';

const B32 = `0x${'ab'.repeat(32)}` as const;

test('a field index outside the invoice is refused with a RangeError naming it', () => {
  for (const index of [invoiceFields.length, 99, -1]) {
    assert.throws(() => leafFor(B32, index, B32, 'x'), (err: unknown) => err instanceof RangeError && err.message === `unknown field index ${index}`);
  }
});

test('a commitment from any leaf count other than nine is refused', () => {
  const nine = invoiceFields.map(() => B32);
  assert.match(commitmentFromLeaves(B32, nine), /^0x[0-9a-f]{64}$/);
  for (const leaves of [nine.slice(1), [...nine, B32], []]) {
    assert.throws(() => commitmentFromLeaves(B32, leaves), (err: unknown) => err instanceof RangeError && err.message === `expected ${invoiceFields.length} leaves`);
  }
});
