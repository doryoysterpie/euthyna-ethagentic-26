import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { deliveryId, invoiceFields } from '@euthyna/shared';
import { generatePrivateKey } from 'viem/accounts';
import { setQuotePolicy } from '../src/provider/service.ts';
import { allLeaves } from '../src/records/leaves.ts';
import { digestOf, parseSigned, signedToWire, signRecord } from '../src/records/wire.ts';
import { readOrder } from '../src/vault/orders.ts';
import { ALLOWED, startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
before(async () => {
  w = await startWorld();
});
after(() => w.close());

/** A /deliver payload as the release service builds it, for an order whose acceptance selects `winner`. */
async function deliveryFor(winner: 'alpha' | 'beta') {
  const o = await w.freshOrder();
  const q = winner === 'alpha' ? o.qa : o.qb;
  const acceptance = w.accept(o.mandate, q.quote, [o.qa.quote, o.qb.quote]);
  const request = w.requestFor(acceptance, ALLOWED, q.opening.quoteFieldsSalt);
  const order = readOrder(w.vaultDb, o.orderId)!;
  const payload = {
    mandate: signedToWire('Mandate', o.mandate),
    acceptance: signedToWire('OrderAcceptance', acceptance),
    releaseRequest: signedToWire('ReleaseRequest', request),
    deliveryId: deliveryId(o.orderId, digestOf(w.domain, 'ReleaseRequest', request.message)),
    leaves: allLeaves(order.orderId, order.invoice, order.salts),
    fields: ALLOWED.map((name) => ({
      index: invoiceFields.indexOf(name),
      name,
      value: order.invoice[name],
      fieldValueSalt: order.salts[name],
    })),
  };
  return { o, order, payload };
}

const deliveries = (name: 'alpha' | 'beta') =>
  Number((w.providerDb[name].prepare('SELECT COUNT(*) AS n FROM deliveries').get() as { n: number }).n);

test('an identical /deliver twice stores one delivery and returns the same acknowledgement', async () => {
  const { payload } = await deliveryFor('beta');
  const before = deliveries('beta');
  const a = await w.call(`${w.urls.beta}/deliver`, 'POST', payload);
  const b = await w.call(`${w.urls.beta}/deliver`, 'POST', payload);
  assert.equal(a.status, 200, a.text);
  assert.equal(b.text, a.text);
  assert.equal(deliveries('beta') - before, 1);
});

test('a value that does not reproduce its leaf is refused and nothing is stored', async () => {
  const { payload } = await deliveryFor('beta');
  const before = deliveries('beta');
  const forged = { ...payload, fields: payload.fields.map((f) => (f.name === 'payee_account_ref' ? { ...f, value: 'INST999-TR00000-ACCT0000000' } : f)) };
  const res = await w.call(`${w.urls.beta}/deliver`, 'POST', forged);
  assert.equal(res.status, 403);
  assert.equal(JSON.parse(res.text).code, 'LEAF_MISMATCH');
  assert.equal(deliveries('beta'), before);
});

test('leaves that do not reproduce the signed root are refused and nothing is stored', async () => {
  const { payload } = await deliveryFor('beta');
  const before = deliveries('beta');
  const leaves = [...payload.leaves];
  leaves[0] = `0x${'11'.repeat(32)}`;
  const res = await w.call(`${w.urls.beta}/deliver`, 'POST', { ...payload, leaves });
  assert.equal(JSON.parse(res.text).code, 'ROOT_MISMATCH');
  assert.equal(deliveries('beta'), before);
});

test('a delivery for another provider\'s quote is refused and nothing is stored', async () => {
  const { payload } = await deliveryFor('beta');
  const before = deliveries('alpha');
  const res = await w.call(`${w.urls.alpha}/deliver`, 'POST', payload);
  assert.equal(JSON.parse(res.text).code, 'NOT_OUR_QUOTE');
  assert.equal(deliveries('alpha'), before);
});

test('a mandate not signed by the pinned bank key gets no quote and no delivery', async () => {
  const { o, payload } = await deliveryFor('beta');
  const rogue = signRecord(w.domain, 'Mandate', o.mandate.message, generatePrivateKey());
  const quote = await w.call(`${w.urls.beta}/quote`, 'POST', { mandate: signedToWire('Mandate', rogue) });
  assert.equal(quote.status, 401);
  const before = deliveries('beta');
  const res = await w.call(`${w.urls.beta}/deliver`, 'POST', { ...payload, mandate: signedToWire('Mandate', rogue) });
  assert.equal(res.status, 401);
  assert.equal(deliveries('beta'), before);
});

test('the quote policy changes at runtime with no restart', async () => {
  const { orderId } = w.newOrder();
  const { wire } = await w.fetchMandate(orderId);
  setQuotePolicy(w.providerDb.beta, { fee: '6500000', requiredFields: ALLOWED, quoteTtlSeconds: 600 });
  try {
    assert.equal((await w.quoteFrom('beta', wire)).quote.message.fee, 6_500_000n);
  } finally {
    setQuotePolicy(w.providerDb.beta, { fee: '4000000', requiredFields: ALLOWED, quoteTtlSeconds: 600 });
  }
  assert.equal((await w.quoteFrom('beta', wire)).quote.message.fee, 4_000_000n);
});

test('a receipt not signed by the release authority gets no result', async () => {
  const o = await w.freshOrder();
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  const released = await w.call(`${w.urls.vault}/release`, 'POST', w.releaseBody({
    mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt,
  }));
  const receipt = parseSigned('ReleaseReceipt', JSON.parse(released.text).receipt);
  const forged = signRecord(w.domain, 'ReleaseReceipt', receipt.message, generatePrivateKey());
  const res = await w.call(`${w.urls.beta}/verify`, 'POST', { receipt: signedToWire('ReleaseReceipt', forged) });
  assert.equal(res.status, 401);
});
