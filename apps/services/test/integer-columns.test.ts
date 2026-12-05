// Every integer column is read as bigint and every integer a route returns is a decimal string.
// With the clock at 2^53 and at 2^63 - 1 less the mandate TTL (the mandate then expires at exactly
// 2^63 - 1, the latest time any record may hold), a release reserves, a retry reads its reservation back
// after the provider was unreachable, and the status route reports the time the result was
// recorded, each through the real HTTP routes, with every stored time exactly the clock's value.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { manualClock, MAX_SECONDS } from '../src/clock.ts';
import { readReservation } from '../src/vault/reservations.ts';
import { ALLOWED, startWorld } from './world.ts';

// The latest clock a whole order can run at: the mandate (3,600 seconds) then expires at exactly 2^63 - 1.
for (const [label, t] of [['2^53', 1n << 53n], ['2^63 - 1 less the 3,600-second mandate TTL', MAX_SECONDS - 3600n]] as const) {
  test(`with the clock at ${label}: reservation, retry and status keep the time exactly`, async () => {
    const w = await startWorld({ clock: manualClock(t) });
    try {
      const o = await w.freshOrder();
      const quotes = [o.qa.quote, o.qb.quote];
      const acceptance = w.accept(o.mandate, o.qb.quote, quotes);
      const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
      const body = w.releaseBody({ mandate: o.mandate, quotes, acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt });

      // The first release reserves and finds beta unreachable.
      const beta = w.pinned.providers.beta.signer.toLowerCase();
      const { base_url: saved } = w.vaultDb.prepare('SELECT base_url FROM routes WHERE provider_signer = ?').get(beta) as { base_url: string };
      w.vaultDb.prepare('UPDATE routes SET base_url = ? WHERE provider_signer = ?').run('http://127.0.0.1:1', beta);
      const first = await w.call(`${w.urls.vault}/release`, 'POST', body);
      w.vaultDb.prepare('UPDATE routes SET base_url = ? WHERE provider_signer = ?').run(saved, beta);
      assert.deepEqual({ status: first.status, body: JSON.parse(first.text) }, { status: 502, body: { code: 'PROVIDER_UNREACHABLE' } });
      const reserved = readReservation(w.vaultDb, o.orderId)!;
      assert.deepEqual([reserved.state, reserved.authorizedAt], ['RESERVED', t]);

      // The retry reads the reservation back, finds no delivery and resends.
      const retry = await w.call(`${w.urls.vault}/release`, 'POST', body);
      assert.equal(retry.status, 200, retry.text);
      const receipt = JSON.parse(retry.text).receipt.message;
      assert.deepEqual([receipt.authorizedAt, receipt.releasedAt], [`${t}`, `${t}`]);
      const delivered = readReservation(w.vaultDb, o.orderId)!;
      assert.deepEqual([delivered.state, delivered.authorizedAt], ['DELIVERED', t]);
      const sends = w.vaultDb.prepare('SELECT method, sent_at, state FROM outbound_requests ORDER BY id');
      sends.setReadBigInts(true);
      assert.deepEqual(sends.all().map((r) => ({ ...r })), [
        { method: 'POST', sent_at: t, state: 'DISPATCHED' },
        { method: 'GET', sent_at: t, state: 'DISPATCHED' },
        { method: 'POST', sent_at: t, state: 'DISPATCHED' },
      ]);

      // The status route reports the recorded time as a decimal string.
      const v = await w.call(`${w.urls.beta}/verify`, 'POST', { receipt: JSON.parse(retry.text).receipt });
      assert.equal(v.status, 200, v.text);
      const r = await w.call(`${w.urls.vault}/orders/${o.orderId}/result`, 'POST', JSON.parse(v.text));
      assert.equal(r.status, 200, r.text);
      const status = await w.call(`${w.urls.vault}/orders/${o.orderId}/status`, 'GET');
      assert.equal(status.status, 200, status.text);
      assert.equal(JSON.parse(status.text).updatedAt, `${t}`);
      const counter = await w.call(`${w.urls.vault}/ops/outbound-count`, 'GET');
      assert.deepEqual(JSON.parse(counter.text), { count: 3, pending: 0, indeterminate: 0 });
    } finally {
      w.close();
    }
  });
}
