// The pinned ABI entries (src/chain/pinned-abi.ts) are the compiled contracts' own: each one equals
// the entry of the same kind and name in the forge build under contracts/out, with internalType left
// out, and pinnedEntry accepts the forge artifacts as built. A pin that drifts from the contract fails
// here before any run could refuse a correct artifact or accept a wrong one.

import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import type { Abi } from 'viem';
import { InvalidArtifact, loadArtifact } from '../src/chain/contracts.ts';
import { PINNED, pinnedEntry } from '../src/chain/pinned-abi.ts';

const OUT = resolve(import.meta.dirname, '../../../contracts/out');
const strip = (x: unknown): unknown =>
  Array.isArray(x) ? x.map(strip) : x !== null && typeof x === 'object' ? Object.fromEntries(Object.entries(x).filter(([k]) => k !== 'internalType').map(([k, v]) => [k, strip(v)])) : x;

for (const contract of ['SettlementVault', 'MockUSDC'] as const) {
  const abi = loadArtifact(OUT, contract).abi;
  for (const [key, pinned] of Object.entries(PINNED[contract])) {
    test(`${contract} ${key}: the pinned entry equals the forge build's, and pinnedEntry accepts the artifact`, () => {
      const found = abi.filter((e) => e.type === pinned.type && (pinned.type === 'constructor' || ('name' in e && e.name === (pinned as { name: string }).name)));
      assert.equal(found.length, 1);
      assert.deepEqual(strip(found[0]), pinned);
      assert.equal(pinnedEntry(abi, contract, key as never), pinned);
    });
  }
}

test('pinnedEntry refuses a second entry with the pinned signature, even when both equal the pin', () => {
  const abi = loadArtifact(OUT, 'SettlementVault').abi;
  const twice = [...abi, PINNED.SettlementVault.settledOrders] as Abi;
  assert.throws(() => pinnedEntry(twice, 'SettlementVault', 'settledOrders'), (err: unknown) => err instanceof InvalidArtifact && err.message === 'SettlementVault: the ABI cannot encode settledOrders(bytes32)');
});
