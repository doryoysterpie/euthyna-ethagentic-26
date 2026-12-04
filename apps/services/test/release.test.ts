import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { invoiceFields, MATCH, outcomeCommit, type FieldName } from '@euthyna/shared';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { checkCount } from '../src/provider/store.ts';
import { digestOf, parseSigned, signedBy, signedToWire } from '../src/records/wire.ts';
import { readOrder } from '../src/vault/orders.ts';
import { readReservation } from '../src/vault/reservations.ts';
import { ALLOWED, startWorld, storeChange } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
before(async () => {
  w = await startWorld();
});
after(() => w.close());

/** A complete, valid release body for a fresh order won by `winner`. */
async function validRelease(winner: 'alpha' | 'beta') {
  const o = await w.freshOrder();
  const q = winner === 'alpha' ? o.qa : o.qb;
  const acceptance = w.accept(o.mandate, q.quote, [o.qa.quote, o.qb.quote]);
  const request = w.requestFor(acceptance, ALLOWED, q.opening.quoteFieldsSalt);
  const body = w.releaseBody({
    mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: q.opening.quoteFieldsSalt,
  });
  return { ...o, q, acceptance, request, body };
}

const release = (body: unknown) => w.call(`${w.urls.vault}/release`, 'POST', body);

/** Asserts a refusal changed no column of any row in any store and sent nothing. */
async function assertRefusedWithoutEffect(body: unknown, status: number, code: string) {
  const before = w.snapshot();
  const sent = w.transported.length;
  const res = await release(body);
  assert.equal(res.status, status, res.text);
  assert.deepEqual(JSON.parse(res.text), { code });
  assert.deepEqual(storeChange(before, w.snapshot()), {}, 'a refusal changed a stored row');
  assert.equal(w.transported.length, sent, 'a refusal sent a request');
}

test('the buyer receives a receipt and an acknowledgement and no field value or salt', async () => {
  const r = await validRelease('beta');
  const before = w.counts();
  const res = await release(r.body);
  assert.equal(res.status, 200, res.text);
  const body = JSON.parse(res.text) as { receipt: unknown; ack: unknown };
  assert.deepEqual(Object.keys(body).sort(), ['ack', 'receipt']);
  const receipt = parseSigned('ReleaseReceipt', body.receipt);
  const ack = parseSigned('DeliveryAck', body.ack);
  assert.ok(signedBy(w.domain, 'ReleaseReceipt', receipt, w.pinned.releaseAuthority));
  assert.ok(signedBy(w.domain, 'DeliveryAck', ack, w.pinned.providers.beta.signer));
  assert.equal(receipt.message.deliveryAckHash, digestOf(w.domain, 'DeliveryAck', ack.message));
  assert.equal(receipt.message.releasedFieldsCommit, r.q.quote.message.requiredFieldsCommit);

  const order = readOrder(w.vaultDb, r.orderId)!;
  for (const name of invoiceFields) {
    const value = name === 'line_items' ? JSON.stringify(order.invoice.line_items) : (order.invoice[name] as string);
    assert.ok(!res.text.includes(value), `value of ${name} reached the buyer`);
    assert.ok(!res.text.includes(order.salts[name]), `salt of ${name} reached the buyer`);
  }
  const after = w.counts();
  assert.equal(after.outbound - before.outbound, 1);
  assert.equal(after.betaDeliveries - before.betaDeliveries, 1);
  assert.equal(after.alphaDeliveries, before.alphaDeliveries);

  // The winner stores exactly the two permitted values and salts, and none of the other seven.
  const stored = w.providerDb.beta.prepare('SELECT fields_json FROM deliveries WHERE delivery_id = ?').get(receipt.message.deliveryId) as { fields_json: string };
  for (const name of invoiceFields) {
    const permitted = (ALLOWED as string[]).includes(name);
    assert.equal(stored.fields_json.includes(order.salts[name]), permitted, `salt of ${name}`);
  }

  // An identical retry, made after the call above has finished, from DELIVERED, returns the stored
  // bytes and contacts no provider. Overlapping retries are in retry-states.test.ts.
  assert.equal(readReservation(w.vaultDb, r.orderId)?.state, 'DELIVERED');
  const retry = await release(r.body);
  assert.equal(retry.text, res.text);
  assert.equal(w.counts().outbound, after.outbound);
});

test('two competing acceptances: one reservation, one 409 ORDER_RESERVED, one provider holds fields', async () => {
  const o = await w.freshOrder();
  const quotes = [o.qa.quote, o.qb.quote];
  const bodies = (['alpha', 'beta'] as const).map((name) => {
    const q = name === 'alpha' ? o.qa : o.qb;
    const acceptance = w.accept(o.mandate, q.quote, quotes);
    const request = w.requestFor(acceptance, ALLOWED, q.opening.quoteFieldsSalt);
    return w.releaseBody({ mandate: o.mandate, quotes, acceptance, request, names: ALLOWED, quoteFieldsSalt: q.opening.quoteFieldsSalt });
  });
  const before = w.counts();
  const results = await Promise.all(bodies.map(release));
  const statuses = results.map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 409]);
  assert.equal(JSON.parse(results.find((r) => r.status === 409)!.text).code, 'ORDER_RESERVED');
  const after = w.counts();
  assert.equal(after.reservations - before.reservations, 1);
  assert.equal(after.outbound - before.outbound, 1);
  const alphaGot = after.alphaDeliveries - before.alphaDeliveries;
  const betaGot = after.betaDeliveries - before.betaDeliveries;
  assert.deepEqual([alphaGot, betaGot].sort(), [0, 1]);
});

