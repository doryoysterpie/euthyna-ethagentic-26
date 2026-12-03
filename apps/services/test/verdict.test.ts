import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { MISMATCH } from '@euthyna/shared';
import { createOrder, parseBankPolicy, parseInvoice } from '../src/vault/orders.ts';
import { parseSigned } from '../src/records/wire.ts';
import { ALLOWED, fixture, startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
before(async () => {
  w = await startWorld();
});
after(() => w.close());

/** Releases a fresh order for `invoice` to beta and runs /verify; returns the order id and the verify response. */
async function releaseAndVerify(invoice: unknown) {
  const { orderId } = createOrder(
    { db: w.vaultDb, clock: w.clock, domain: w.domain, buyerAgent: w.pinned.buyerAgent, bankKey: w.keys.bank },
    parseBankPolicy({ allowedFields: ALLOWED, maxFee: '5000000', mandateTtlSeconds: 3600 }),
    parseInvoice(invoice),
  );
  const { mandate, wire } = await w.fetchMandate(orderId);
  const qa = await w.quoteFrom('alpha', wire);
  const qb = await w.quoteFrom('beta', wire);
  const acceptance = w.accept(mandate, qb.quote, [qa.quote, qb.quote]);
  const request = w.requestFor(acceptance, ALLOWED, qb.opening.quoteFieldsSalt);
  const released = await w.call(`${w.urls.vault}/release`, 'POST', w.releaseBody({
    mandate, quotes: [qa.quote, qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: qb.opening.quoteFieldsSalt,
  }));
  assert.equal(released.status, 200, released.text);
  const verified = await w.call(`${w.urls.beta}/verify`, 'POST', { receipt: JSON.parse(released.text).receipt });
  assert.equal(verified.status, 200, verified.text);
  return { orderId, verified: JSON.parse(verified.text) as { result: unknown; opening: { verdictCode: number; resultOutcomeSalt: string } } };
}

test('a payee account not in the provider directory: /release, /verify and the result route give MISMATCH and HOLD_FOR_MANUAL_CALLBACK', async () => {
  const { orderId, verified } = await releaseAndVerify({ ...fixture.invoice, payee_account_ref: 'INST003-TR20491-ACCT0000666' });
  assert.equal(verified.opening.verdictCode, MISMATCH);
  assert.equal(parseSigned('VerificationResult', verified.result).message.checkCompleted, true);

  const recorded = await w.call(`${w.urls.vault}/orders/${orderId}/result`, 'POST', verified);
  assert.equal(recorded.status, 200, recorded.text);
  assert.equal(JSON.parse(recorded.text).status, 'HOLD_FOR_MANUAL_CALLBACK');
  const status = await w.call(`${w.urls.vault}/orders/${orderId}/status`, 'GET');
  assert.equal(JSON.parse(status.text).status, 'HOLD_FOR_MANUAL_CALLBACK');
});

test('the result route accepts only a number as verdictCode: a boolean or a string is 400 MALFORMED_REQUEST and records nothing', async () => {
  const { orderId, verified } = await releaseAndVerify(fixture.invoice);
  for (const verdictCode of [true, '1', String(verified.opening.verdictCode)]) {
    const res = await w.call(`${w.urls.vault}/orders/${orderId}/result`, 'POST', { ...verified, opening: { ...verified.opening, verdictCode } });
    assert.equal(res.status, 400, `${JSON.stringify(verdictCode)}: ${res.text}`);
    assert.equal(JSON.parse(res.text).code, 'MALFORMED_REQUEST');
  }
  const status = await w.call(`${w.urls.vault}/orders/${orderId}/status`, 'GET');
  assert.equal(status.status, 404, 'no status was recorded');
});
