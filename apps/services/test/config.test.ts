import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { domainFromEnv, keyFromEnv, loadPinned } from '../src/config.ts';
import { parseRole } from '../src/roles.ts';

const address = () => privateKeyToAddress(generatePrivateKey());

test('an addresses file in the layout keys:generate writes loads as checksummed addresses', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'pinned-')), 'addresses.json');
  const written = {
    bankAuthority: address().toLowerCase(),
    releaseAuthority: address(),
    buyerAgent: address(),
    providers: { alpha: { signer: address(), payout: address() }, beta: { signer: address(), payout: address() } },
  };
  writeFileSync(path, JSON.stringify(written));
  const pinned = loadPinned(path);
  assert.match(pinned.providers.beta.payout, /^0x[0-9a-fA-F]{40}$/);
  assert.equal(pinned.bankAuthority.toLowerCase(), written.bankAuthority);
  assert.notEqual(pinned.bankAuthority, written.bankAuthority, 'a lower-case address came back unchanged, not checksummed');
  assert.notEqual(pinned.bankAuthority, pinned.releaseAuthority);
});

test('a key is accepted only for its own pinned address', () => {
  const key = generatePrivateKey();
  const other = privateKeyToAddress(generatePrivateKey());
  assert.equal(keyFromEnv('K', privateKeyToAddress(key), { K: key }), key);
  assert.throws(() => keyFromEnv('K', other, { K: key }), /does not belong/);
  assert.throws(() => keyFromEnv('K', other, {}), /missing/);
});

test('the domain needs both a chain ID and a verifying contract; neither has a default', () => {
  const contract = '0x5fbdb2315678afecb367f032d93f642f64180aa3';
  assert.throws(() => domainFromEnv({}), (err: unknown) => err instanceof Error && err.message === 'RECORD_CHAIN_ID must be set');
  assert.throws(() => domainFromEnv({ RECORD_VERIFYING_CONTRACT: contract }), (err: unknown) => err instanceof Error && err.message === 'RECORD_CHAIN_ID must be set');
  assert.throws(() => domainFromEnv({ RECORD_CHAIN_ID: '31337' }), (err: unknown) => err instanceof Error && err.message === 'RECORD_VERIFYING_CONTRACT must be set');
  const d = domainFromEnv({ RECORD_CHAIN_ID: '31337', RECORD_VERIFYING_CONTRACT: contract });
  assert.deepEqual(d, { name: 'SettlementVault', version: '1', chainId: 31337, verifyingContract: '0x5FbDB2315678afecb367f032d93F642f64180aa3' });
});

test('RECORD_CHAIN_ID is checked as exact decimal text: 1 and 2^53 - 1 are taken as written; every other text is refused before conversion', () => {
  const contract = '0x5fbdb2315678afecb367f032d93f642f64180aa3';
  for (const [text, chainId] of [['1', 1], ['31337', 31337], ['11155111', 11155111], ['9007199254740991', 9007199254740991]] as const) {
    assert.equal(domainFromEnv({ RECORD_VERIFYING_CONTRACT: contract, RECORD_CHAIN_ID: text }).chainId, chainId, text);
  }
  for (const text of ['0', '-1', '9007199254740992', '9007199254740993', '18446744073709551616', '01', '1.0', '1e3', '0x1', ' 1', '1 ', '+1', '']) {
    assert.throws(() => domainFromEnv({ RECORD_VERIFYING_CONTRACT: contract, RECORD_CHAIN_ID: text }), /RECORD_CHAIN_ID must be a decimal integer from 1 to 2\^53 - 1/, JSON.stringify(text));
  }
});

// The address rule the messages state: single-case digits (every letter lower case, or every letter
// upper case) or a correct EIP-55 checksum. Each form is read as the same checksummed address.
test('an address written all lower case, all upper case or checksummed is accepted as the same address; one mixed case with a wrong checksum is refused', () => {
  const a = address();
  const digits = a.slice(2);
  const env = (v: string) => ({ RECORD_CHAIN_ID: '31337', RECORD_VERIFYING_CONTRACT: v });
  for (const form of [a, `0x${digits.toLowerCase()}`, `0x${digits.toUpperCase()}`]) {
    assert.equal(domainFromEnv(env(form)).verifyingContract, a, form);
  }
  // A checksummed address with one letter's case flipped, so its case is mixed and its checksum wrong.
  const i = [...digits].findIndex((c) => /[a-fA-F]/.test(c));
  assert.ok(i >= 0, 'the address has no letter');
  const c = digits[i]!;
  const flipped = `0x${digits.slice(0, i)}${c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()}${digits.slice(i + 1)}`;
  const mixed = flipped.slice(2) !== flipped.slice(2).toLowerCase() && flipped.slice(2) !== flipped.slice(2).toUpperCase();
  if (mixed) assert.throws(() => domainFromEnv(env(flipped)), { message: 'RECORD_VERIFYING_CONTRACT must be a checksummed or single-case 20-byte hex address' });
  const path = join(mkdtempSync(join(tmpdir(), 'pinned-')), 'addresses.json');
  const upper = `0x${digits.toUpperCase()}`;
  writeFileSync(path, JSON.stringify({ bankAuthority: upper, releaseAuthority: upper, buyerAgent: upper, providers: { alpha: { signer: upper, payout: upper }, beta: { signer: upper, payout: upper } } }));
  assert.equal(loadPinned(path).bankAuthority, a);
});

test('an unknown SERVICE_ROLE is refused with a fixed message that does not quote it', () => {
  assert.throws(() => parseRole('rolemarker'), (err: unknown) => err instanceof Error && err.message === 'SERVICE_ROLE must be one of vault-release, buyer-agent, provider-alpha, provider-beta');
});

// keyFromEnv reads the pinned address with the one strict reader before it compares: the same address
// in any single case matches its key, and one the reader refuses is a fixed message that never quotes it.
test('keyFromEnv accepts the pinned address in any single case and refuses a malformed one without quoting it', () => {
  const key = generatePrivateKey();
  const address = privateKeyToAddress(key);
  for (const form of [address, address.toLowerCase(), `0x${address.slice(2).toUpperCase()}`]) {
    assert.equal(keyFromEnv('K', form as `0x${string}`, { K: key }), key);
  }
  const i = [...address].findIndex((ch, k) => k > 1 && /[a-f]/i.test(ch));
  const flipped = address.slice(0, i) + (address[i] === address[i]!.toLowerCase() ? address[i]!.toUpperCase() : address[i]!.toLowerCase()) + address.slice(i + 1);
  for (const bad of [flipped, `0x${'0'.repeat(40)}`, 'PINNED-MARKER-3d1']) {
    assert.throws(() => keyFromEnv('K', bad as `0x${string}`, { K: key }), (err: unknown) => err instanceof Error && err.message === 'the address pinned for K is not an address' && !err.message.includes(bad));
  }
});
