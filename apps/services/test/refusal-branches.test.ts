// Each refusal branch with one signed field or one prerequisite varied per case, asserting the exact
// HTTP status, the exact error body and that no state changed: check c's order and mandate
// bindings on /release; an acknowledgement for another request or order; /deliver's signed-request
// field commitment; /verify's order, field and acknowledgement bindings; and the five refusals of
// POST /orders/{orderId}/result.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { deliveryId as deliveryIdOf, invoiceFields, type DeliveryAck, type ReleaseReceipt, type VerificationResult } from '@euthyna/shared';
import type { Hex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { checkCount } from '../src/provider/store.ts';
import { handleDeliver, handleVerify, type ProviderServiceDeps } from '../src/provider/service.ts';
import { allLeaves } from '../src/records/leaves.ts';
import { digestOf, parseSigned, signedToWire, signRecord } from '../src/records/wire.ts';
import { readOrder } from '../src/vault/orders.ts';
import { createOutboundClient } from '../src/vault/outbound.ts';
import { handleRelease } from '../src/vault/release.ts';
import { readReservation } from '../src/vault/reservations.ts';
import { handleResult } from '../src/vault/status.ts';
import { ALLOWED, startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
before(async () => {
  w = await startWorld();
});
after(() => w.close());

const OTHER = `0x${'77'.repeat(32)}` as Hex;
const res = (r: { status: number; body: string }) => ({ status: r.status, body: JSON.parse(r.body) as unknown });
const providerState = () => ({
  deliveries: Number((w.providerDb.beta.prepare('SELECT COUNT(*) AS n FROM deliveries').get() as { n: number }).n),
  results: Number((w.providerDb.beta.prepare('SELECT COUNT(*) AS n FROM results').get() as { n: number }).n),
  checks: checkCount(w.providerDb.beta),
});
const vaultState = () => ({ ...w.counts(), statuses: Number((w.vaultDb.prepare('SELECT COUNT(*) AS n FROM payables_status').get() as { n: number }).n) });
const betaDeps = (): ProviderServiceDeps => ({
  db: w.providerDb.beta, clock: w.clock, domain: w.domain, pinned: w.pinned, identity: w.pinned.providers.beta, signerKey: w.keys.beta,
});

// ---------------------------------------------------------------------------------------------
// /release check c: order and mandate bindings

test('/release check c: each order or mandate binding varied alone is refused 403 BINDING_MISMATCH with no reservation, no send and no delivery', async () => {
  const cases: Record<string, (o: Awaited<ReturnType<World['freshOrder']>>) => unknown> = {
    'acceptance for another order': (o) => {
      const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote], { orderId: OTHER });
      return { acceptance, request: w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt, { orderId: o.orderId }), quotes: [o.qa.quote, o.qb.quote] };
    },
    'request for another order': (o) => {
      const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
      return { acceptance, request: w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt, { orderId: OTHER }), quotes: [o.qa.quote, o.qb.quote] };
    },
    'acceptance naming another mandate': (o) => {
      const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote], { mandateHash: OTHER });
      return { acceptance, request: w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt), quotes: [o.qa.quote, o.qb.quote] };
    },
    'request naming another acceptance': (o) => {
      const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
      return { acceptance, request: w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt, { acceptanceHash: OTHER }), quotes: [o.qa.quote, o.qb.quote] };
    },
    'winning quote for another order': (o) => {
      const quote = signRecord(w.domain, 'QuoteEnvelope', { ...o.qb.quote.message, orderId: OTHER }, w.keys.beta);
      const acceptance = w.accept(o.mandate, quote, [o.qa.quote, quote]);
      return { acceptance, request: w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt), quotes: [o.qa.quote, quote] };
    },
    'winning quote for another mandate': (o) => {
      const quote = signRecord(w.domain, 'QuoteEnvelope', { ...o.qb.quote.message, mandateHash: OTHER }, w.keys.beta);
      const acceptance = w.accept(o.mandate, quote, [o.qa.quote, quote]);
      return { acceptance, request: w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt), quotes: [o.qa.quote, quote] };
    },
    'losing quote for another order': (o) => {
      const losing = signRecord(w.domain, 'QuoteEnvelope', { ...o.qa.quote.message, orderId: OTHER }, w.keys.alpha);
      const acceptance = w.accept(o.mandate, o.qb.quote, [losing, o.qb.quote]);
      return { acceptance, request: w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt), quotes: [losing, o.qb.quote] };
    },
    'losing quote for another mandate': (o) => {
      const losing = signRecord(w.domain, 'QuoteEnvelope', { ...o.qa.quote.message, mandateHash: OTHER }, w.keys.alpha);
      const acceptance = w.accept(o.mandate, o.qb.quote, [losing, o.qb.quote]);
      return { acceptance, request: w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt), quotes: [losing, o.qb.quote] };
    },
  };
  for (const [name, build] of Object.entries(cases)) {
    const o = await w.freshOrder();
    const parts = build(o) as { acceptance: ReturnType<World['accept']>; request: ReturnType<World['requestFor']>; quotes: Array<typeof o.qa.quote> };
    const before = vaultState();
    const r = await w.call(`${w.urls.vault}/release`, 'POST', w.releaseBody({ mandate: o.mandate, ...parts, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }));
    assert.deepEqual({ status: r.status, body: JSON.parse(r.text) }, { status: 403, body: { code: 'BINDING_MISMATCH' } }, name);
    assert.deepEqual(vaultState(), before, name);
    assert.equal(readReservation(w.vaultDb, o.orderId), undefined, name);
  }
});

