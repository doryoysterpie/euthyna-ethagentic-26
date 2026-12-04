// The bank records nothing that the repository verifier (packages/verifier/src/local.ts) would
// reject. For each check the verifier makes on records the bank reserves or records against, a
// request that fails it is refused through the real HTTP route with its exact status and code,
// no change to any column of any row of any store, and no request sent to a provider.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { parseSigned, signedToWire, signRecord, type Signed } from '../src/records/wire.ts';
import type { RecordName } from '@euthyna/shared';
import { ALLOWED, startWorld, storeChange } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
type Order = Awaited<ReturnType<World['freshOrder']>>;
let w: World;
before(async () => {
  w = await startWorld();
});
after(() => w.close());

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const V = (path: string) => `${w.urls.vault}${path}`;

/** The same signature with s replaced by n - s and v flipped: it recovers the same signer, with a high s. */
function highS<T extends RecordName>(signed: Signed<T>): Signed<T> {
  const sig = signed.signature;
  const s = N - BigInt(`0x${sig.slice(66, 130)}`);
  const v = Number.parseInt(sig.slice(130), 16) === 27 ? '1c' : '1b';
  return { ...signed, signature: `${sig.slice(0, 66)}${s.toString(16).padStart(64, '0')}${v}` as Hex };
}

/** The same signature with v written as 0 or 1 instead of 27 or 28. */
function lowV<T extends RecordName>(signed: Signed<T>): Signed<T> {
  const v = Number.parseInt(signed.signature.slice(130), 16) - 27;
  return { ...signed, signature: `${signed.signature.slice(0, 130)}0${v}` as Hex };
}

function body(o: Order, p: { quotes?: Signed<'QuoteEnvelope'>[]; considered?: Signed<'QuoteEnvelope'>[]; winner?: Signed<'QuoteEnvelope'>; mandate?: Signed<'Mandate'>; acceptance?: (a: Signed<'OrderAcceptance'>) => Signed<'OrderAcceptance'> } = {}) {
  const winner = p.winner ?? o.qb.quote;
  const quotes = p.quotes ?? [o.qa.quote, winner];
  const accepted = w.accept(o.mandate, winner, p.considered ?? quotes);
  const acceptance = p.acceptance?.(accepted) ?? accepted;
  const request = w.requestFor(accepted, ALLOWED, o.qb.opening.quoteFieldsSalt);
  return w.releaseBody({ mandate: p.mandate ?? o.mandate, quotes, acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt });
}

async function assertRefused(url: string, payload: unknown, status: number, code: string) {
  const before = w.snapshot();
  const sent = w.transported.length;
  const r = await w.call(url, 'POST', payload);
  assert.deepEqual({ status: r.status, body: JSON.parse(r.text) }, { status, body: { code } });
  assert.deepEqual(storeChange(before, w.snapshot()), {}, 'storage changed');
  assert.equal(w.transported.length, sent, 'a request left the release service');
}

test('consideredQuotesRoot: the losing quote dropped from the submitted quotes -> 403 BINDING_MISMATCH', async () => {
  const o = await w.freshOrder();
  await assertRefused(V('/release'), body(o, { quotes: [o.qb.quote], considered: [o.qa.quote, o.qb.quote] }), 403, 'BINDING_MISMATCH');
});

test('consideredQuotesRoot: both pinned quotes submitted, the acceptance committed to the winner alone -> 403 BINDING_MISMATCH', async () => {
  const o = await w.freshOrder();
  await assertRefused(V('/release'), body(o, { considered: [o.qb.quote] }), 403, 'BINDING_MISMATCH');
});

test('the quote set: two quotes from beta and none from alpha, root consistent -> 403 BINDING_MISMATCH', async () => {
  const o = await w.freshOrder();
  const again = await w.quoteFrom('beta', signedToWire('Mandate', o.mandate));
  await assertRefused(V('/release'), body(o, { quotes: [again.quote, o.qb.quote] }), 403, 'BINDING_MISMATCH');
});