test('a forged request signature: 401 BAD_SIGNATURE, no reservation, nothing sent', async () => {
  const r = await validRelease('beta');
  const forged = w.requestFor(r.acceptance, ALLOWED, r.q.opening.quoteFieldsSalt, {}, generatePrivateKey());
  await assertRefusedWithoutEffect({ ...r.body, releaseRequest: signedToWire('ReleaseRequest', forged) }, 401, 'BAD_SIGNATURE');
});

test('a request naming a different acceptance: 403 BINDING_MISMATCH, no effect', async () => {
  const r = await validRelease('beta');
  const other = w.accept(r.mandate, r.qa.quote, [r.qa.quote, r.qb.quote]);
  const request = w.requestFor(other, ALLOWED, r.q.opening.quoteFieldsSalt);
  await assertRefusedWithoutEffect(
    w.releaseBody({ mandate: r.mandate, quotes: [r.qa.quote, r.qb.quote], acceptance: r.acceptance, request, names: ALLOWED, quoteFieldsSalt: r.q.opening.quoteFieldsSalt }),
    403,
    'BINDING_MISMATCH',
  );
});

test('a quote from a signer that is not a pinned provider: 403 BINDING_MISMATCH, no effect', async () => {
  const o = await w.freshOrder();
  const rogueKey = generatePrivateKey();
  const rogue = w.forgeQuote({ ...o.qb.quote.message, providerSigner: privateKeyToAddress(rogueKey) }, rogueKey);
  const acceptance = w.accept(o.mandate, rogue, [o.qa.quote, rogue]);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  await assertRefusedWithoutEffect(
    w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, rogue], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }),
    403,
    'BINDING_MISMATCH',
  );
});

test('a wrong payout address: 403 RECIPIENT_MISMATCH for the other provider\'s address and for an outside one', async () => {
  for (const payout of [w.pinned.providers.alpha.payout, privateKeyToAddress(generatePrivateKey())]) {
    const o = await w.freshOrder();
    const quote = w.forgeQuote({ ...o.qb.quote.message, payoutRecipient: payout }, w.keys.beta);
    const acceptance = w.accept(o.mandate, quote, [o.qa.quote, quote]);
    const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
    await assertRefusedWithoutEffect(
      w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }),
      403,
      'RECIPIENT_MISMATCH',
    );
  }
});

test('a field-name opening that does not match the signed request: 403 OPENING_MISMATCH, no effect', async () => {
  const r = await validRelease('beta');
  await assertRefusedWithoutEffect({ ...r.body, requestedFields: ['vendor_id', 'vendor_name'] }, 403, 'OPENING_MISMATCH');
});

