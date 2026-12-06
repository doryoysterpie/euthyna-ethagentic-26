import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkIntegerFields, fitsUint, IntegerRangeError, parseMessage, WireError } from '../src/records/wire.ts';

const word = '0x' + 'ab'.repeat(32);
const address = '0x' + '12'.repeat(20);
const quote = {
  orderId: word, mandateHash: word, providerSigner: address, payoutRecipient: address,
  fee: '0', requiredFieldsCommit: word, requiredFieldCount: 0, quotedAt: '0', quoteExpiry: '0',
};

test('bytes32 rejects a valid suffix after a nonempty prefix', () => {
  let refused = false;
  try { parseMessage('QuoteEnvelope', { ...quote, orderId: 'prefix' + word }); }
  catch (error) { refused = error instanceof WireError && error.message === 'QuoteEnvelope.orderId: not bytes32'; }
  assert.ok(refused, 'prefixed word accepted');
});

test('unsigned limits include both endpoints and exclude adjacent integers', () => {
  // A uint64 record field is bounded at 2^63 - 1, the largest time the vault's clock and store can hold.
  for (const [type, max] of [['uint64', 2n ** 63n - 1n], ['uint256', 2n ** 256n - 1n]] as const) {
    for (const valid of [0n, 1n, max]) assert.equal(fitsUint(type, valid), true, 'unsigned endpoint rejected');
    for (const invalid of [-1n, max + 1n]) assert.equal(fitsUint(type, invalid), false, 'out-of-range integer accepted');
  }
  assert.equal(fitsUint('uint64', 2n ** 64n - 1n), false, 'a uint64 above 2^63 - 1 accepted');
  assert.equal(Reflect.apply(fitsUint, undefined, ['uint16', 0n]), false, 'unknown width accepted');
});

test('integer checks enforce each field width and name the refused field', () => {
  const message = parseMessage('QuoteEnvelope', quote);
  const fields = [
    { name: 'fee', type: 'uint256', valid: [0n, 2n ** 256n - 1n], invalid: [-1n, 2n ** 256n, 0, '0'] },
    { name: 'quoteExpiry', type: 'uint64', valid: [0n, 2n ** 63n - 1n], invalid: [-1n, 2n ** 63n, 2n ** 64n - 1n, 2n ** 64n, 0, '0'] },
    { name: 'requiredFieldCount', type: 'uint8', valid: [0, 255], invalid: [-1, 256, 0.5, '0', 0n] },
  ];
  for (const field of fields) {
    for (const value of field.valid) {
      let accepted = true;
      try { checkIntegerFields('QuoteEnvelope', { ...message, [field.name]: value }); }
      catch { accepted = false; }
      assert.ok(accepted, 'valid integer rejected for ' + field.name);
    }
    for (const value of field.invalid) {
      let refused = false;
      try { checkIntegerFields('QuoteEnvelope', { ...message, [field.name]: value }); }
      catch (error) {
        refused = error instanceof IntegerRangeError && error.message.startsWith(`QuoteEnvelope.${field.name} is outside ${field.type === 'uint64' ? '0..2^63 - 1' : field.type}:`);
      }
      assert.ok(refused, 'missing integer refusal for ' + field.name);
    }
  }
});
