import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { invoiceFields, MATCH, MISMATCH } from '@euthyna/shared';
import type { Hex } from 'viem';
import { runOrder, type BuyerDeps } from '../src/buyer/flow.ts';
import { migrateBuyerStore } from '../src/buyer/release-store.ts';
import { findLeaks, invoiceValueNeedles, saltNeedles } from '../src/chain/leak.ts';
import { setQuotePolicy } from '../src/provider/service.ts';
import { openStore } from '../src/store.ts';
import { parseInvoice, readOrder } from '../src/vault/orders.ts';
import { ALLOWED, scenarioInvoice, startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
let deps: BuyerDeps;
before(async () => {
  w = await startWorld();
  deps = {
    domain: w.domain,
    clock: w.clock,
    pinned: w.pinned,
    buyerKey: w.keys.buyer,
    vaultUrl: w.urls.vault,
    providerUrls: { alpha: w.urls.alpha, beta: w.urls.beta },
    store: openStore(':memory:'),
  };
  migrateBuyerStore(deps.store);
});
after(() => w.close());

const policy = (fee: string, requiredFields: readonly string[]) => ({ fee, requiredFields, quoteTtlSeconds: 600 });

test('Order #1: alpha asks for nine fields, beta wins at 4000000, MATCH, bundle holds no value or value salt', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('2000000', [...invoiceFields]));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const { orderId } = w.newOrder(scenarioInvoice);
  const out = await runOrder(deps, orderId as Hex);
  assert.equal(out.outcome, 'SETTLEABLE');
  if (out.outcome !== 'SETTLEABLE') return;
  assert.equal(out.winner, 'beta');
  assert.equal(out.bankStatus, 'CHECK_MATCHED');
  assert.equal(out.bundle.records.acceptance.message.agreedFee, '4000000');
  assert.equal(out.bundle.records.acceptance.message.payoutRecipient, w.pinned.providers.beta.payout);
  assert.equal(out.bundle.openings.result.verdictCode, MATCH);
  assert.deepEqual(Object.keys(out.bundle.records).sort(), [
    'acceptance', 'alpha', 'beta', 'deliveryAck', 'mandate', 'releaseReceipt', 'releaseRequest', 'result',
  ]);

  const text = JSON.stringify(out.bundle);
  const order = readOrder(w.vaultDb, orderId);
  assert.ok(order);
  assert.deepEqual(findLeaks(text, [...invoiceValueNeedles(parseInvoice(scenarioInvoice)), ...saltNeedles(order.salts)]), []);
  // The metadata salts are opened on purpose.
  assert.ok(text.includes(out.bundle.openings.mandate.mandatePolicySalt));
  assert.ok(text.includes(out.bundle.openings.result.resultOutcomeSalt));
});

test('Order #4: both comply, alpha wins at 3000000', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const { orderId } = w.newOrder();
  const out = await runOrder(deps, orderId as Hex);
  assert.equal(out.outcome, 'SETTLEABLE');
  if (out.outcome !== 'SETTLEABLE') return;
  assert.equal(out.winner, 'alpha');
  assert.equal(out.bundle.records.acceptance.message.agreedFee, '3000000');
  assert.equal(out.bundle.records.acceptance.message.payoutRecipient, w.pinned.providers.alpha.payout);
});

test('no compliant quote: no release is attempted and nothing is delivered', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('2000000', [...invoiceFields]));
  setQuotePolicy(w.providerDb.beta, policy('6500000', ALLOWED));
  const { orderId } = w.newOrder();
  const before = w.counts();
  const out = await runOrder(deps, orderId as Hex);
  assert.equal(out.outcome, 'NO_ELIGIBLE_PROVIDER');
  assert.deepEqual(w.counts(), before);
});

test('Order #2: a first request for customer_name is refused with no effect, the second request on the same order settles to beta', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('2000000', [...invoiceFields]));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const { orderId } = w.newOrder();
  const before = w.counts();
  const out = await runOrder(deps, orderId as Hex, { firstRequestFields: ['vendor_id', 'customer_name'] });
  assert.equal(out.outcome, 'SETTLEABLE');
  if (out.outcome !== 'SETTLEABLE') return;
  assert.deepEqual({ status: out.refusal?.status, code: out.refusal?.code }, { status: 403, code: 'FIELD_NOT_PERMITTED' });
  assert.equal(out.refusal?.outboundAfter, out.refusal?.outboundBefore, 'the refused request sent nothing');
  assert.equal(out.winner, 'beta');
  assert.equal(out.bundle.records.acceptance.message.agreedFee, '4000000');
  const after = w.counts();
  assert.equal(after.reservations - before.reservations, 1, 'one reservation, made by the second request');
  assert.equal(after.betaDeliveries - before.betaDeliveries, 1);
  assert.equal(after.alphaDeliveries, before.alphaDeliveries);
});

test('Order #5: a substituted payee account gives a signed MISMATCH, the fee is still settleable, the bank holds', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('2000000', [...invoiceFields]));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const { orderId } = w.newOrder({ ...scenarioInvoice, payee_account_ref: 'INST003-TR20491-ACCT0000666' });
  const out = await runOrder(deps, orderId as Hex);
  assert.equal(out.outcome, 'SETTLEABLE');
  if (out.outcome !== 'SETTLEABLE') return;
  assert.equal(out.winner, 'beta');
  assert.equal(out.bundle.openings.result.verdictCode, MISMATCH);
  assert.equal(out.bundle.records.result.message.checkCompleted, true);
  assert.equal(out.bundle.records.result.message.invoicedFee, '4000000');
  assert.equal(out.bankStatus, 'HOLD_FOR_MANUAL_CALLBACK');
});

test('kept responses: nothing the buyer received carries a field value or a value salt', async () => {
  setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED));
  const { orderId } = w.newOrder(scenarioInvoice);
  const out = await runOrder(deps, orderId as Hex, { keepResponses: true });
  assert.ok((out.responses?.length ?? 0) >= 6);
  const order = readOrder(w.vaultDb, orderId);
  assert.ok(order);
  assert.deepEqual(findLeaks(out.responses!.join('\n'), [...invoiceValueNeedles(parseInvoice(scenarioInvoice)), ...saltNeedles(order.salts)]), []);
});

test('a halted order measures the outbound count across quote collection', async (t) => {
  setQuotePolicy(w.providerDb.alpha, policy('6500000', ALLOWED));
  setQuotePolicy(w.providerDb.beta, policy('6500000', ALLOWED));
  const { orderId } = w.newOrder();
  const fetchAnswer = globalThis.fetch;
  let quoted = false;
  t.mock.method(globalThis, 'fetch', (input: string, init?: RequestInit) => {
    if (input.endsWith('/ops/outbound-count')) return Promise.resolve(Response.json({ count: quoted ? 11 : 10 }));
    if (input.endsWith('/quote')) quoted = true;
    return fetchAnswer(input, init);
  });
  const out = await runOrder(deps, orderId as Hex, { keepResponses: true });
  assert.equal(out.outcome, 'NO_ELIGIBLE_PROVIDER');
  assert.equal(out.outboundBefore, 10, 'counter before quotes');
  assert.equal(out.outboundAfter, 11, 'counter after quotes');
});
