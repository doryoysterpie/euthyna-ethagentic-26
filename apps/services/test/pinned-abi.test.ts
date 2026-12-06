// The pinned ABIs (packages/shared/src/pinned-abi.ts) are the compiled contracts' own: each equals
// the forge build under contracts/out in full, with internalType left out. An artifact is used only
// when it holds exactly the pinned entries (pinnedAbi): an extra entry of any kind, one that shares a
// name with a pinned entry, a missing or duplicated entry, a null or non-object entry, or any change
// to a name, type, component, indexed flag or state mutability is InvalidArtifact with a fixed message.

import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { PINNED_ABI } from '@euthyna/shared';
import { InvalidArtifact, loadArtifact } from '../src/chain/contracts.ts';
import { PINNED, pinnedAbi, pinnedEntry } from '../src/chain/pinned-abi.ts';
import { vaultInterface } from '../src/chain/settle.ts';
import { vaultAbi as verifierVaultAbi } from '../../../packages/verifier/dist/src/abi.js';

const OUT = resolve(import.meta.dirname, '../../../contracts/out');
const strip = (x: unknown): unknown =>
  Array.isArray(x) ? x.map(strip) : x !== null && typeof x === 'object' ? Object.fromEntries(Object.entries(x).filter(([k]) => k !== 'internalType').map(([k, v]) => [k, strip(v)])) : x;

for (const contract of ['SettlementVault', 'MockUSDC'] as const) {
  const abi = loadArtifact(OUT, contract).abi;
  test(`${contract}: the pinned ABI equals the forge build's in full, and pinnedAbi accepts the artifact`, () => {
    assert.deepEqual(strip(abi), PINNED_ABI[contract]);
    assert.equal(pinnedAbi(abi, contract), PINNED_ABI[contract]);
  });
  test(`${contract}: no two pinned entries share a name`, () => {
    const names = PINNED_ABI[contract].flatMap((e) => ('name' in e ? [e.name] : []));
    assert.equal(new Set(names).size, names.length);
  });
}

test('the getters Stage 3 reads are pinned with their compiled mutability, and the verifier reads the same entries', () => {
  for (const name of ['bankAuthority', 'releaseAuthority', 'paymentToken', 'settledOrders', 'anchoredEvidence'] as const) {
    assert.equal(PINNED.SettlementVault[name].stateMutability, 'view', name);
  }
  assert.equal(PINNED.MockUSDC.decimals.stateMutability, 'pure');
  const fromVerifier = (name: string) => (verifierVaultAbi as readonly { type: string; name?: string }[]).filter((e) => e.type === 'function' && e.name === name);
  for (const name of ['bankAuthority', 'releaseAuthority', 'paymentToken', 'settledOrders', 'anchoredEvidence']) {
    assert.deepEqual(fromVerifier(name), [PINNED.SettlementVault[name as 'bankAuthority']], name);
  }
  assert.deepEqual(fromVerifier('decimals'), [PINNED.MockUSDC.decimals]);
});

const vault = () => structuredClone(loadArtifact(OUT, 'SettlementVault').abi) as unknown[];
const usdc = () => structuredClone(loadArtifact(OUT, 'MockUSDC').abi) as unknown[];
const getterShadow = { type: 'error', name: 'settledOrders', inputs: [{ name: 'orderId', type: 'bytes32' }] };
const cases: [string, 'SettlementVault' | 'MockUSDC', () => unknown][] = [
  ["an error sharing the settledOrders(bytes32) getter's name and argument type (the audit's case)", 'SettlementVault', () => [...vault(), getterShadow]],
  ['an extra error', 'SettlementVault', () => [...vault(), { type: 'error', name: 'Extra', inputs: [] }]],
  ['an extra event', 'SettlementVault', () => [...vault(), { type: 'event', name: 'Extra', inputs: [], anonymous: false }]],
  ['an extra function', 'SettlementVault', () => [...vault(), { type: 'function', name: 'extra', inputs: [], outputs: [], stateMutability: 'view' }]],
  ['an event sharing a function name', 'SettlementVault', () => [...vault(), { type: 'event', name: 'anchoredEvidence', inputs: [], anonymous: false }]],
  ['a pinned entry held twice', 'SettlementVault', () => [...vault(), PINNED.SettlementVault.settledOrders]],
  ['a pinned error missing', 'SettlementVault', () => vault().filter((e) => (e as { type: string }).type !== 'error' || (e as { name: string }).name !== (PINNED_ABI.SettlementVault.find((x) => x.type === 'error') as { name: string }).name)],
  ['a null entry', 'SettlementVault', () => [...vault(), null]],
  ['a string entry', 'SettlementVault', () => [...vault(), 'function settledOrders(bytes32) view returns (bool)']],
  ['an array entry', 'SettlementVault', () => [...vault(), []]],
  ['an ABI that is not an array', 'SettlementVault', () => ({ settledOrders: PINNED.SettlementVault.settledOrders })],
  ['decimals compiled as view rather than pure', 'MockUSDC', () => usdc().map((e) => ((e as { name?: string }).name === 'decimals' ? { ...(e as object), stateMutability: 'view' } : e))],
];
for (const [what, contract, abi] of cases) {
  test(`pinnedAbi with ${what}: InvalidArtifact with the fixed message`, () => {
    assert.throws(() => pinnedAbi(abi(), contract), (err: unknown) => err instanceof InvalidArtifact && err.message === `${contract}: the artifact ABI differs from the pinned ABI`);
  });
}

test('vaultInterface returns the pinned ABI, never an artifact entry, and refuses the getter shadow', () => {
  assert.equal(vaultInterface(vault()), PINNED_ABI.SettlementVault);
  assert.throws(() => vaultInterface([...vault(), getterShadow]), InvalidArtifact);
  assert.equal(pinnedEntry(vault(), 'SettlementVault', 'settledOrders'), PINNED.SettlementVault.settledOrders);
});
