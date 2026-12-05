// The synthetic vendor directory both providers check against: its size and its entries at the
// ends and across the generated range.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DIRECTORY, matcherInvocations, pairMatches } from '../src/provider/directory.ts';

test('the directory holds 25 vendors with these entries', () => {
  assert.equal(DIRECTORY.size, 25);
  const expected: Array<[string, string]> = [
    ['VND-448102', 'INST003-TR20491-ACCT8841209'],
    ['VND-448110', 'INST001-TR20500-ACCT8841300'],
    ['VND-448117', 'INST002-TR20501-ACCT8841313'],
    ['VND-448173', 'INST001-TR20509-ACCT8841417'],
    ['VND-448271', 'INST006-TR20523-ACCT8841599'],
  ];
  for (const [vendor, ref] of expected) {
    assert.equal(DIRECTORY.get(vendor), ref, vendor);
    assert.equal(pairMatches(vendor, ref), true);
  }
  assert.equal(pairMatches('VND-448110', 'INST001-TR20500-ACCT8841313'), false);
  assert.equal(pairMatches('VND-000000', 'INST001-TR20500-ACCT8841300'), false);
});

test('each directory lookup increments the invocation count once', () => {
  const before = matcherInvocations();
  pairMatches('missing', 'unused');
  assert.ok(matcherInvocations() === before + 1n, 'lookup count did not increase by one');
});