test('/release check a: a losing quote signed by a key other than its provider signer is refused 401 BAD_SIGNATURE with no reservation, no send and no delivery', async () => {
  const o = await w.freshOrder();
  const losing = { ...signRecord(w.domain, 'QuoteEnvelope', o.qa.quote.message, generatePrivateKey()), message: o.qa.quote.message };
  const acceptance = w.accept(o.mandate, o.qb.quote, [losing, o.qb.quote]);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  const before = vaultState();
  const r = await w.call(`${w.urls.vault}/release`, 'POST', w.releaseBody({ mandate: o.mandate, acceptance, request, quotes: [losing, o.qb.quote], names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }));
  assert.deepEqual({ status: r.status, body: JSON.parse(r.text) }, { status: 401, body: { code: 'BAD_SIGNATURE' } });
  assert.deepEqual(vaultState(), before);
  assert.equal(readReservation(w.vaultDb, o.orderId), undefined);
});

// ---------------------------------------------------------------------------------------------
// An acknowledgement for another request or another order

test('an acknowledgement naming another release request or another order is refused 502 BAD_ACK; the row stays RESERVED with no receipt', async () => {
  for (const change of [{ releaseRequestHash: OTHER }, { orderId: OTHER }] as Partial<DeliveryAck>[]) {
    const o = await w.freshOrder();
    const quotes = [o.qa.quote, o.qb.quote];
    const acceptance = w.accept(o.mandate, o.qb.quote, quotes);
    const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
    const body = JSON.parse(JSON.stringify(w.releaseBody({ mandate: o.mandate, quotes, acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt })));
    // Beta stores the delivery; its answer is re-signed by beta with one field changed.
    const resign: typeof fetch = async (url, init) => {
      const r = await fetch(url, init);
      if (new URL(String(url)).pathname !== '/deliver') return r;
      const ack = parseSigned('DeliveryAck', await r.json());
      return Response.json(signedToWire('DeliveryAck', signRecord(w.domain, 'DeliveryAck', { ...ack.message, ...change }, w.keys.beta)));
    };
    const out = await handleRelease({ db: w.vaultDb, clock: w.clock, domain: w.domain, pinned: w.pinned, outbound: createOutboundClient(w.vaultDb, w.clock, resign), releaseKey: w.keys.release }, body);
    assert.deepEqual(res(out), { status: 502, body: { code: 'BAD_ACK' } }, JSON.stringify(change));
    const row = readReservation(w.vaultDb, o.orderId)!;
    assert.equal(row.state, 'RESERVED', JSON.stringify(change));
    assert.equal(row.receiptJson, null);
    assert.equal(row.ackJson, null);
  }
});

// ---------------------------------------------------------------------------------------------
// /deliver: the signed request's field commitment

test('/deliver: a signed request whose field commitment is not the released names is refused 403 FIELD_SET_MISMATCH and nothing is stored', async () => {
  const o = await w.freshOrder();
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt, { requestedFieldsCommit: OTHER });
  const order = readOrder(w.vaultDb, o.orderId)!;
  const before = providerState();
  const out = handleDeliver(betaDeps(), {
    mandate: signedToWire('Mandate', o.mandate),
    acceptance: signedToWire('OrderAcceptance', acceptance),
    releaseRequest: signedToWire('ReleaseRequest', request),
    deliveryId: deliveryIdOf(o.orderId, digestOf(w.domain, 'ReleaseRequest', request.message)),
    leaves: allLeaves(o.orderId, order.invoice, order.salts),
    fields: ALLOWED.map((name) => ({ index: (invoiceFields as readonly string[]).indexOf(name), name, value: order.invoice[name], fieldValueSalt: order.salts[name] })),
  });
  assert.deepEqual(res(out), { status: 403, body: { code: 'FIELD_SET_MISMATCH' } });
  assert.deepEqual(providerState(), before);
});

