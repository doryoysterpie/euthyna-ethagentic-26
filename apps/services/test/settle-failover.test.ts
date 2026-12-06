// Integration test on a local Anvil chain: the relayer settles and reads back through three RPC
// endpoints, two of them switched down, and settles nothing when all three are down.
// Needs `anvil` on PATH and the contracts built under contracts/out.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createPublicClient, http, type Hex } from 'viem';
import { runOrder, type WireAuditBundle } from '../src/buyer/flow.ts';
import { migrateBuyerStore } from '../src/buyer/release-store.ts';
import { localDevKey } from '../src/chain/contracts.ts';
import { readBack, settle } from '../src/chain/settle.ts';
import { setQuotePolicy } from '../src/provider/service.ts';
import { openStore } from '../src/store.ts';
import { startRpcSwitch, type RpcSwitch } from '../scripts/rpc-switch.ts';
import { startAnvil, vaultAbi, type Chain } from './anvil.ts';
import { ALLOWED, startWorld } from './world.ts';

const buyerStore = openStore(':memory:');
migrateBuyerStore(buyerStore);

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
let chain: Chain;
let sw: RpcSwitch;

before(async () => {
  chain = await startAnvil();
  w = await startWorld({ deployVault: chain.deployVault });
  sw = await startRpcSwitch(chain.rpcUrl);
  setQuotePolicy(w.providerDb.alpha, { fee: '2000000', requiredFields: ['vendor_id', 'payee_account_ref', 'customer_name'], quoteTtlSeconds: 600 });
  setQuotePolicy(w.providerDb.beta, { fee: '4000000', requiredFields: ALLOWED, quoteTtlSeconds: 600 });
});
after(async () => {
  await sw?.close();
  w?.close();
  chain?.stop();
});

async function buy(): Promise<{ orderId: Hex; bundle: WireAuditBundle }> {
  const { orderId } = w.newOrder();
  const out = await runOrder(
    { domain: w.domain, clock: w.clock, pinned: w.pinned, buyerKey: w.keys.buyer, vaultUrl: w.urls.vault, providerUrls: { alpha: w.urls.alpha, beta: w.urls.beta }, store: buyerStore },
    orderId as Hex,
  );
  if (out.outcome !== 'SETTLEABLE') throw new Error(`expected a settleable order, got ${out.outcome}`);
  return { orderId: orderId as Hex, bundle: out.bundle };
}

const settledOnChain = (orderId: Hex) =>
  createPublicClient({ transport: http(chain.rpcUrl) }).readContract({ address: chain.manifest!.settlementVault, abi: vaultAbi, functionName: 'settledOrders', args: [orderId] });

test('endpoints 1 and 2 down: the relayer settles and reads back through endpoint 3, and beta is paid once', async () => {
  const { orderId, bundle } = await buy();
  sw.set('all', 'up');
  sw.set(1, 'down');
  sw.set(2, 'down');
  const before = sw.view();
  const paidBefore = await chain.balanceOf(w.pinned.providers.beta.payout);
  await chain.alignBlockTime(w.clock);
  const s = await settle({ rpcUrl: sw.urls, manifest: chain.manifest!, vaultAbi, relayerKey: localDevKey(31337), bundle });
  const r = await readBack({ rpcUrl: sw.urls, manifest: chain.manifest!, vaultAbi, bundle, txHash: s.txHash });
  const after = sw.view();
  assert.equal(r.settled, true);
  assert.equal(r.anchoredEvidence, r.recomputedEvidence);
  assert.equal((await chain.balanceOf(w.pinned.providers.beta.payout)) - paidBefore, 4_000_000n);
  assert.equal(await settledOnChain(orderId), true);
  for (const i of [0, 1]) {
    assert.ok(after[i]!.received > before[i]!.received, `endpoint ${i + 1} was tried`);
    assert.equal(after[i]!.forwarded, before[i]!.forwarded, `endpoint ${i + 1} forwarded nothing`);
  }
  assert.ok(after[2]!.forwarded > before[2]!.forwarded, 'endpoint 3 carried the calls');
});

test('all three endpoints down: settlement fails, nothing reaches the chain and nobody is paid', async () => {
  const { orderId, bundle } = await buy();
  sw.set('all', 'down');
  const before = sw.view();
  const paidBefore = await chain.balanceOf(w.pinned.providers.beta.payout);
  await chain.alignBlockTime(w.clock);
  await assert.rejects(settle({ rpcUrl: sw.urls, manifest: chain.manifest!, vaultAbi, relayerKey: localDevKey(31337), bundle }));
  const after = sw.view();
  assert.deepEqual(after.map((e, i) => e.forwarded - before[i]!.forwarded), [0, 0, 0]);
  assert.ok(after.every((e, i) => e.received > before[i]!.received), 'each endpoint was tried');
  assert.equal(await settledOnChain(orderId), false);
  assert.equal(await chain.balanceOf(w.pinned.providers.beta.payout), paidBefore);
  sw.set('all', 'up');
});

test('more than three RPC URLs are refused before anything is sent', async () => {
  const { bundle } = await buy();
  await assert.rejects(
    settle({ rpcUrl: [...sw.urls, chain.rpcUrl], manifest: chain.manifest!, vaultAbi, relayerKey: localDevKey(31337), bundle }),
    /one to three RPC URLs/,
  );
});

for (const entries of [0, 4] as const) {
  test('the list length is checked before any endpoint for ' + entries + ' entries', async () => {
    const { bundle } = await buy();
    const before = sw.view();
    const rpcUrl = Array<string>(entries).fill('file:invalid');
    await assert.rejects(
      settle({ rpcUrl, manifest: chain.manifest!, vaultAbi, relayerKey: localDevKey(31337), bundle }),
      { message: 'supply one to three RPC URLs' },
    );
    assert.deepEqual(sw.view(), before);
  });
}

test('an invalid second endpoint is refused before the first is contacted', async () => {
  const { bundle } = await buy();
  const before = sw.view();
  await assert.rejects(
    settle({ rpcUrl: [sw.urls[0]!, 'file:invalid'], manifest: chain.manifest!, vaultAbi, relayerKey: localDevKey(31337), bundle }),
    { message: 'settle: the RPC URL is not an http or https URL' },
  );
  assert.deepEqual(sw.view(), before);
});
