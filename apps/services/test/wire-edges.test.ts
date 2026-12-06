// Edge cases of the record wire parser that the property tests do not reach: JSON values that
// coerce to a valid string, exact bounds, and the wording of each refusal.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseMessage, parseSigned, WireError } from '../src/records/wire.ts';

const B32 = `0x${'ab'.repeat(32)}`;
const ADDR = `0x${'12'.repeat(20)}`;
const SIG = `0x${'cd'.repeat(65)}`;

const mandate = { orderId: B32, buyerAgent: ADDR, maxFee: '5000000', allowedFieldsCommit: B32, recordCommitment: B32, issuedAt: '1', expiry: '2' };
const quote = {
  orderId: B32, mandateHash: B32, providerSigner: ADDR, payoutRecipient: ADDR, fee: '1',
  requiredFieldsCommit: B32, requiredFieldCount: 2, quotedAt: '1', quoteExpiry: '2',
};
const result = { orderId: B32, releaseReceiptHash: B32, outcomeCommit: B32, checkCompleted: true, invoicedFee: '1', payoutRecipient: ADDR, completedAt: '1' };

const refuses = (fn: () => unknown, message: string) =>
  assert.throws(fn, (err: unknown) => err instanceof WireError && err.message === message, message);

test('a one-element array holding a valid address or bytes32 is refused, though it coerces to a valid string', () => {
  refuses(() => parseMessage('Mandate', { ...mandate, buyerAgent: [ADDR] }), 'Mandate.buyerAgent: not an address');
  refuses(() => parseMessage('Mandate', { ...mandate, orderId: [B32] }), 'Mandate.orderId: not bytes32');
});

test('a bool field refuses the strings "true" and "false", 0, 1 and null', () => {
  for (const v of ['true', 'false', 0, 1, null]) {
    refuses(() => parseMessage('VerificationResult', { ...result, checkCompleted: v }), 'VerificationResult.checkCompleted: not a boolean');
  }
  assert.equal(parseMessage('VerificationResult', { ...result, checkCompleted: false }).checkCompleted, false);
});

test('uint256 refuses exactly 2^256 and uint64 exactly 2^64', () => {
  refuses(() => parseMessage('Mandate', { ...mandate, maxFee: (1n << 256n).toString() }), 'Mandate.maxFee: out of range');
  refuses(() => parseMessage('Mandate', { ...mandate, expiry: (1n << 64n).toString() }), 'Mandate.expiry: out of range');
});

test('a uint8 refuses a numeric string', () => {
  refuses(() => parseMessage('QuoteEnvelope', { ...quote, requiredFieldCount: '2' }), 'QuoteEnvelope.requiredFieldCount: not a uint8');
});

test('a message that is not an object is refused as such: null, a string, a number, an array', () => {
  for (const raw of [null, 'abc', 7, [mandate]]) refuses(() => parseMessage('Mandate', raw), 'Mandate: not an object');
});

test('unknown keys are refused by a fixed message naming only the record type', () => {
  refuses(() => parseMessage('Mandate', { ...mandate, R6_MARKER: 1, b: 2 }), 'Mandate: unknown field');
});

test('a signed record that is not an object is refused as such: null, a string, a number', () => {
  for (const raw of [null, 'abc', 7]) refuses(() => parseSigned('Mandate', raw), 'Mandate: not a signed record');
});

test('a signature that is an array, or has text before the 0x, is refused', () => {
  const msg = 'Mandate: signature must be 65 bytes of hex';
  refuses(() => parseSigned('Mandate', { message: mandate, signature: [SIG] }), msg);
  refuses(() => parseSigned('Mandate', { message: mandate, signature: `zz${SIG}` }), msg);
  assert.equal(parseSigned('Mandate', { message: mandate, signature: SIG.toUpperCase().replace('0X', '0x') }).signature, SIG);
});
