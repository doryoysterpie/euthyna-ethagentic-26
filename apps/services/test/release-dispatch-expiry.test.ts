// The mandate deadline is enforced where the value leaves: a clock that moves one second on every
// read is started at each point from twelve seconds before the mandate's expiry up to the expiry
// itself, so time crosses the deadline at every step of a release in turn. No /deliver is ever
// logged after the expiry; a release refused for expiry after its reservation sends no field byte
// and leaves the row RESERVED.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Clock } from '../src/clock.ts';
import { setQuotePolicy } from '../src/provider/service.ts';
import { createOutboundClient } from '../src/vault/outbound.ts';
import { handleRelease } from '../src/vault/release.ts';
import { readReservation } from '../src/vault/reservations.ts';
import { ALLOWED, startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
before(async () => {
  w = await startWorld();
  // Beta's quotes outlive the mandate, so only the mandate deadline can stop a release.
  setQuotePolicy(w.providerDb.beta, { fee: '4000000', requiredFields: ALLOWED, quoteTtlSeconds: 7200 });
});
after(() => w.close());

/** A clock that returns `start`, then one second more on each later read. */
function ticking(start: bigint): Clock {
  let now = start;
  return { nowSeconds: () => now++ };
}

const delivers = () =>
  w.vaultDb.prepare("SELECT id, sent_at, body_bytes FROM outbound_requests WHERE path = '/deliver' ORDER BY id").all() as Array<{ id: number; sent_at: number; body_bytes: number }>;
const betaDeliveries = () => Number((w.providerDb.beta.prepare('SELECT COUNT(*) AS n FROM deliveries').get() as { n: number }).n);

test('a clock crossing the mandate expiry at any point of a release never lets a /deliver leave after the expiry; a refusal after reservation sends nothing and leaves the row RESERVED', async () => {
  const seen = { sent: 0, refusedAfterReservation: 0 };
  for (let k = 12n; k >= 0n; k--) {
    const o = await w.freshOrder();
    const quotes = [o.qa.quote, o.qb.quote];
    const acceptance = w.accept(o.mandate, o.qb.quote, quotes);
    const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
    const body = JSON.parse(JSON.stringify(w.releaseBody({ mandate: o.mandate, quotes, acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt })));
    const expiry = o.mandate.message.expiry;
    const clock = ticking(expiry - k);
    // The providers read the world clock: set it to the expiry, so their acknowledgement is never dated before the reservation.
    w.clock.advance(expiry - w.clock.nowSeconds());
    const sendsBefore = delivers().length;
    const deliveredBefore = betaDeliveries();

    const res = await handleRelease({ db: w.vaultDb, clock, domain: w.domain, pinned: w.pinned, outbound: createOutboundClient(w.vaultDb, clock), releaseKey: w.keys.release }, body);

    const sent = delivers().slice(sendsBefore);
    for (const s of sent) assert.ok(BigInt(s.sent_at) <= expiry, `start expiry-${k}: a /deliver of ${s.body_bytes} bytes was logged at expiry+${BigInt(s.sent_at) - expiry}`);
    const row = readReservation(w.vaultDb, o.orderId);
    if (res.status === 200) {
      seen.sent++;
      assert.equal(sent.length, 1);
      assert.equal(row?.state, 'DELIVERED');
    } else {
      assert.deepEqual({ status: res.status, body: JSON.parse(res.body) }, { status: 403, body: { code: 'MANDATE_EXPIRED' } }, `start expiry-${k}`);
      assert.equal(sent.length, 0, `start expiry-${k}: refused, yet a /deliver was sent`);
      assert.equal(betaDeliveries(), deliveredBefore, `start expiry-${k}: refused, yet beta stored a delivery`);
      if (row !== undefined) {
        seen.refusedAfterReservation++;
        assert.equal(row.state, 'RESERVED', `start expiry-${k}`);
        assert.equal(row.receiptJson, null);
      }
    }
  }
  assert.ok(seen.sent > 0, 'no start point released');
  assert.ok(seen.refusedAfterReservation > 0, 'no start point crossed the expiry after the reservation');
});
