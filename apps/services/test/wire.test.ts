import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { recordTypes, type RecordName } from '@euthyna/shared';
import { recoverAddress } from 'viem';
import { generatePrivateKey, privateKeyToAddress, sign } from 'viem/accounts';
import { digestOf, messageToWire, parseSigned, recoverSigner, signDigest, WireError } from '../src/records/wire.ts';

const fixture = JSON.parse(
  readFileSync(new URL('../../../packages/shared/fixtures/order-fixture.json', import.meta.url), 'utf8'),
);
// The fixture writes integers as JSON numbers; the wire form carries uint64 and uint256 as strings.
function toWire(kind: RecordName, raw: { message: Record<string, unknown>; signature: string }) {
  const message: Record<string, unknown> = {};
  for (const f of recordTypes[kind] as unknown as { name: string; type: string }[]) {
    const v = raw.message[f.name];
    message[f.name] = f.type === 'uint64' || f.type === 'uint256' ? String(v) : v;
  }
  return { message, signature: raw.signature };
}

const KINDS: Record<string, RecordName> = {
  mandate: 'Mandate', alpha: 'QuoteEnvelope', beta: 'QuoteEnvelope', acceptance: 'OrderAcceptance',
  releaseRequest: 'ReleaseRequest', deliveryAck: 'DeliveryAck', releaseReceipt: 'ReleaseReceipt',
  result: 'VerificationResult',
};
const SIGNER: Record<string, string> = {
  mandate: 'bankAuthority', alpha: 'alphaSigner', beta: 'betaSigner', acceptance: 'buyerAgent',
  releaseRequest: 'buyerAgent', deliveryAck: 'betaSigner', releaseReceipt: 'releaseAuthority', result: 'betaSigner',
};

test('every fixture record parses, digests to its expected value and recovers its signer', async () => {
  for (const [key, kind] of Object.entries(KINDS)) {
    const wire = toWire(kind, fixture.records[key]);
    const signed = parseSigned(kind, wire);
    const digest = digestOf(fixture.domain, kind, signed.message);
    assert.equal(digest, fixture.expectedDigests[key], key);
    assert.equal(recoverSigner(digest, signed.signature), fixture.accounts[SIGNER[key]!], key);
    assert.equal(await recoverAddress({ hash: digest, signature: signed.signature }), fixture.accounts[SIGNER[key]!]);
    const lower = Object.fromEntries(
      Object.entries(wire.message).map(([k, v]) => [k, typeof v === 'string' && v.length === 66 ? v.toLowerCase() : v]),
    );
    assert.deepEqual(messageToWire(kind, signed.message), lower);
  }
});

test('the synchronous signature equals viem\'s and recovers to the key\'s address', async () => {
  const key = generatePrivateKey();
  const digest = fixture.expectedDigests.mandate;
  assert.equal(signDigest(key, digest), await sign({ hash: digest, privateKey: key, to: 'hex' }));
  assert.equal(recoverSigner(digest, signDigest(key, digest)), privateKeyToAddress(key));
});

test('malformed wire values are refused', () => {
  const m = toWire('Mandate', fixture.records.mandate);
  assert.throws(() => parseSigned('Mandate', { ...m, message: { ...m.message, maxFee: 5000000 } }), WireError);
  assert.throws(() => parseSigned('Mandate', { ...m, message: { ...m.message, extra: '1' } }), WireError);
  const { expiry: _drop, ...missing } = m.message;
  assert.throws(() => parseSigned('Mandate', { ...m, message: missing }), WireError);
  assert.throws(() => parseSigned('Mandate', { ...m, signature: '0x00' }), WireError);
  assert.throws(() => parseSigned('Mandate', { ...m, message: { ...m.message, orderId: '0x12' } }), WireError);
});
