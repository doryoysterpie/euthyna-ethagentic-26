// Integration test on a local Anvil chain: genuine orders from the services, settled with records
// re-signed by the test's own role keys, so each vault revert is reached from real records.
// Needs `anvil` on PATH and the contracts built under contracts/out.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { BaseError, ContractFunctionRevertedError, createPublicClient, createTestClient, http, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { runOrder, type WireAuditBundle } from '../src/buyer/flow.ts';
import { migrateBuyerStore } from '../src/buyer/release-store.ts';
import { localDevAccount } from '../src/chain/contracts.ts';
import { bundleDomain, envelopeOf, settle } from '../src/chain/settle.ts';
import { setQuotePolicy } from '../src/provider/service.ts';
import { digestOf, parseSigned, signedToWire, signRecord } from '../src/records/wire.ts';
import { readOrder } from '../src/vault/orders.ts';
import { openStore } from '../src/store.ts';
import { startAnvil, vaultAbi, type Chain } from './anvil.ts';
import { ALLOWED, startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
let chain: Chain;

before(async () => {
  chain = await startAnvil();
  w = await startWorld({ deployVault: chain.deployVault });
  setQuotePolicy(w.providerDb.alpha, { fee: '2000000', requiredFields: ['vendor_id', 'payee_account_ref', 'customer_name'], quoteTtlSeconds: 600 });
  setQuotePolicy(w.providerDb.beta, { fee: '4000000', requiredFields: ALLOWED, quoteTtlSeconds: 600 });
});
after(() => {
  w?.close();
  chain?.stop();
});

const buyerStore = openStore(':memory:');
migrateBuyerStore(buyerStore);

/** A fresh order run through the services: beta wins at 4000000. */
async function betaWon(): Promise<WireAuditBundle> {
  const { orderId } = w.newOrder();
  const out = await runOrder(
    { domain: w.domain, clock: w.clock, pinned: w.pinned, buyerKey: w.keys.buyer, vaultUrl: w.urls.vault, providerUrls: { alpha: w.urls.alpha, beta: w.urls.beta }, store: buyerStore },
    orderId as Hex,
  );
  if (out.outcome !== 'SETTLEABLE' || out.winner !== 'beta') throw new Error(`expected beta to win, got ${JSON.stringify(out)}`);
  return out.bundle;
}

type Edits = {
  acceptance?: Record<string, unknown>;
  receipt?: Record<string, unknown>;
  result?: Record<string, unknown>;
};

/**
 * Applies `edits` to the acceptance, receipt and result, and re-signs each changed record and every
 * record below it with the key that signs that record, so each parent link still holds.
 */
function resign(bundle: WireAuditBundle, edits: Edits): WireAuditBundle {
  const domain = bundleDomain(bundle);
  const out = structuredClone(bundle);
  let acceptance = parseSigned('OrderAcceptance', bundle.records.acceptance);
  if (edits.acceptance) {
    acceptance = signRecord(domain, 'OrderAcceptance', { ...acceptance.message, ...edits.acceptance } as typeof acceptance.message, w.keys.buyer);
    out.records.acceptance = signedToWire('OrderAcceptance', acceptance);
  }
  let receipt = parseSigned('ReleaseReceipt', bundle.records.releaseReceipt);
  if (edits.acceptance || edits.receipt) {
    const message = { ...receipt.message, acceptanceHash: digestOf(domain, 'OrderAcceptance', acceptance.message), ...edits.receipt } as typeof receipt.message;
    receipt = signRecord(domain, 'ReleaseReceipt', message, w.keys.release);
    out.records.releaseReceipt = signedToWire('ReleaseReceipt', receipt);
  }
  const result = parseSigned('VerificationResult', bundle.records.result);
  if (edits.acceptance || edits.receipt || edits.result) {
    const message = { ...result.message, releaseReceiptHash: digestOf(domain, 'ReleaseReceipt', receipt.message), ...edits.result } as typeof result.message;
    out.records.result = signedToWire('VerificationResult', signRecord(domain, 'VerificationResult', message, w.keys.beta));
  }
  return out;
}

const quoteExpiryOf = (bundle: WireAuditBundle) => parseSigned('QuoteEnvelope', bundle.records.beta).message.quoteExpiry;

/** Mines a block at `timestamp`, so the chain's latest block is there when the relayer sends. */
async function mineBlockAt(timestamp: bigint) {
  const testClient = createTestClient({ mode: 'anvil', transport: http(chain.rpcUrl) });
  await testClient.setNextBlockTimestamp({ timestamp });
  await testClient.mine({ blocks: 1 });
}

const submit = (bundle: WireAuditBundle) =>
  settle({ rpcUrl: chain.rpcUrl, manifest: chain.manifest!, vaultAbi, account: localDevAccount(31337), bundle });

async function assertReverts(bundle: WireAuditBundle, errorName: string) {
  await chain.alignBlockTime(w.clock);
  await assert.rejects(createPublicClient({ transport: http(chain.rpcUrl) }).simulateContract({
    address: chain.manifest!.settlementVault, abi: vaultAbi, functionName: 'settleOrder', args: [envelopeOf(bundle)],
  }), (err: unknown) => {
    const revert = err instanceof BaseError ? err.walk((e) => e instanceof ContractFunctionRevertedError) : null;
    assert.ok(revert instanceof ContractFunctionRevertedError, 'missing contract revert');
    assert.equal(revert.data?.errorName, errorName);
    return true;
  });
}

test('T5a: a result signed with invoicedFee 4500000 against an agreed 4000000 reverts FeeMismatch', async () => {
  await assertReverts(resign(await betaWon(), { result: { invoicedFee: 4_500_000n } }), 'FeeMismatch');
});

test('T5b: a result naming the unselected provider\'s payout address, then an outside address, reverts RecipientMismatch both times', async () => {
  const bundle = await betaWon();
  await assertReverts(resign(bundle, { result: { payoutRecipient: w.pinned.providers.alpha.payout } }), 'RecipientMismatch');
  await assertReverts(resign(bundle, { result: { payoutRecipient: privateKeyToAddress(generatePrivateKey()) } }), 'RecipientMismatch');
});

test('T5c: beta\'s genuine result from settled order A placed in order B\'s envelope reverts OrderBindingMismatch', async () => {
  const a = await betaWon();
  await chain.alignBlockTime(w.clock);
  await submit(a);
  const b = await betaWon();
  await assertReverts({ ...b, records: { ...b.records, result: a.records.result } }, 'OrderBindingMismatch');
});

test('T5d-ii: a receipt with authorizedAt after quoteExpiry, then an acceptance with acceptedAt after quoteExpiry, each revert QuoteExpired', async () => {
  const bundle = await betaWon();
  const late = quoteExpiryOf(bundle) + 1n;
  const completedAt = late + 1n;
  // The relayer sends a result only once the chain's latest block has reached its completedAt.
  await mineBlockAt(completedAt);
  await assertReverts(resign(bundle, { receipt: { authorizedAt: late, releasedAt: late }, result: { completedAt } }), 'QuoteExpired');
  await assertReverts(resign(bundle, { acceptance: { acceptedAt: late } }), 'QuoteExpired');
});

test('T6: resubmitting a settled envelope reverts OrderAlreadySettled and beta is paid 4000000 once', async () => {
  const bundle = await betaWon();
  const payout = w.pinned.providers.beta.payout;
  const before = await chain.balanceOf(payout);
  await chain.alignBlockTime(w.clock);
  await submit(bundle);
  await assertReverts(bundle, 'OrderAlreadySettled');
  assert.equal((await chain.balanceOf(payout)) - before, 4_000_000n);
});

test('T10a: two competing acceptances on an order both quotes comply with: one reservation, one 409, one provider holds fields, one payment settles', async () => {
  setQuotePolicy(w.providerDb.alpha, { fee: '3000000', requiredFields: ALLOWED, quoteTtlSeconds: 600 });
  try {
    const o = await w.freshOrder();
    const quotes = [o.qa.quote, o.qb.quote];
    const sides = (['alpha', 'beta'] as const).map((name) => {
      const q = name === 'alpha' ? o.qa : o.qb;
      const acceptance = w.accept(o.mandate, q.quote, quotes);
      const request = w.requestFor(acceptance, ALLOWED, q.opening.quoteFieldsSalt);
      return { name, acceptance, request, body: w.releaseBody({ mandate: o.mandate, quotes, acceptance, request, names: ALLOWED, quoteFieldsSalt: q.opening.quoteFieldsSalt }) };
    });
    const before = w.counts();
    const responses = await Promise.all(sides.map((s) => w.call(`${w.urls.vault}/release`, 'POST', s.body)));
    assert.deepEqual(responses.map((r) => r.status).sort(), [200, 409]);
    const lost = responses.find((r) => r.status === 409)!;
    assert.equal(JSON.parse(lost.text).code, 'ORDER_RESERVED');
    const after = w.counts();
    assert.equal(after.reservations - before.reservations, 1);
    assert.equal(after.outbound - before.outbound, 1);
    assert.deepEqual([after.alphaDeliveries - before.alphaDeliveries, after.betaDeliveries - before.betaDeliveries].sort(), [0, 1]);

    const i = responses.findIndex((r) => r.status === 200);
    const won = sides[i]!;
    const lostSide = sides[1 - i]!;
    const { receipt, ack } = JSON.parse(responses[i]!.text) as { receipt: WireAuditBundle['records']['releaseReceipt']; ack: WireAuditBundle['records']['deliveryAck'] };
    const verified = await w.call(`${w.urls[won.name]}/verify`, 'POST', { receipt });
    assert.equal(verified.status, 200, verified.text);
    const checked = JSON.parse(verified.text) as { result: WireAuditBundle['records']['result']; opening: WireAuditBundle['openings']['result'] };
    const stored = readOrder(w.vaultDb, o.orderId);
    assert.ok(stored, 'stored mandate missing');
    const records = {
      mandate: signedToWire('Mandate', o.mandate),
      alpha: signedToWire('QuoteEnvelope', o.qa.quote),
      beta: signedToWire('QuoteEnvelope', o.qb.quote),
      acceptance: signedToWire('OrderAcceptance', won.acceptance),
      releaseRequest: signedToWire('ReleaseRequest', won.request),
      deliveryAck: ack, releaseReceipt: receipt, result: checked.result,
    };
    const bundle: WireAuditBundle = {
      records, domain: { ...w.domain }, decisionRationale: '',
      openings: {
        mandate: { allowedNames: [...stored.allowedFields], mandatePolicySalt: stored.mandatePolicySalt },
        alpha: { requiredNames: o.qa.opening.requiredFields, quoteFieldsSalt: o.qa.opening.quoteFieldsSalt },
        beta: { requiredNames: o.qb.opening.requiredFields, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt },
        result: checked.opening,
      },
    };

    const payout = (name: 'alpha' | 'beta') => w.pinned.providers[name].payout;
    const paidBefore = { won: await chain.balanceOf(payout(won.name)), lost: await chain.balanceOf(payout(lostSide.name)) };
    await chain.alignBlockTime(w.clock);
    await submit(bundle);
    const fee = won.acceptance.message.agreedFee;
    assert.equal((await chain.balanceOf(payout(won.name))) - paidBefore.won, fee);
    assert.equal((await chain.balanceOf(payout(lostSide.name))) - paidBefore.lost, 0n);
  } finally {
    setQuotePolicy(w.providerDb.alpha, { fee: '2000000', requiredFields: ['vendor_id', 'payee_account_ref', 'customer_name'], quoteTtlSeconds: 600 });
  }
});

test('T5e: a valid envelope submitted one second after mandate expiry reverts MandateExpired', async () => {
  const bundle = await betaWon();
  const expiry = parseSigned('Mandate', bundle.records.mandate).message.expiry;
  await mineBlockAt(expiry + 1n);
  await assert.rejects(submit(bundle), (err: unknown) => {
    const revert = err instanceof BaseError ? err.walk((e) => e instanceof ContractFunctionRevertedError) : null;
    assert.ok(revert instanceof ContractFunctionRevertedError, 'missing contract revert');
    assert.equal(revert.data?.errorName, 'MandateExpired');
    return true;
  });
});