// ---------------------------------------------------------------------------------------------
// /verify and the result route, on an order released to beta

async function releasedToBeta() {
  const o = await w.freshOrder();
  const quotes = [o.qa.quote, o.qb.quote];
  const acceptance = w.accept(o.mandate, o.qb.quote, quotes);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  const r = await w.call(`${w.urls.vault}/release`, 'POST', w.releaseBody({ mandate: o.mandate, quotes, acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }));
  assert.equal(r.status, 200, r.text);
  return { orderId: o.orderId, receipt: parseSigned('ReleaseReceipt', JSON.parse(r.text).receipt) };
}

test('/verify: a receipt for another order, another field set or another acknowledgement is refused 403 BINDING_MISMATCH; no check runs and no result is stored', async () => {
  const { receipt } = await releasedToBeta();
  for (const change of [{ orderId: OTHER }, { releasedFieldsCommit: OTHER }, { deliveryAckHash: OTHER }] as Partial<ReleaseReceipt>[]) {
    const before = providerState();
    const forged = signedToWire('ReleaseReceipt', signRecord(w.domain, 'ReleaseReceipt', { ...receipt.message, ...change }, w.keys.release));
    assert.deepEqual(res(handleVerify(betaDeps(), { receipt: forged })), { status: 403, body: { code: 'BINDING_MISMATCH' } }, JSON.stringify(change));
    assert.deepEqual(providerState(), before, JSON.stringify(change));
  }
});

test('the result route: no receipt 404 NO_RECEIPT, another signer 401 BAD_SIGNATURE, another order or receipt 403 BINDING_MISMATCH, an incomplete check 403 CHECK_INCOMPLETE, another payout address 403 RECIPIENT_MISMATCH; none records a status', async () => {
  const { orderId, receipt } = await releasedToBeta();
  const v = await w.call(`${w.urls.beta}/verify`, 'POST', { receipt: signedToWire('ReleaseReceipt', receipt) });
  assert.equal(v.status, 200, v.text);
  const { result, opening } = JSON.parse(v.text) as { result: unknown; opening: { verdictCode: number; resultOutcomeSalt: Hex } };
  const message = parseSigned('VerificationResult', result).message;
  const resign = (change: Partial<VerificationResult>, key: Hex = w.keys.beta) => signedToWire('VerificationResult', signRecord(w.domain, 'VerificationResult', { ...message, ...change }, key));
  const submit = (raw: unknown) => res(handleResult({ db: w.vaultDb, clock: w.clock, domain: w.domain }, orderId, raw));
  const noStatus = () => w.vaultDb.prepare('SELECT status FROM payables_status WHERE order_id = ?').get(orderId) === undefined;

  // No receipt: the row as it stood before delivery.
  const saved = w.vaultDb.prepare('SELECT state, ack_json, receipt_json FROM reservations WHERE order_id = ?').get(orderId) as { state: string; ack_json: string; receipt_json: string };
  w.vaultDb.prepare("UPDATE reservations SET state = 'RESERVED', ack_json = NULL, receipt_json = NULL WHERE order_id = ?").run(orderId);
  assert.deepEqual(submit({ result, opening }), { status: 404, body: { code: 'NO_RECEIPT' } });
  w.vaultDb.prepare('UPDATE reservations SET state = ?, ack_json = ?, receipt_json = ? WHERE order_id = ?').run(saved.state, saved.ack_json, saved.receipt_json, orderId);
  assert.ok(noStatus());

  const cases: Array<[string, unknown, { status: number; body: unknown }]> = [
    ['signed by another key', { result: resign({}, generatePrivateKey()), opening }, { status: 401, body: { code: 'BAD_SIGNATURE' } }],
    ['for another order', { result: resign({ orderId: OTHER }), opening }, { status: 403, body: { code: 'BINDING_MISMATCH' } }],
    ['for another receipt', { result: resign({ releaseReceiptHash: OTHER }), opening }, { status: 403, body: { code: 'BINDING_MISMATCH' } }],
    ['check not completed', { result: resign({ checkCompleted: false }), opening }, { status: 403, body: { code: 'CHECK_INCOMPLETE' } }],
    ['another payout address', { result: resign({ payoutRecipient: w.pinned.providers.alpha.payout }), opening }, { status: 403, body: { code: 'RECIPIENT_MISMATCH' } }],
  ];
  for (const [name, raw, expected] of cases) {
    assert.deepEqual(submit(raw), expected, name);
    assert.ok(noStatus(), `${name}: a status was recorded`);
  }
  assert.deepEqual(submit({ result, opening }), { status: 200, body: { orderId, status: 'CHECK_MATCHED' } });
});
