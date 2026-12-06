// handleResult (POST /orders/{orderId}/result) on each refusal in isolation, with the exact body
// each one returns: a verdict code outside MATCH and MISMATCH, a malformed salt, no stored receipt,
// a result signed by another key, a result for another order or another receipt, and a payout
// address other than the route's.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { VerificationResult } from '@euthyna/shared';
import type { Hex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { parseSigned, signedToWire, signRecord } from '../src/records/wire.ts';
import { StoredRecordError } from '../src/store.ts';
import { handleResult } from '../src/vault/status.ts';
import { ALLOWED, startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
before(async () => {
  w = await startWorld();
});
after(() => w?.close());

const OTHER = `0x${'77'.repeat(32)}` as Hex;
const submit = (orderId: string, raw: unknown) => {
  const r = handleResult({ db: w.vaultDb, clock: w.clock, domain: w.domain }, orderId, raw);
  return { status: r.status, body: JSON.parse(r.body) as Record<string, unknown> };
};

/** A beta-won order, released and checked; returns its result, opening and a re-signer. */
async function delivered() {
  const o = await w.freshOrder();
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  const body = w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt });
  const rel = await w.call(`${w.urls.vault}/release`, 'POST', body);
  assert.equal(rel.status, 200, rel.text);
  const { receipt } = JSON.parse(rel.text) as { receipt: unknown };
  const ver = await w.call(`${w.urls.beta}/verify`, 'POST', { receipt });
  assert.equal(ver.status, 200, ver.text);
  const v = JSON.parse(ver.text) as { result: unknown; opening: { verdictCode: number; resultOutcomeSalt: Hex } };
  const message = parseSigned('VerificationResult', v.result).message;
  const resign = (change: Partial<VerificationResult>, key: Hex = w.keys.beta) =>
    signedToWire('VerificationResult', signRecord(w.domain, 'VerificationResult', { ...message, ...change }, key));
  return { orderId: o.orderId, result: v.result, opening: v.opening, resign };
}

test('the baseline result is recorded', async () => {
  const d = await delivered();
  const r = submit(d.orderId, { result: d.result, opening: d.opening });
  assert.equal(r.status, 200);
  assert.equal(r.body.orderId, d.orderId);
});

test('a verdict code that is a number other than MATCH or MISMATCH is refused 400 MALFORMED_REQUEST', async () => {
  const d = await delivered();
  for (const verdictCode of [0, 3, 7, -1]) {
    assert.deepEqual(submit(d.orderId, { result: d.result, opening: { ...d.opening, verdictCode } }), { status: 400, body: { code: 'MALFORMED_REQUEST' } });
  }
});

test('a salt that is not 32 bytes of hex is refused 400 MALFORMED_REQUEST', async () => {
  const d = await delivered();
  for (const resultOutcomeSalt of ['0x12', `${d.opening.resultOutcomeSalt}00`, d.opening.resultOutcomeSalt.slice(2), 7]) {
    assert.deepEqual(submit(d.orderId, { result: d.result, opening: { ...d.opening, resultOutcomeSalt } }), { status: 400, body: { code: 'MALFORMED_REQUEST' } });
  }
});

test('no stored receipt: an unknown order and a RESERVED row are each refused 404 NO_RECEIPT; a DELIVERED row with no receipt is refused as a stored record', async () => {
  const d = await delivered();
  const raw = { result: d.result, opening: d.opening };
  assert.deepEqual(submit(OTHER, raw), { status: 404, body: { code: 'NO_RECEIPT' } });
  const saved = w.vaultDb.prepare('SELECT state, ack_json, receipt_json FROM reservations WHERE order_id = ?').get(d.orderId) as { state: string; ack_json: string; receipt_json: string };
  try {
    w.vaultDb.prepare("UPDATE reservations SET state = 'RESERVED', ack_json = NULL, receipt_json = NULL WHERE order_id = ?").run(d.orderId);
    assert.deepEqual(submit(d.orderId, raw), { status: 404, body: { code: 'NO_RECEIPT' } });
    w.vaultDb.prepare("UPDATE reservations SET state = 'DELIVERED', ack_json = ?, receipt_json = NULL WHERE order_id = ?").run(saved.ack_json, d.orderId);
    assert.throws(() => submit(d.orderId, raw), StoredRecordError);
  } finally {
    w.vaultDb.prepare('UPDATE reservations SET state = ?, ack_json = ?, receipt_json = ? WHERE order_id = ?').run(saved.state, saved.ack_json, saved.receipt_json, d.orderId);
  }
  assert.equal(submit(d.orderId, raw).status, 200);
});

test('a result signed by a key other than the provider\'s is refused 401 BAD_SIGNATURE', async () => {
  const d = await delivered();
  assert.deepEqual(submit(d.orderId, { result: d.resign({}, generatePrivateKey()), opening: d.opening }), { status: 401, body: { code: 'BAD_SIGNATURE' } });
});

test('a result for another order, or for another receipt, is refused 403 BINDING_MISMATCH', async () => {
  const d = await delivered();
  for (const change of [{ orderId: OTHER }, { releaseReceiptHash: OTHER }]) {
    assert.deepEqual(submit(d.orderId, { result: d.resign(change), opening: d.opening }), { status: 403, body: { code: 'BINDING_MISMATCH' } });
  }
});

test('a result naming a payout address other than the route\'s is refused 403 RECIPIENT_MISMATCH', async () => {
  const d = await delivered();
  const result = d.resign({ payoutRecipient: w.pinned.providers.alpha.payout });
  assert.deepEqual(submit(d.orderId, { result, opening: d.opening }), { status: 403, body: { code: 'RECIPIENT_MISMATCH' } });
});
