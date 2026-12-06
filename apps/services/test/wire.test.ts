import assert from 'node:assert/strict';
import { fixture } from './order-fixture.ts';
import { test } from 'node:test';
import { recordTypes, type RecordName } from '@euthyna/shared';
import { getAddress, recoverAddress } from 'viem';
import { generatePrivateKey, privateKeyToAddress, sign } from 'viem/accounts';
import { digestOf, messageToWire, parseSigned, recoverSigner, signDigest, signedBy, signRecord, WireError } from '../src/records/wire.ts';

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

// signedBy reads its own inputs, so a caller that hands it unparsed values gets false: the expected
// signer, the domain's verifying contract and every address in the message go through the one strict
// reader. A bad mixed-case checksum, zero or a value that is not an address is refused; the same
// address in any single case is accepted.
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
function flipChecksum(address: string): string {
  const c = getAddress(address);
  const i = [...c].findIndex((ch, k) => k > 1 && /[a-f]/i.test(ch));
  return c.slice(0, i) + (c[i] === c[i]!.toLowerCase() ? c[i]!.toUpperCase() : c[i]!.toLowerCase()) + c.slice(i + 1);
}
const BAD_FORMS: readonly (readonly [string, (a: string) => string])[] = [
  ['a bad checksum', flipChecksum],
  ['the zero address', () => ZERO_ADDRESS],
  ['a value that is not an address', () => 'SIGNED-BY-MARKER'],
];

test('signedBy given a malformed expected signer or verifying contract: false', () => {
  const mandate = parseSigned('Mandate', toWire('Mandate', fixture.records.mandate));
  const bank = fixture.accounts.bankAuthority!;
  assert.equal(signedBy(fixture.domain, 'Mandate', mandate, bank), true, 'the control does not verify');
  for (const [form, bad] of BAD_FORMS) {
    assert.equal(signedBy(fixture.domain, 'Mandate', mandate, bad(bank)), false, `expected signer as ${form}`);
    const domain = { ...fixture.domain, verifyingContract: bad(fixture.domain.verifyingContract) as typeof fixture.domain.verifyingContract };
    assert.equal(signedBy(domain, 'Mandate', mandate, bank), false, `verifying contract as ${form}`);
  }
});

test('signedBy given a record signed over a message holding a malformed address: false', () => {
  const key = generatePrivateKey();
  const signer = privateKeyToAddress(key);
  const base = parseSigned('Mandate', toWire('Mandate', fixture.records.mandate)).message;
  const control = signRecord(fixture.domain, 'Mandate', base, key);
  assert.equal(signedBy(fixture.domain, 'Mandate', control, signer), true, 'the control does not verify');
  for (const [form, bad] of BAD_FORMS) {
    const message = { ...base, buyerAgent: bad(base.buyerAgent) as typeof base.buyerAgent };
    let signed;
    try {
      // signRecord refuses these messages, so the digest is signed directly.
      signed = { message, signature: signDigest(key, digestOf(fixture.domain, 'Mandate', message)) };
    } catch {
      continue; // A message the encoder itself refuses cannot be signed, so there is nothing to check.
    }
    assert.equal(signedBy(fixture.domain, 'Mandate', signed, signer), false, `mandate.buyerAgent as ${form}`);
  }
});

// Every address field of every record kind, and the domain's verifying contract, is read before signing.
test('signRecord refuses a malformed or zero address in any address field or in the domain, naming the field and never the value', () => {
  const key = generatePrivateKey();
  const refused = (where: string, value: string) => (err: unknown) => err instanceof WireError && err.message === `${where}: not an address` && !err.message.includes(value);
  const covered = new Set<string>();
  for (const [record, kind] of Object.entries(KINDS)) {
    const { message } = parseSigned(kind, toWire(kind, fixture.records[record]));
    assert.deepEqual(signRecord(fixture.domain, kind, message, key).message, message, `${record}: the control`);
    for (const [form, bad] of BAD_FORMS) {
      const contract = bad(fixture.domain.verifyingContract);
      assert.throws(() => signRecord({ ...fixture.domain, verifyingContract: contract as `0x${string}` }, kind, message, key), refused('domain.verifyingContract', contract), `${record}: verifying contract as ${form}`);
      for (const f of recordTypes[kind] as unknown as { name: string; type: string }[]) {
        if (f.type !== 'address') continue;
        covered.add(`${kind}.${f.name}`);
        const value = bad((message as unknown as Record<string, string>)[f.name]!);
        assert.throws(() => signRecord(fixture.domain, kind, { ...message, [f.name]: value } as never, key), refused(`${kind}.${f.name}`, value), `${kind}.${f.name} as ${form}`);
      }
    }
  }
  for (const field of ['Mandate.buyerAgent', 'QuoteEnvelope.payoutRecipient', 'OrderAcceptance.payoutRecipient', 'VerificationResult.payoutRecipient']) assert.ok(covered.has(field), `${field} was not covered`);
});

test('signRecord signs the same digest for an address checksummed, lower case and upper case', () => {
  const key = generatePrivateKey();
  const { message } = parseSigned('Mandate', toWire('Mandate', fixture.records.mandate));
  const expected = signRecord(fixture.domain, 'Mandate', message, key);
  for (const form of [(a: string) => a.toLowerCase(), (a: string) => `0x${a.slice(2).toUpperCase()}`]) {
    const domain = { ...fixture.domain, verifyingContract: form(fixture.domain.verifyingContract) as `0x${string}` };
    assert.deepEqual(signRecord(domain, 'Mandate', { ...message, buyerAgent: form(message.buyerAgent) as `0x${string}` }, key), expected);
  }
});

test('signedBy accepts the expected signer and verifying contract checksummed, lower case and upper case', () => {
  const mandate = parseSigned('Mandate', toWire('Mandate', fixture.records.mandate));
  const bank = fixture.accounts.bankAuthority!;
  for (const form of [getAddress, (a: string) => a.toLowerCase(), (a: string) => `0x${a.slice(2).toUpperCase()}`]) {
    const domain = { ...fixture.domain, verifyingContract: form(fixture.domain.verifyingContract) as typeof fixture.domain.verifyingContract };
    assert.equal(signedBy(domain, 'Mandate', mandate, form(bank)), true);
  }
});
