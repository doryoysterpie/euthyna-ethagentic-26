// Retries in each reservation state, with the starting row state asserted in each test:
// overlapping identical releases while the first delivery is in flight; recovery of stored
// evidence after the mandate has expired, from DELIVERED and from RESERVED; a competing
// acceptance against a RESERVED row; and two valid submissions of the same verification result.
// Each checks the returned bytes, the provider calls and the stored rows.

import assert, { AssertionError } from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { signedToWire } from '../src/records/wire.ts';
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

type Fetch = typeof fetch;
const path = (url: unknown) => new URL(String(url)).pathname;
const release = (body: unknown, fetchImpl: Fetch = fetch, timeoutMs?: number, onReservationDecision?: (kind: string) => void) =>
  handleRelease(
    {
      db: w.vaultDb, clock: w.clock, domain: w.domain, pinned: w.pinned,
      outbound: createOutboundClient(w.vaultDb, w.clock, fetchImpl, timeoutMs === undefined ? {} : { timeoutMs }),
      releaseKey: w.keys.release,
      ...(onReservationDecision === undefined ? {} : { onReservationDecision }),
    },
    body,
  );
const sent = () => (w.vaultDb.prepare('SELECT method, path FROM outbound_requests ORDER BY id').all() as Array<{ method: string; path: string }>).map((c) => ({ method: c.method, path: c.path }));
const betaDeliveries = () => w.providerDb.beta.prepare('SELECT delivery_id, ack_json FROM deliveries ORDER BY delivery_id').all();

async function order(names = ALLOWED) {
  const o = await w.freshOrder();
  const quotes = [o.qa.quote, o.qb.quote];
  const acceptance = w.accept(o.mandate, o.qb.quote, quotes);
  const request = w.requestFor(acceptance, names, o.qb.opening.quoteFieldsSalt);
  const body = JSON.parse(JSON.stringify(w.releaseBody({ mandate: o.mandate, quotes, acceptance, request, names, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt })));
  return { o, body };
}

const dropDeliver: Fetch = async (url, init) => {
  if (path(url) === '/deliver') throw new TypeError('connection refused');
  return fetch(url, init);
};
const loseDeliverAnswer: Fetch = async (url, init) => {
  const r = await fetch(url, init);
  if (path(url) === '/deliver') {
    await r.text();
    throw new TypeError('connection reset');
  }
  return r;
};

test('twenty overlapping identical releases while the first /deliver is in flight: one /deliver, one delivery, twenty byte-identical receipts', { timeout: 30_000 }, async () => {
  const { o, body } = await order();
  assert.equal(readReservation(w.vaultDb, o.orderId), undefined, 'starting state: no row');
  // A barrier: the first /deliver is held until every one of the twenty calls has reached its
  // reservation decision, so all twenty are in flight at once while it is held. With the in-flight
  // guard the other nineteen decide 'retry' and wait for the first; without it each makes an
  // acknowledgement lookup, and the nineteenth lookup also releases it. If the barrier is still shut
  // after 10 s, every held and later /deliver fails with an assertion error.
  let decided = 0;
  let lookups = 0;
  let active = 0;
  let peakWhileHeld = 0;
  let open!: () => void;
  let shut!: NodeJS.Timeout;
  const barrier = Promise.race([
    new Promise<void>((r) => (open = r)),
    new Promise<void>((_, reject) => {
      shut = setTimeout(() => reject(new AssertionError({ message: `the barrier was still shut after 10 s: ${decided} of 20 calls had reached their reservation decision` })), 10_000);
    }),
  ]);
  barrier.catch(() => undefined);
  const onDecision = () => {
    if (++decided === 20) open();
  };
  const slow: Fetch = async (url, init) => {
    if (path(url) === '/deliver') {
      await barrier;
      peakWhileHeld = active;
    }
    const res = await fetch(url, init);
    if (path(url).endsWith('/ack') && ++lookups === 19) open();
    return res;
  };
  const tracked = async () => {
    active++;
    try {
      return await release(body, slow, 120_000, onDecision);
    } finally {
      active--;
    }
  };
  const before = { sent: sent().length, deliveries: betaDeliveries().length };
  const out = await Promise.all(Array.from({ length: 20 }, tracked)).finally(() => clearTimeout(shut));
  assert.equal(decided, 20);
  assert.ok(peakWhileHeld > 1, `${peakWhileHeld} calls were in flight while the first /deliver was held`);
  assert.equal(peakWhileHeld, 20);
  assert.deepEqual(out.map((r) => r.status), Array(20).fill(200), out.map((r) => r.body).join('\n'));
  assert.equal(new Set(out.map((r) => r.body)).size, 1, 'responses differ');
  const calls = sent().slice(before.sent);
  assert.equal(calls.filter((c) => c.path === '/deliver').length, 1, JSON.stringify(calls));
  assert.equal(betaDeliveries().length - before.deliveries, 1);
  assert.equal(readReservation(w.vaultDb, o.orderId)?.state, 'DELIVERED');
});

test('after the mandate has expired, an identical retry of a DELIVERED order returns the stored bytes and calls no provider', async () => {
  const { o, body } = await order();
  const first = await release(body);
  assert.equal(first.status, 200, first.body);
  assert.equal(readReservation(w.vaultDb, o.orderId)?.state, 'DELIVERED', 'starting state');
  w.clock.advance(o.mandate.message.expiry - w.clock.nowSeconds() + 60n);
  const before = { sent: sent().length, deliveries: betaDeliveries() };
  const again = await release(body);
  assert.equal(again.status, 200);
  assert.equal(again.body, first.body);
  assert.equal(sent().length, before.sent, 'a provider was called');
  assert.deepEqual(betaDeliveries(), before.deliveries);
});

