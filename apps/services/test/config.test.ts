import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { domainFromEnv, keyFromEnv, loadPinned } from '../src/config.ts';

test('the committed addresses file loads as checksummed addresses', () => {
  const pinned = loadPinned(fileURLToPath(new URL('../../../docker/addresses.json', import.meta.url)));
  assert.match(pinned.providers.beta.payout, /^0x[0-9a-fA-F]{40}$/);
  assert.notEqual(pinned.bankAuthority, pinned.releaseAuthority);
});

test('a key is accepted only for its own pinned address', () => {
  const key = generatePrivateKey();
  const other = privateKeyToAddress(generatePrivateKey());
  assert.equal(keyFromEnv('K', privateKeyToAddress(key), { K: key }), key);
  assert.throws(() => keyFromEnv('K', other, { K: key }), /does not belong/);
  assert.throws(() => keyFromEnv('K', other, {}), /missing/);
});

test('the domain needs a verifying contract and defaults to the local chain', () => {
  assert.throws(() => domainFromEnv({}), /RECORD_VERIFYING_CONTRACT/);
  const d = domainFromEnv({ RECORD_VERIFYING_CONTRACT: '0x5fbdb2315678afecb367f032d93f642f64180aa3' });
  assert.deepEqual(d, { name: 'SettlementVault', version: '1', chainId: 31337, verifyingContract: '0x5FbDB2315678afecb367f032d93F642f64180aa3' });
});
