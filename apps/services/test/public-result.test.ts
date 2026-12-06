import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MISMATCH, outcomeCommit } from '@euthyna/shared';
import { getAddress } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { parseSigned, signedToWire, signRecord } from '../src/records/wire.ts';
import { StoredRecordError } from '../src/store.ts';
import { handleResult } from '../src/vault/status.ts';
import { recordedRelease } from './recorded-release.ts';

function deliveredResult(name: string) {
  const { ctx, body, orderId, ack, records, openings } = recordedRelease(name);
  const receipt = records.releaseReceipt;
  const provider = body.quotes.find(q =>
    q.message.payoutRecipient.toLowerCase() === body.acceptance.message.payoutRecipient.toLowerCase());
  assert.ok(provider, 'recorded payment route missing');
  ctx.db.prepare(
    'INSERT INTO reservations (order_id, acceptance_hash, release_request_hash, provider_signer, delivery_id, names_json, agreed_fee, authorized_at, state, ack_json, receipt_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(orderId, receipt.message.acceptanceHash, ack.releaseRequestHash, provider.message.providerSigner, ack.deliveryId,
    JSON.stringify(body.requestedFields), body.acceptance.message.agreedFee, BigInt(receipt.message.authorizedAt),
    'DELIVERED', JSON.stringify(records.deliveryAck), JSON.stringify(receipt));
  const input = { result: records.result, opening: openings.result };
  return { deps: { db: ctx.db, domain: ctx.domain, clock: { nowSeconds: () => BigInt(records.result.message.completedAt) } }, input, orderId };
}

for (const name of ['order1.json', 'order4.json']) {
  test('a recorded result writes one matching payment status for ' + name, t => {
    const { deps, orderId, input } = deliveredResult(name);
    t.after(() => deps.db.close());
    for (let i = 0; i < 2; i++) {
      const response = handleResult(deps, orderId, input);
      assert.equal(response.status, 200, 'recorded result was refused');
      assert.equal(JSON.parse(response.body).status, 'CHECK_MATCHED', 'incorrect payment status');
    }
    const rows = deps.db.prepare('SELECT status FROM payables_status').all();
    assert.deepEqual(rows.map(r => r.status), ['CHECK_MATCHED'], 'incorrect stored payment status');
  });
}

type ResultCase = ReturnType<typeof deliveredResult>;

function refuses(fixture: ResultCase, status: number, code: string) {
  const response = handleResult(fixture.deps, fixture.orderId, fixture.input);
  assert.equal(response.status, status, 'unexpected refusal status for ' + code);
  assert.ok(response.body === JSON.stringify({ code }), 'unexpected refusal body for ' + code);
  const row = fixture.deps.db.prepare('SELECT COUNT(*) AS n FROM payables_status').get();
  assert.equal(row?.n, 0, 'refusal recorded a payment');
}

test('the result parser rejects invalid verdict codes and salts before recording a payment', t => {
  const f = deliveredResult('order1.json');
  t.after(() => f.deps.db.close());
  const valid = f.input.opening;
  for (const verdictCode of ['1', null, -1, 2 + Number(valid.verdictCode)]) {
    f.input.opening = { ...valid, verdictCode };
    refuses(f, 400, 'MALFORMED_REQUEST');
  }
  for (const resultOutcomeSalt of [null, '', '0x' + 'a'.repeat(63), valid.resultOutcomeSalt + 'a',
    'x' + valid.resultOutcomeSalt, '0x' + 'z'.repeat(64)]) {
    f.input.opening = { ...valid, resultOutcomeSalt };
    refuses(f, 400, 'MALFORMED_REQUEST');
  }
  f.input.opening = { ...valid, resultOutcomeSalt: '0x' + '00'.repeat(32) };
  refuses(f, 403, 'OPENING_MISMATCH');
});

test('the result requires a delivered reservation with its receipt and payment route', t => {
  for (const [change, status, code] of [
    ["UPDATE reservations SET state = 'RESERVED', ack_json = NULL, receipt_json = NULL", 404, 'NO_RECEIPT'],
    ['UPDATE reservations SET agreed_fee = NULL', 409, 'AGREED_FEE_UNKNOWN'],
    ['UPDATE reservations SET agreed_fee = agreed_fee + 1', 403, 'FEE_MISMATCH'],
    ['DELETE FROM routes', 403, 'RECIPIENT_MISMATCH'],
    ['DELETE FROM reservations', 404, 'NO_RECEIPT'],
  ] as const) {
    const f = deliveredResult('order4.json');
    t.after(() => f.deps.db.close());
    f.deps.db.exec(change);
    refuses(f, status, code);
  }
});