test('after the mandate has expired, an identical retry of a RESERVED order whose provider holds the delivery recovers the stored acknowledgement without sending a field', async () => {
  const { o, body } = await order();
  const first = await release(body, loseDeliverAnswer);
  assert.equal(first.status, 502);
  assert.equal(readReservation(w.vaultDb, o.orderId)?.state, 'RESERVED', 'starting state');
  const held = betaDeliveries();
  w.clock.advance(o.mandate.message.expiry - w.clock.nowSeconds() + 60n);
  const before = sent().length;
  const again = await release(body);
  assert.equal(again.status, 200, again.body);
  assert.deepEqual(sent().slice(before), [{ method: 'GET', path: `/deliveries/${readReservation(w.vaultDb, o.orderId)!.deliveryId}/ack` }]);
  assert.deepEqual(betaDeliveries(), held, 'the provider\'s deliveries changed');
  const row = readReservation(w.vaultDb, o.orderId)!;
  assert.equal(row.state, 'DELIVERED');
  const stored = (held as Array<{ delivery_id: string; ack_json: string }>).find((d) => d.delivery_id === row.deliveryId)!;
  assert.deepEqual(signedToWire('DeliveryAck', row.ack!), JSON.parse(stored.ack_json), 'the recovered acknowledgement is the provider\'s stored one');
  assert.equal(again.body, JSON.stringify({ receipt: signedToWire('ReleaseReceipt', row.receipt!), ack: signedToWire('DeliveryAck', row.ack!) }));
});

test('after the mandate has expired, an identical retry of a RESERVED order whose provider holds nothing is refused 403 MANDATE_EXPIRED and sends no field', async () => {
  const { o, body } = await order();
  assert.equal((await release(body, dropDeliver)).status, 502);
  assert.equal(readReservation(w.vaultDb, o.orderId)?.state, 'RESERVED', 'starting state');
  w.clock.advance(o.mandate.message.expiry - w.clock.nowSeconds() + 60n);
  const before = { sent: sent().length, deliveries: betaDeliveries() };
  const transported: string[] = [];
  const again = await release(body, ((url: URL, init?: RequestInit) => {
    transported.push(init?.method ?? 'GET');
    return fetch(url, init);
  }) as Fetch);
  assert.deepEqual({ status: again.status, body: JSON.parse(again.body) }, { status: 403, body: { code: 'MANDATE_EXPIRED' } });
  assert.deepEqual(transported, ['GET'], 'only the lookup left');
  const states = w.vaultDb.prepare('SELECT method, state FROM outbound_requests ORDER BY id').all().slice(before.sent).map((r) => ({ ...r }));
  assert.deepEqual(states, [{ method: 'GET', state: 'DISPATCHED' }, { method: 'POST', state: 'REFUSED' }], 'the lookup left; the resend was logged and refused');
  assert.deepEqual(betaDeliveries(), before.deliveries);
  assert.equal(readReservation(w.vaultDb, o.orderId)?.state, 'RESERVED');
});

test('a competing acceptance against a RESERVED row is refused 409 ORDER_RESERVED; the row and the provider are unchanged', async () => {
  const { o, body } = await order();
  assert.equal((await release(body, dropDeliver)).status, 502);
  const row = readReservation(w.vaultDb, o.orderId)!;
  assert.equal(row.state, 'RESERVED', 'starting state');
  w.clock.advance(1n);
  const quotes = [o.qa.quote, o.qb.quote];
  const acceptance = w.accept(o.mandate, o.qa.quote, quotes);
  const request = w.requestFor(acceptance, ALLOWED, o.qa.opening.quoteFieldsSalt);
  const competing = JSON.parse(JSON.stringify(w.releaseBody({ mandate: o.mandate, quotes, acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qa.opening.quoteFieldsSalt })));
  const before = sent().length;
  const out = await release(competing);
  assert.deepEqual({ status: out.status, body: JSON.parse(out.body) }, { status: 409, body: { code: 'ORDER_RESERVED' } });
  assert.equal(sent().length, before);
  assert.deepEqual(readReservation(w.vaultDb, o.orderId), row);
});

test('two valid submissions of the same verification result both return 200 with the same body and leave one status row', async () => {
  const { o, body } = await order();
  const r = await release(body);
  assert.equal(r.status, 200, r.body);
  assert.equal(readReservation(w.vaultDb, o.orderId)?.state, 'DELIVERED', 'starting state');
  const v = await w.call(`${w.urls.beta}/verify`, 'POST', { receipt: JSON.parse(r.body).receipt });
  assert.equal(v.status, 200, v.text);
  const submission = JSON.parse(v.text);
  const deps = { db: w.vaultDb, clock: w.clock, domain: w.domain };
  const first = handleResult(deps, o.orderId, submission);
  const rowAfterFirst = w.vaultDb.prepare('SELECT * FROM payables_status WHERE order_id = ?').get(o.orderId);
  w.clock.advance(5n);
  const second = handleResult(deps, o.orderId, submission);
  assert.deepEqual([first.status, second.status], [200, 200], second.body);
  assert.equal(second.body, first.body);
  assert.deepEqual(JSON.parse(first.body), { orderId: o.orderId, status: 'CHECK_MATCHED' });
  assert.equal(Number((w.vaultDb.prepare('SELECT COUNT(*) AS n FROM payables_status WHERE order_id = ?').get(o.orderId) as { n: number }).n), 1);
  assert.deepEqual(w.vaultDb.prepare('SELECT * FROM payables_status WHERE order_id = ?').get(o.orderId), rowAfterFirst, 'the second submission changed the status row');
});