test('a second bank-signed mandate for the same order: 403 UNKNOWN_MANDATE, no effect', async () => {
  const o = await w.freshOrder();
  const wider = w.signMandate({ ...o.mandate.message, maxFee: 9_000_000n, expiry: o.mandate.message.expiry + 1n });
  const qb = await w.quoteFrom('beta', signedToWire('Mandate', wider));
  const acceptance = w.accept(wider, qb.quote, [qb.quote]);
  const request = w.requestFor(acceptance, ALLOWED, qb.opening.quoteFieldsSalt);
  await assertRefusedWithoutEffect(
    w.releaseBody({ mandate: wider, quotes: [qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: qb.opening.quoteFieldsSalt }),
    403,
    'UNKNOWN_MANDATE',
  );
});

test('a forbidden field with its own allowlist in the body: 403 FIELD_NOT_PERMITTED, no effect', async () => {
  const o = await w.freshOrder();
  const names: FieldName[] = ['vendor_id', 'customer_name'];
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  const request = w.requestFor(acceptance, names, o.qb.opening.quoteFieldsSalt);
  await assertRefusedWithoutEffect(
    w.releaseBody({
      mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt,
      extra: { allowedFields: ['vendor_id', 'customer_name'] },
    }),
    403,
    'FIELD_NOT_PERMITTED',
  );
});

test('a first request after quote expiry: 403 QUOTE_EXPIRED, no effect', async () => {
  const r = await validRelease('beta');
  w.clock.advance(601n);
  try {
    await assertRefusedWithoutEffect(r.body, 403, 'QUOTE_EXPIRED');
  } finally {
    w.clock.advance(-601n);
  }
});

test('a delivery address in the body is never contacted', async () => {
  let connections = 0;
  const listener = createServer((_q, s) => s.end('{}'));
  listener.on('connection', () => connections++);
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  try {
    const r = await validRelease('alpha');
    const url = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
    const before = w.counts();
    const res = await release({ ...r.body, deliveryUrl: url, providerUrl: url });
    assert.equal(res.status, 200, res.text);
    assert.equal(connections, 0);
    assert.equal(w.counts().alphaDeliveries - before.alphaDeliveries, 1);
  } finally {
    listener.close();
  }
});

test('a lost acknowledgement: the retry after quote expiry fetches the stored ack and sends no value', async () => {
  const r = await validRelease('beta');
  const first = await release(r.body);
  assert.equal(first.status, 200);
  // Simulate the response lost before the receipt was stored: the row is back to RESERVED.
  w.vaultDb.prepare("UPDATE reservations SET state = 'RESERVED', ack_json = NULL, receipt_json = NULL WHERE order_id = ?").run(r.orderId);
  const before = w.counts();
  w.clock.advance(601n);
  try {
    const retry = await release(r.body);
    assert.equal(retry.status, 200, retry.text);
    const sent = w.vaultDb.prepare('SELECT method, path FROM outbound_requests ORDER BY id DESC LIMIT 1').get() as { method: string; path: string };
    assert.equal(w.counts().outbound - before.outbound, 1);
    assert.equal(sent.method, 'GET');
    assert.match(sent.path, /^\/deliveries\/0x[0-9a-f]{64}\/ack$/);
    assert.equal(w.counts().betaDeliveries, before.betaDeliveries);
    const receipt = parseSigned('ReleaseReceipt', JSON.parse(retry.text).receipt).message;
    assert.equal(receipt.authorizedAt, BigInt(JSON.parse(first.text).receipt.message.authorizedAt));
    assert.ok(w.clock.nowSeconds() > r.q.quote.message.quoteExpiry);
  } finally {
    w.clock.advance(-601n);
  }
});

test('after mandate expiry a retry with no stored acknowledgement is refused and sends no value', async () => {
  const r = await validRelease('beta');
  const first = await release(r.body);
  assert.equal(first.status, 200);
  const deliveryId = JSON.parse(first.text).receipt.message.deliveryId as string;
  w.vaultDb.prepare("UPDATE reservations SET state = 'RESERVED', ack_json = NULL, receipt_json = NULL WHERE order_id = ?").run(r.orderId);
  w.providerDb.beta.prepare('DELETE FROM deliveries WHERE delivery_id = ?').run(deliveryId);
  const before = w.counts();
  w.clock.advance(3601n);
  try {
    const retry = await release(r.body);
    assert.equal(retry.status, 403);
    assert.equal(JSON.parse(retry.text).code, 'MANDATE_EXPIRED');
    const after = w.counts();
    assert.equal(after.outbound - before.outbound, 1, 'only the acknowledgement lookup may leave');
    const last = w.vaultDb.prepare('SELECT method, state FROM outbound_requests ORDER BY id DESC LIMIT 2').all().map((r) => ({ ...r }));
    assert.deepEqual(last, [{ method: 'POST', state: 'REFUSED' }, { method: 'GET', state: 'DISPATCHED' }]);
    assert.equal(after.betaDeliveries, before.betaDeliveries);
  } finally {
    w.clock.advance(-3601n);
  }
});

test('/verify runs one check per delivery and the bank records the status once', async () => {
  const r = await validRelease('beta');
  const res = await release(r.body);
  const receiptWire = JSON.parse(res.text).receipt;
  const checksBefore = checkCount(w.providerDb.beta);
  const [v1, v2] = await Promise.all([
    w.call(`${w.urls.beta}/verify`, 'POST', { receipt: receiptWire }),
    w.call(`${w.urls.beta}/verify`, 'POST', { receipt: receiptWire }),
  ]);
  assert.equal(v1.status, 200, v1.text);
  assert.equal(v1.text, v2.text);
  assert.equal(checkCount(w.providerDb.beta) - checksBefore, 1n);
  const { result, opening } = JSON.parse(v1.text);
  const parsed = parseSigned('VerificationResult', result).message;
  assert.equal(opening.verdictCode, MATCH);
  assert.equal(parsed.outcomeCommit, outcomeCommit(r.orderId, opening.resultOutcomeSalt, MATCH));
  assert.equal(parsed.invoicedFee, r.q.quote.message.fee);
  assert.equal(parsed.payoutRecipient, w.pinned.providers.beta.payout);

  const status = await w.call(`${w.urls.vault}/orders/${r.orderId}/result`, 'POST', { result, opening });
  assert.equal(status.status, 200, status.text);
  assert.equal(JSON.parse(status.text).status, 'CHECK_MATCHED');
  const tampered = await w.call(`${w.urls.vault}/orders/${r.orderId}/result`, 'POST', { result, opening: { ...opening, verdictCode: 2 } });
  assert.equal(JSON.parse(tampered.text).code, 'OPENING_MISMATCH');
});