// The route's payout address and the result's payout recipient are compared in their checksummed
// forms, each read by the one strict reader: a row holding the pinned address upper case or
// checksummed accepts the result, and one holding a bad checksum, zero or a marker refuses it.
test('the result route compares the pinned payout address in checksummed form', t => {
  const payoutOf = (f: ResultCase) => (f.deps.db.prepare('SELECT payout_address AS p FROM routes WHERE provider_signer = ?')
    .get((f.deps.db.prepare('SELECT provider_signer AS s FROM reservations').get() as { s: string }).s.toLowerCase()) as { p: string }).p;
  const setPayout = (f: ResultCase, value: string) => f.deps.db.prepare('UPDATE routes SET payout_address = ?').run(value);
  for (const form of [getAddress, (a: string) => `0x${a.slice(2).toUpperCase()}`, (a: string) => a.toLowerCase()]) {
    const f = deliveredResult('order4.json');
    t.after(() => f.deps.db.close());
    setPayout(f, form(payoutOf(f)));
    assert.equal(handleResult(f.deps, f.orderId, f.input).status, 200, 'the pinned payout address was refused');
  }
  const flip = (a: string) => { const c = getAddress(a); const i = [...c].findIndex((ch, k) => k > 1 && /[a-f]/i.test(ch)); return c.slice(0, i) + (c[i] === c[i]!.toLowerCase() ? c[i]!.toUpperCase() : c[i]!.toLowerCase()) + c.slice(i + 1); };
  for (const bad of [flip, () => `0x${'0'.repeat(40)}`, () => 'PAYOUT-MARKER']) {
    const f = deliveredResult('order4.json');
    t.after(() => f.deps.db.close());
    setPayout(f, bad(payoutOf(f)));
    refuses(f, 403, 'RECIPIENT_MISMATCH');
  }
});

// The reservation writer never stores a RESERVED row holding a receipt or a DELIVERED row without
// one; the reader (reservations.ts) refuses either as a stored record outside its shape, and no
// payment is recorded.
test('a reservation row its writer cannot produce is refused as a stored record, with no payment recorded', t => {
  for (const change of ["UPDATE reservations SET state = 'RESERVED'", 'UPDATE reservations SET receipt_json = NULL', 'UPDATE reservations SET ack_json = NULL']) {
    const f = deliveredResult('order4.json');
    t.after(() => f.deps.db.close());
    f.deps.db.exec(change);
    assert.throws(() => handleResult(f.deps, f.orderId, f.input), StoredRecordError, change);
    assert.equal(f.deps.db.prepare('SELECT COUNT(*) AS n FROM payables_status').get()?.n, 0, change);
  }
});

test('the result verifies its signer and binds the signed result to the stored receipt', t => {
  const f = deliveredResult('order1.json');
  t.after(() => f.deps.db.close());
  f.deps.db.exec('SAVEPOINT changed');
  f.deps.db.prepare('UPDATE reservations SET provider_signer = ?').run(f.deps.domain.verifyingContract);
  refuses(f, 401, 'BAD_SIGNATURE');
  f.deps.db.exec('ROLLBACK TO changed; RELEASE changed');
  const other = deliveredResult('order4.json');
  t.after(() => other.deps.db.close());
  const receipt = other.deps.db.prepare('SELECT receipt_json FROM reservations').get();
  f.deps.db.prepare('UPDATE reservations SET receipt_json = ?').run(receipt!.receipt_json!);
  refuses(f, 403, 'BINDING_MISMATCH');
});

test('the result distinguishes an out-of-range clock from another clock failure', t => {
  const f = deliveredResult('order1.json');
  t.after(() => f.deps.db.close());
  f.deps.clock.nowSeconds = () => -1n;
  refuses(f, 503, 'CLOCK_OUT_OF_RANGE');
  const error = new Error('clock unavailable');
  f.deps.clock.nowSeconds = () => { throw error; };
  assert.throws(() => handleResult(f.deps, f.orderId, f.input), candidate => candidate === error,
    'unexpected clock failure was replaced');
});

test('a signed result must match the order, complete its check and follow the receipt time', t => {
  const f = deliveredResult('order1.json');
  t.after(() => f.deps.db.close());
  const key = generatePrivateKey();
  const signer = privateKeyToAddress(key).toLowerCase();
  const row = f.deps.db.prepare('SELECT provider_signer, receipt_json FROM reservations').get()!;
  const receipt = parseSigned('ReleaseReceipt', JSON.parse(String(row.receipt_json)));
  f.deps.db.prepare('UPDATE reservations SET provider_signer = ?').run(signer);
  f.deps.db.prepare('UPDATE routes SET provider_signer = ? WHERE provider_signer = ?').run(signer, String(row.provider_signer).toLowerCase());
  const message = parseSigned('VerificationResult', f.input.result).message;
  function sign(changes: Partial<typeof message>) {
    f.input.result = signedToWire('VerificationResult', signRecord(f.deps.domain, 'VerificationResult', { ...message, ...changes }, key));
  }

  sign({ orderId: receipt.message.acceptanceHash });
  refuses(f, 403, 'BINDING_MISMATCH');
  sign({ checkCompleted: false });
  refuses(f, 403, 'CHECK_INCOMPLETE');
  sign({ completedAt: receipt.message.releasedAt - 1n });
  refuses(f, 403, 'TIMESTAMP_ORDER');

  f.input.opening = { ...f.input.opening, verdictCode: MISMATCH };
  sign({ completedAt: receipt.message.releasedAt, outcomeCommit: outcomeCommit(message.orderId, f.input.opening.resultOutcomeSalt, MISMATCH) });
  const response = handleResult(f.deps, f.orderId, f.input);
  assert.equal(response.status, 200, 'result at the receipt time refused');
  assert.ok(JSON.parse(response.body).status === 'HOLD_FOR_MANUAL_CALLBACK', 'mismatch result was not held');
  f.input.opening = { ...f.input.opening, verdictCode: 1 };
  sign({});
  const retry = handleResult(f.deps, f.orderId, f.input);
  assert.ok(retry.status === 200 && JSON.parse(retry.body).status === 'HOLD_FOR_MANUAL_CALLBACK',
    'retry changed the first payment decision');
});
