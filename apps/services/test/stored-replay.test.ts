// A delivered reservation is served on replay only as the record parser reads it (round 7, major 2).
// The vault writes the acknowledgement and the receipt through recordDelivery and reads them through
// readReservation, both of which run the record parser, and the release route answers a replay with
// the parsed records written again: never the stored text. A stored acknowledgement or receipt whose
// time lies above MAX_SECONDS is refused with 500 STORE_RECORD_INVALID and nothing is sent.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { RecordName } from '@euthyna/shared';
import { generatePrivateKey } from 'viem/accounts';
import { MAX_SECONDS } from '../src/clock.ts';
import { signedToWire } from '../src/records/wire.ts';
import { readReservation } from '../src/vault/reservations.ts';
import { signedRecordJson } from './order-fixture.ts';
import { ALLOWED, startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
before(async () => {
  w = await startWorld();
});
after(() => w.close());

const KEY = generatePrivateKey();
const above = <N extends RecordName>(name: N, fixtureKey: string, times: Record<string, bigint>) => signedRecordJson(name, fixtureKey, times, KEY);
const release = (body: unknown) => w.call(`${w.urls.vault}/release`, 'POST', body);

async function delivered() {
  const o = await w.freshOrder();
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  const body = w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt });
  const first = await release(body);
  assert.equal(first.status, 200, first.text);
  return { orderId: o.orderId, body, first };
}

for (const [what, column, text] of [
  ['a receipt with releasedAt 2^63', 'receipt_json', () => above('ReleaseReceipt', 'releaseReceipt', { releasedAt: MAX_SECONDS + 1n })],
  ['an acknowledgement with ackedAt 2^63', 'ack_json', () => above('DeliveryAck', 'deliveryAck', { ackedAt: MAX_SECONDS + 1n })],
  ['a receipt and an acknowledgement both above MAX_SECONDS', 'both', () => ''],
] as const) {
  test(`a replay of a delivered order whose stored row holds ${what}: 500 STORE_RECORD_INVALID, no 200, and nothing sent`, async () => {
    const d = await delivered();
    if (column === 'both') {
      w.vaultDb
        .prepare('UPDATE reservations SET receipt_json = ?, ack_json = ? WHERE order_id = ?')
        .run(above('ReleaseReceipt', 'releaseReceipt', { releasedAt: MAX_SECONDS + 1n }), above('DeliveryAck', 'deliveryAck', { ackedAt: MAX_SECONDS + 1n }), d.orderId);
    } else {
      w.vaultDb.prepare(`UPDATE reservations SET ${column} = ? WHERE order_id = ?`).run(text(), d.orderId);
    }
    const sent = w.transported.length;
    const replay = await release(d.body);
    assert.notEqual(replay.status, 200);
    assert.deepEqual({ status: replay.status, body: replay.text }, { status: 500, body: '{"code":"STORE_RECORD_INVALID"}' });
    assert.equal(w.transported.length, sent, 'a request left the release service');
  });
}

test('a replay answers the parsed records written again, not the stored text: stored text with other spacing is served in the parser\'s form', async () => {
  const d = await delivered();
  const row = readReservation(w.vaultDb, d.orderId)!;
  const spaced = (v: unknown) => JSON.stringify(v, null, 2);
  w.vaultDb
    .prepare('UPDATE reservations SET receipt_json = ?, ack_json = ? WHERE order_id = ?')
    .run(spaced(signedToWire('ReleaseReceipt', row.receipt!)), spaced(signedToWire('DeliveryAck', row.ack!)), d.orderId);
  const replay = await release(d.body);
  assert.equal(replay.status, 200, replay.text);
  assert.equal(replay.text, d.first.text);
  assert.equal(replay.text, JSON.stringify({ receipt: signedToWire('ReleaseReceipt', row.receipt!), ack: signedToWire('DeliveryAck', row.ack!) }));
});
