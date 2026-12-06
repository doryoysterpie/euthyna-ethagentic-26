// Concurrency on POST /release: twenty overlapping identical calls, and twenty competing calls on
// one order, each fired at once against the running vault and providers. The vault's outbound
// client holds delivery until every competing request has received a reservation decision.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ReservationOutcome } from '../src/vault/reservations.ts';
import { parseSigned } from '../src/records/wire.ts';
import { connectionPerSend } from '../src/vault/outbound.ts';
import { ALLOWED, startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
let recordDecision: ((kind: ReservationOutcome['kind']) => void) | undefined;
let holdDelivery: (() => Promise<void>) | undefined;
before(async () => {
  // Delivery is held at a barrier; the outbound client waits 120,000 ms for an answer, so on a
  // loaded machine the 10,000 ms default exchange timeout does not cut the held /deliver off. The
  // held send goes through the vault's own transport, which opens a new connection for it.
  w = await startWorld({
    outboundTimeoutMs: 120_000,
    onReservationDecision(kind) {
      recordDecision?.(kind);
    },
    async outboundFetch(url, init) {
      if (String(url).endsWith('/deliver')) await holdDelivery?.();
      return connectionPerSend(url, init);
    },
  });
});
after(() => w.close());

const N = 20;
const release = (body: unknown) => w.call(`${w.urls.vault}/release`, 'POST', body);

async function overlappingReleases(bodies: unknown[], otherDecision: 'retry' | 'refused') {
  const decided = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const decisions: ReservationOutcome['kind'][] = [];
  let sent = 0;
  recordDecision = (kind) => {
    decisions.push(kind);
    if (decisions.length === bodies.length) decided.resolve();
  };
  holdDelivery = async () => {
    held.resolve();
    await resume.promise;
    sent++;
  };
  const responses = Promise.all(bodies.map(release));
  try {
    // Barriers only: either every decision is recorded and the delivery is held, or every response
    // came back first. No clock decides the outcome.
    const reached = await Promise.race([
      Promise.all([decided.promise, held.promise]).then(() => true),
      responses.then(() => false),
    ]);
    assert.ok(reached, 'release responses completed before the delivery gate');
    assert.equal(decisions.filter(kind => kind === 'reserved').length, 1, 'one new reservation before delivery');
    assert.equal(decisions.filter(kind => kind === otherDecision).length, bodies.length - 1, 'other reservation decisions before delivery');
    assert.equal(sent, 0, 'a delivery passed the gate before release');
  } finally {
    resume.resolve();
    recordDecision = undefined;
    holdDelivery = undefined;
    await responses;
  }
  assert.equal(sent, 1, 'one held delivery resumed');
  return responses;
}

/** What one order left behind: reservation rows, stored receipts, /deliver sends and provider deliveries. */
function footprint(orderId: string, deliveryId?: string) {
  const one = (sql: string, ...args: string[]) => Number((w.vaultDb.prepare(sql).get(...args) as { n: number }).n);
  const delivered = (name: 'alpha' | 'beta') =>
    deliveryId === undefined ? 0 : Number((w.providerDb[name].prepare('SELECT COUNT(*) AS n FROM deliveries WHERE delivery_id = ?').get(deliveryId) as { n: number }).n);
  return {
    reservations: one('SELECT COUNT(*) AS n FROM reservations WHERE order_id = ?', orderId),
    receipts: one('SELECT COUNT(*) AS n FROM reservations WHERE order_id = ? AND receipt_json IS NOT NULL', orderId),
    delivers: one("SELECT COUNT(*) AS n FROM outbound_requests WHERE path = '/deliver'"),
    deliveredToAlpha: delivered('alpha'),
    deliveredToBeta: delivered('beta'),
  };
}

test(`${N} overlapping identical /release calls hold delivery until all reservation decisions: one reservation, one stored receipt, byte-identical responses, one send for the deliveryId`, async () => {
  const o = await w.freshOrder();
  const quotes = [o.qa.quote, o.qb.quote];
  const acceptance = w.accept(o.mandate, o.qb.quote, quotes);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  const body = w.releaseBody({ mandate: o.mandate, quotes, acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt });
  const sendsBefore = footprint(o.orderId).delivers;

  const responses = await overlappingReleases(Array(N).fill(body), 'retry');

  assert.deepEqual(responses.map((r) => r.status), Array(N).fill(200));
  assert.equal(new Set(responses.map((r) => r.text)).size, 1, 'responses differ');
  const deliveryId = parseSigned('ReleaseReceipt', (JSON.parse(responses[0]!.text) as { receipt: unknown }).receipt).message.deliveryId;
  const f = footprint(o.orderId, deliveryId);
  assert.equal(f.reservations, 1);
  assert.equal(f.receipts, 1);
  assert.equal(f.delivers - sendsBefore, 1, '/deliver sends');
  assert.equal(f.deliveredToBeta, 1);
  assert.equal(f.deliveredToAlpha, 0);
});

test(`${N} competing /release calls hold delivery until all reservation decisions: one 200, the rest 409 ORDER_RESERVED with identical bytes, one send; the winner's retries return its bytes`, async () => {
  const o = await w.freshOrder();
  const quotes = [o.qa.quote, o.qb.quote];
  // Twenty distinct acceptances, alternating the two compliant quotes, one second apart.
  const bodies = Array.from({ length: N }, (_, i) => {
    w.clock.advance(1n);
    const q = i % 2 === 0 ? o.qa : o.qb;
    const acceptance = w.accept(o.mandate, q.quote, quotes);
    const request = w.requestFor(acceptance, ALLOWED, q.opening.quoteFieldsSalt);
    return w.releaseBody({ mandate: o.mandate, quotes, acceptance, request, names: ALLOWED, quoteFieldsSalt: q.opening.quoteFieldsSalt });
  });
  assert.equal(new Set(bodies.map((b) => JSON.stringify(b.acceptance))).size, N, 'acceptances are distinct');
  const sendsBefore = footprint(o.orderId).delivers;

  const responses = await overlappingReleases(bodies, 'refused');

  const won = responses.flatMap((r, i) => (r.status === 200 ? [i] : []));
  assert.equal(won.length, 1, `one winning response: ${JSON.stringify(responses.map((r) => [r.status, r.status === 409 ? '' : r.text]))}`);
  const losers = responses.filter((r) => r.status !== 200);
  assert.ok(losers.every((r) => r.status === 409 && JSON.parse(r.text).code === 'ORDER_RESERVED'), 'unexpected refusal');
  assert.equal(new Set(losers.map((r) => r.text)).size, 1, 'refusals differ');

  const winner = responses[won[0]!]!;
  const deliveryId = parseSigned('ReleaseReceipt', (JSON.parse(winner.text) as { receipt: unknown }).receipt).message.deliveryId;
  const f = footprint(o.orderId, deliveryId);
  assert.equal(f.reservations, 1);
  assert.equal(f.receipts, 1);
  assert.equal(f.delivers - sendsBefore, 1, '/deliver sends');
  assert.equal(f.deliveredToAlpha + f.deliveredToBeta, 1);

  const retries = await Promise.all(Array.from({ length: N }, () => release(bodies[won[0]!])));
  assert.ok(retries.every((r) => r.status === 200 && r.text === winner.text), 'a retry of the winning call returned other bytes');
  assert.deepEqual(footprint(o.orderId, deliveryId), f, 'retries changed the footprint');
});
