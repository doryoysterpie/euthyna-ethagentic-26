import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { invoiceFields, MATCH } from '@euthyna/shared';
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