test('the quote set: a third quote from a signer that is not a pinned provider, root consistent -> 403 BINDING_MISMATCH', async () => {
  const o = await w.freshOrder();
  const key = generatePrivateKey();
  const third = signRecord(w.domain, 'QuoteEnvelope', { ...o.qa.quote.message, providerSigner: privateKeyToAddress(key) }, key);
  await assertRefused(V('/release'), body(o, { quotes: [o.qa.quote, o.qb.quote, third] }), 403, 'BINDING_MISMATCH');
});

for (const [name, change] of [['a high s', highS], ['v written as 0 or 1', lowV]] as const) {
  test(`a signature with ${name} on the mandate, the acceptance or a quote -> 401 BAD_SIGNATURE`, async () => {
    const o = await w.freshOrder();
    await assertRefused(V('/release'), body(o, { mandate: change(o.mandate) }), 401, 'BAD_SIGNATURE');
    await assertRefused(V('/release'), body(o, { acceptance: (a) => change(a) }), 401, 'BAD_SIGNATURE');
    await assertRefused(V('/release'), body(o, { quotes: [change(o.qa.quote), o.qb.quote] }), 401, 'BAD_SIGNATURE');
  });
}

/** A released and verified order, and a function that re-signs its result as beta with `change`. */
async function verified() {
  const o = await w.freshOrder();
  const r = await w.call(V('/release'), 'POST', body(o));
  assert.equal(r.status, 200, r.text);
  const receipt = parseSigned('ReleaseReceipt', JSON.parse(r.text).receipt).message;
  const v = await w.call(`${w.urls.beta}/verify`, 'POST', { receipt: JSON.parse(r.text).receipt });
  assert.equal(v.status, 200, v.text);
  const { result, opening } = JSON.parse(v.text) as { result: unknown; opening: unknown };
  const message = parseSigned('VerificationResult', result).message;
  const resign = (change: Partial<typeof message>) => ({
    result: signedToWire('VerificationResult', signRecord(w.domain, 'VerificationResult', { ...message, ...change }, w.keys.beta)),
    opening,
  });
  return { o, receipt, message, resign, honest: { result, opening } };
}

test('/result: an invoiced fee other than the accepted fee, above or below -> 403 FEE_MISMATCH, no status', async () => {
  const { o, message, resign } = await verified();
  for (const fee of [message.invoicedFee + 1n, message.invoicedFee - 1n]) {
    await assertRefused(V(`/orders/${o.orderId}/result`), resign({ invoicedFee: fee }), 403, 'FEE_MISMATCH');
  }
});

test('/result: completedAt one second before the receipt\'s releasedAt -> 403 TIMESTAMP_ORDER, no status; equal to it is recorded', async () => {
  const { o, receipt, resign } = await verified();
  await assertRefused(V(`/orders/${o.orderId}/result`), resign({ completedAt: receipt.releasedAt - 1n }), 403, 'TIMESTAMP_ORDER');
  const ok = await w.call(V(`/orders/${o.orderId}/result`), 'POST', resign({ completedAt: receipt.releasedAt }));
  assert.equal(ok.status, 200, ok.text);
});

test('/result for a reservation carried over from a store written before schema versions, with no agreed fee -> 409 AGREED_FEE_UNKNOWN, no status', async () => {
  const { o, honest } = await verified();
  w.vaultDb.prepare('UPDATE reservations SET agreed_fee = NULL WHERE order_id = ?').run(o.orderId);
  await assertRefused(V(`/orders/${o.orderId}/result`), honest, 409, 'AGREED_FEE_UNKNOWN');
});

test('control: the honest release and result are accepted', async () => {
  const { o, honest } = await verified();
  const ok = await w.call(V(`/orders/${o.orderId}/result`), 'POST', honest);
  assert.equal(ok.status, 200, ok.text);
});
