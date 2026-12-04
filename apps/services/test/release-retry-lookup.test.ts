// An identical retry of a RESERVED release asks the winning provider for its stored
// acknowledgement and resends the fields only when the provider answers 404 NO_DELIVERY. A lookup
// that answers any other status, an unreadable 404, or fails in transport keeps the row RESERVED,
// sends nothing and returns 503 ACK_LOOKUP_FAILED, which the buyer can retry. A lookup that answers
// 200 with a body that is not an acknowledgement is checked as one and refused 502 BAD_ACK; it too
// keeps the row RESERVED and sends nothing.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createOutboundClient } from '../src/vault/outbound.ts';
import { handleRelease } from '../src/vault/release.ts';
import { readReservation } from '../src/vault/reservations.ts';
import { ALLOWED, startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
before(async () => {
  w = await startWorld();
});
after(() => w.close());

const delivers = () => Number((w.vaultDb.prepare("SELECT COUNT(*) AS n FROM outbound_requests WHERE path = '/deliver'").get() as { n: number }).n);
const betaDeliveries = () => Number((w.providerDb.beta.prepare('SELECT COUNT(*) AS n FROM deliveries').get() as { n: number }).n);
const release = (body: unknown, fetchImpl: typeof fetch) =>
  handleRelease({ db: w.vaultDb, clock: w.clock, domain: w.domain, pinned: w.pinned, outbound: createOutboundClient(w.vaultDb, w.clock, fetchImpl), releaseKey: w.keys.release }, body);

/** A beta-won order's release body. */
async function body() {
  const o = await w.freshOrder();
  const quotes = [o.qa.quote, o.qb.quote];
  const acceptance = w.accept(o.mandate, o.qb.quote, quotes);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  return { orderId: o.orderId, body: JSON.parse(JSON.stringify(w.releaseBody({ mandate: o.mandate, quotes, acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }))) };
}

/** Lets /deliver reach beta, then loses its answer: beta has stored the delivery, the row stays RESERVED. */
const loseDeliverAnswer: typeof fetch = async (url, init) => {
  const res = await fetch(url, init);
  if (new URL(String(url)).pathname === '/deliver') {
    await res.text();
    throw new TypeError('connection reset');
  }
  return res;
};

/** Answers the acknowledgement lookup with `answer`; passes every other call through. */
const lookupAnswers = (answer: () => Promise<Response>): typeof fetch => async (url, init) =>
  new URL(String(url)).pathname.endsWith('/ack') ? answer() : fetch(url, init);

test('a RESERVED retry whose lookup fails in transport, answers 503 or 500, or answers a 404 that is not NO_DELIVERY, sends nothing and returns 503 ACK_LOOKUP_FAILED; a 200 that is not an acknowledgement sends nothing and returns 502 BAD_ACK', async () => {
  const { orderId, body: b } = await body();
  const first = await release(b, loseDeliverAnswer);
  assert.deepEqual({ status: first.status, body: JSON.parse(first.body) }, { status: 502, body: { code: 'PROVIDER_UNREACHABLE' } });
  assert.equal(readReservation(w.vaultDb, orderId)?.state, 'RESERVED', 'starting state');
  assert.equal(betaDeliveries(), 1, 'beta holds the delivery whose answer was lost');

  const answers: Record<string, () => Promise<Response>> = {
    'transport error': async () => { throw new TypeError('fetch failed'); },
    '503': async () => new Response('{"code":"BUSY"}', { status: 503 }),
    '500': async () => new Response('oops', { status: 500 }),
    '404 with another code': async () => new Response('{"code":"NOT_FOUND"}', { status: 404 }),
    '404 that is not JSON': async () => new Response('not found', { status: 404 }),
    '200 that is not an acknowledgement': async () => new Response('{}', { status: 200 }),
  };
  for (const [name, answer] of Object.entries(answers)) {
    const sends = delivers();
    const res = await release(b, lookupAnswers(answer));
    const expected = name.startsWith('200') ? { status: 502, body: { code: 'BAD_ACK' } } : { status: 503, body: { code: 'ACK_LOOKUP_FAILED' } };
    assert.deepEqual({ status: res.status, body: JSON.parse(res.body) }, expected, name);
    assert.equal(delivers(), sends, `${name}: a /deliver was sent`);
    assert.equal(betaDeliveries(), 1, name);
    assert.equal(readReservation(w.vaultDb, orderId)?.state, 'RESERVED', name);
  }

  // The provider's own answer: its stored acknowledgement, and no resend.
  const sends = delivers();
  const ok = await release(b, fetch);
  assert.equal(ok.status, 200, ok.body);
  assert.equal(delivers(), sends);
  assert.equal(betaDeliveries(), 1);
  assert.equal(readReservation(w.vaultDb, orderId)?.state, 'DELIVERED');
});

test('a RESERVED retry whose lookup answers 404 NO_DELIVERY resends once and completes', async () => {
  const { orderId, body: b } = await body();
  const dropDeliver: typeof fetch = async (url, init) => {
    if (new URL(String(url)).pathname === '/deliver') throw new TypeError('connection refused');
    return fetch(url, init);
  };
  const first = await release(b, dropDeliver);
  assert.equal(first.status, 502);
  assert.equal(readReservation(w.vaultDb, orderId)?.state, 'RESERVED', 'starting state');
  const before = { sends: delivers(), beta: betaDeliveries() };
  const res = await release(b, fetch);
  assert.equal(res.status, 200, res.body);
  assert.equal(delivers() - before.sends, 1);
  assert.equal(betaDeliveries() - before.beta, 1);
  assert.equal(readReservation(w.vaultDb, orderId)?.state, 'DELIVERED');
});
