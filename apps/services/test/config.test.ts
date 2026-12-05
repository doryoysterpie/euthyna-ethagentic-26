import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { domainFromEnv, keyFromEnv, loadPinned } from '../src/config.ts';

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
