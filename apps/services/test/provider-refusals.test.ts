import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { deliveryId, invoiceFields, type FieldName } from '@euthyna/shared';
import { setQuotePolicy } from '../src/provider/service.ts';
import { checkCount } from '../src/provider/store.ts';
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

const stored = (name: 'alpha' | 'beta') => ({
  deliveries: Number((w.providerDb[name].prepare('SELECT COUNT(*) AS n FROM deliveries').get() as { n: number }).n),
  results: Number((w.providerDb[name].prepare('SELECT COUNT(*) AS n FROM results').get() as { n: number }).n),
  checks: checkCount(w.providerDb[name]),
});

/** A /deliver payload for beta in which the request commits to `requested` and the fields released are `released`. */
async function deliveryWith(requested: FieldName[], released: FieldName[]) {
  const o = await w.freshOrder();
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  const request = w.requestFor(acceptance, requested, o.qb.opening.quoteFieldsSalt);
  const order = readOrder(w.vaultDb, o.orderId)!;
  return {
    mandate: signedToWire('Mandate', o.mandate),
    acceptance: signedToWire('OrderAcceptance', acceptance),
    releaseRequest: signedToWire('ReleaseRequest', request),
    deliveryId: deliveryId(o.orderId, digestOf(w.domain, 'ReleaseRequest', request.message)),
    leaves: allLeaves(order.orderId, order.invoice, order.salts),
    fields: released.map((name) => ({ index: invoiceFields.indexOf(name), name, value: order.invoice[name], fieldValueSalt: order.salts[name] })),
  };
}

async function assertDeliverRefused(payload: unknown, code: string) {
  const before = stored('beta');
  const res = await w.call(`${w.urls.beta}/deliver`, 'POST', payload);
  assert.equal(res.status, 403, res.text);
  assert.equal(JSON.parse(res.text).code, code);
  assert.deepEqual(stored('beta'), before, 'a refused delivery stored something');
}

test('FIELD_SET_MISMATCH on /deliver: a released field set of the same size that is not the quote\'s field set', async () => {
  // Beta quotes for vendor_id, payee_account_ref and customer_name; the request and the release
  // name vendor_id, payee_account_ref and vendor_name: three fields, but not the quote's three.
  setQuotePolicy(w.providerDb.beta, { fee: '4000000', requiredFields: [...ALLOWED, 'customer_name'], quoteTtlSeconds: 600 });
  try {
    const other: FieldName[] = [...ALLOWED, 'vendor_name'];
    await assertDeliverRefused(await deliveryWith(other, other), 'FIELD_SET_MISMATCH');
  } finally {
    setQuotePolicy(w.providerDb.beta, { fee: '4000000', requiredFields: ALLOWED, quoteTtlSeconds: 600 });
  }
});

test('FIELD_SET_MISMATCH on /deliver: duplicate released names whose commitment matches but whose count differs', async () => {
  await assertDeliverRefused(await deliveryWith(ALLOWED, ['vendor_id', 'payee_account_ref', 'vendor_id']), 'FIELD_SET_MISMATCH');
});

/** A validly released order won by beta, and its receipt. */
async function releasedToBeta() {
  const o = await w.freshOrder();
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  const res = await w.call(`${w.urls.vault}/release`, 'POST', w.releaseBody({
    mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt,
  }));
  assert.equal(res.status, 200, res.text);
  return parseSigned('ReleaseReceipt', JSON.parse(res.text).receipt);
}

async function assertVerifyRefused(receipt: ReturnType<typeof parseSigned<'ReleaseReceipt'>>, status: number, code: string) {
  const before = stored('beta');
  const res = await w.call(`${w.urls.beta}/verify`, 'POST', { receipt: signedToWire('ReleaseReceipt', receipt) });
  assert.equal(res.status, status, res.text);
  assert.equal(JSON.parse(res.text).code, code);
  assert.deepEqual(stored('beta'), before, 'a refused /verify ran a check or stored a result');
}

test('404 NO_DELIVERY on /verify: a validly signed receipt for a delivery the provider does not hold', async () => {
  const receipt = await releasedToBeta();
  const unknown = signRecord(w.domain, 'ReleaseReceipt', { ...receipt.message, deliveryId: `0x${'cd'.repeat(32)}` }, w.keys.release);
  await assertVerifyRefused(unknown, 404, 'NO_DELIVERY');
});

test('403 BINDING_MISMATCH on /verify: a validly signed receipt naming another acknowledgement', async () => {
  const receipt = await releasedToBeta();
  const other = signRecord(w.domain, 'ReleaseReceipt', { ...receipt.message, deliveryAckHash: `0x${'ef'.repeat(32)}` }, w.keys.release);
  await assertVerifyRefused(other, 403, 'BINDING_MISMATCH');
});
