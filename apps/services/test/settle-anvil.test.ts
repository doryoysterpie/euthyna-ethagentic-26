// Integration test on a local Anvil chain: deploy MockUSDC and SettlementVault for the world's keys,
// run Order #1 and Order #4 through the buyer, settle each with the relayer, read the settlement back,
// replay, and scan the calldata. Needs `anvil` on PATH and the contracts built under contracts/out.

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { invoiceFields } from '@euthyna/shared';
import { BaseError, ContractFunctionRevertedError, createPublicClient, createTestClient, erc20Abi, http, type Hex } from 'viem';
import { runOrder, type WireAuditBundle } from '../src/buyer/flow.ts';
import { deployLocal, loadArtifact, localDevAccount } from '../src/chain/contracts.ts';
import { fieldNameNeedles, findLeaks, invoiceValueNeedles, saltNeedles, VERDICT_NEEDLES } from '../src/chain/leak.ts';
import type { Manifest } from '../src/chain/manifest.ts';
import { decodeSettleCalldata, evidenceOf, readBack, settle } from '../src/chain/settle.ts';
import { setQuotePolicy } from '../src/provider/service.ts';
import { parseInvoice, readOrder } from '../src/vault/orders.ts';
import { ALLOWED, fixture, startWorld } from './world.ts';

const OUT = resolve(import.meta.dirname, '../../../contracts/out');
const vaultAbi = loadArtifact(OUT, 'SettlementVault').abi;

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
let anvil: ChildProcess;
let rpcUrl: string;
let manifest: Manifest;

async function freePort(): Promise<number> {
  return new Promise((res) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => res(port));
    });
  });
}

before(async () => {
  const port = await freePort();
  rpcUrl = `http://127.0.0.1:${port}`;
  anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore' });
  const pub = createPublicClient({ transport: http(rpcUrl) });
  for (let i = 0; ; i++) {
    try {
      await pub.getChainId();
      break;
    } catch (err) {
      if (i > 50) throw err;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  w = await startWorld({
    deployVault: async (pinned) => {
      manifest = await deployLocal(rpcUrl, OUT, pinned);
      return manifest.settlementVault;
    },
  });
});
after(() => {
  w?.close();
  anvil?.kill();
});

const policy = (fee: string, requiredFields: readonly string[]) => ({ fee, requiredFields, quoteTtlSeconds: 600 });

async function buy(): Promise<{ orderId: Hex; bundle: WireAuditBundle }> {
  const { orderId } = w.newOrder();
  const out = await runOrder(
    { domain: w.domain, clock: w.clock, pinned: w.pinned, buyerKey: w.keys.buyer, vaultUrl: w.urls.vault, providerUrls: { alpha: w.urls.alpha, beta: w.urls.beta } },
    orderId as Hex,
  );
  assert.equal(out.outcome, 'SETTLEABLE');
  if (out.outcome !== 'SETTLEABLE') throw new Error('unreachable');
  return { orderId: orderId as Hex, bundle: out.bundle };
}

/** The services run on a manual clock; the next block is stamped just after it, as the harness does for a test offset. */
async function alignBlockTime(): Promise<void> {
  const testClient = createTestClient({ mode: 'anvil', transport: http(rpcUrl) });
  const pub = createPublicClient({ transport: http(rpcUrl) });
  const latest = (await pub.getBlock()).timestamp;
  const next = w.clock.nowSeconds() + 1n > latest ? w.clock.nowSeconds() + 1n : latest + 1n;
  await testClient.setNextBlockTimestamp({ timestamp: next });
}

async function balanceOf(address: Hex): Promise<bigint> {
  const pub = createPublicClient({ transport: http(rpcUrl) });
  return pub.readContract({ address: manifest.mockUSDC, abi: erc20Abi, functionName: 'balanceOf', args: [address] });
}

async function settleAndCheck(bundle: WireAuditBundle, payout: Hex, fee: bigint) {
  const before = await balanceOf(payout);
  await alignBlockTime();
  const s = await settle({ rpcUrl, manifest, vaultAbi, account: localDevAccount(31337), bundle });
  const r = await readBack({ rpcUrl, manifest, vaultAbi, bundle, txHash: s.txHash });
  assert.equal(r.settled, true);
  assert.equal(r.anchoredEvidence, r.recomputedEvidence);
  assert.equal(r.event.evidenceBundleHash, r.recomputedEvidence);
  assert.equal(r.event.payoutRecipient, payout);
  assert.equal(r.event.agreedFee, fee);
  assert.deepEqual(r.transfer, { token: manifest.mockUSDC, from: manifest.settlementVault, to: payout, value: fee });
  assert.equal((await balanceOf(payout)) - before, fee);
  return s;
}

function assertCalldataClean(orderId: Hex, bundle: WireAuditBundle, calldata: Hex) {
  const decoded = JSON.stringify(decodeSettleCalldata(vaultAbi, calldata));
  const order = readOrder(w.vaultDb, orderId);
  assert.ok(order);
  const o = bundle.openings;
  const needles = [
    ...fieldNameNeedles(invoiceFields),
    ...invoiceValueNeedles(parseInvoice(fixture.invoice)),
    ...VERDICT_NEEDLES,
    ...saltNeedles(order.salts),
    ...saltNeedles({ mandatePolicySalt: o.mandate.mandatePolicySalt, alphaQuoteFieldsSalt: o.alpha.quoteFieldsSalt, betaQuoteFieldsSalt: o.beta.quoteFieldsSalt, resultOutcomeSalt: o.result.resultOutcomeSalt }),
  ];
  assert.deepEqual(findLeaks(calldata, needles), [], 'raw calldata');
  assert.deepEqual(findLeaks(decoded, needles), [], 'decoded calldata');
  assert.ok(!/verdict/i.test(decoded), 'decoded calldata names a verdict');
}

test('Order #1 settles on Anvil: beta paid 4000000, anchored evidence equals the recomputed hash, replay reverts', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('2000000', [...invoiceFields]));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const { orderId, bundle } = await buy();
  const s = await settleAndCheck(bundle, w.pinned.providers.beta.payout, 4_000_000n);
  assertCalldataClean(orderId, bundle, s.calldata);

  await alignBlockTime();
  await assert.rejects(
    settle({ rpcUrl, manifest, vaultAbi, account: localDevAccount(31337), bundle }),
    (err: unknown) => {
      const revert = err instanceof BaseError ? err.walk((e) => e instanceof ContractFunctionRevertedError) : null;
      assert.ok(revert instanceof ContractFunctionRevertedError, String(err));
      assert.equal(revert.data?.errorName, 'OrderAlreadySettled');
      return true;
    },
  );
});

test('Order #4 settles on Anvil: alpha paid 3000000', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const { orderId, bundle } = await buy();
  const s = await settleAndCheck(bundle, w.pinned.providers.alpha.payout, 3_000_000n);
  assertCalldataClean(orderId, bundle, s.calldata);
});

test('the evidence hash is recomputed from the bundle: a changed result record gives a different hash', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  const { bundle } = await buy();
  const changed = structuredClone(bundle);
  changed.records.result.message.completedAt = String(BigInt(String(bundle.records.result.message.completedAt)) + 1n);
  assert.notEqual(evidenceOf(changed), evidenceOf(bundle));
});
