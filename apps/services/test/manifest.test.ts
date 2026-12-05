// The services read the deployment manifest with packages/verifier's parser, so the host refuses
// every manifest verifyctl refuses.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseManifest } from '../src/chain/manifest.ts';

const word = (c: string) => `0x${c.repeat(40)}`;
const manifest = {
  chainId: 31337, settlementVault: word('1'), mockUSDC: word('2'), paymentTokenDecimals: 6,
  bankAuthority: word('3'), releaseAuthority: word('4'), buyerAgent: word('5'),
  providers: { alpha: { signer: word('6'), payoutRecipient: word('7') }, beta: { signer: word('8'), payoutRecipient: word('9') } },
};

test('a manifest verifyctl accepts is read, from its JSON text or its parsed value', () => {
  assert.equal(parseManifest(JSON.stringify(manifest)).paymentTokenDecimals, 6);
  assert.equal(parseManifest(manifest).chainId, 31337);
});

for (const [label, change] of [
  ['token decimals null', { paymentTokenDecimals: null }],
  ['token decimals 256', { paymentTokenDecimals: 256 }],
  ['token decimals "6x"', { paymentTokenDecimals: '6x' }],
  ['a chain id of 1.5', { chainId: 1.5 }],
  ['an unknown key', { extra: 1 }],
] as const) {
  test(`a manifest with ${label} is refused, as verifyctl refuses it`, () => {
    assert.throws(() => parseManifest({ ...manifest, ...change }));
  });
}

test('a manifest holding a key twice, or an unknown key, is refused by a fixed message that names neither key nor position', () => {
  const MARKER = 'R6_MARKER';
  const messageOf = (raw: unknown) => {
    try {
      parseManifest(raw);
      return undefined;
    } catch (err) {
      return (err as Error).message;
    }
  };
  const text = JSON.stringify(manifest).replace(/^\{/, `{"${MARKER}":1,"${MARKER}":2,`);
  assert.equal(messageOf(text), 'JSON key held twice with different values');
  assert.equal(messageOf({ ...manifest, [MARKER]: 1 }), 'manifest: unknown key');
  assert.equal(messageOf(`{"${MARKER}":`), 'Malformed JSON');
});
