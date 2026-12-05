import assert from 'node:assert/strict';
import { test } from 'node:test';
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
