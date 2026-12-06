// The exchange deadline at the release level. While the provider's answer never finishes, a release
// and an overlapping identical release both end within the deadline with a retryable refusal, the
// row stays RESERVED, and the in-flight guard is released: a later identical release, with the
// provider answering, completes with 200. The later release goes through a second outbound client,
// made before the first two releases, whose deadline is the default, so a slow machine cannot make
// the provider's real answer miss the 300 ms deadline the stalled exchanges are tested against.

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

test('a provider answer that never finishes: both overlapping releases end with a retryable refusal, the row stays RESERVED, and a later release completes', { timeout: 60_000 }, async () => {
  const o = await w.freshOrder();
  const quotes = [o.qa.quote, o.qb.quote];
  const acceptance = w.accept(o.mandate, o.qb.quote, quotes);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  const body = () => JSON.parse(JSON.stringify(w.releaseBody({ mandate: o.mandate, quotes, acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt })));

  let stall = true;
  const calls: string[] = [];
  const transport = (async (url: URL | string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${new URL(String(url)).pathname}`);
    if (!stall) return fetch(url, init);
    // Headers arrive, then part of the body, then nothing; the abort signal is ignored.
    return new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"ack":')) }));
  }) as typeof fetch;
  const deps = { db: w.vaultDb, clock: w.clock, domain: w.domain, pinned: w.pinned, outbound: createOutboundClient(w.vaultDb, w.clock, transport, { timeoutMs: 300 }), releaseKey: w.keys.release };
  const answering = { ...deps, outbound: createOutboundClient(w.vaultDb, w.clock, transport) };

  const t0 = performance.now();
  const [first, second] = await Promise.all([handleRelease(deps, body()), handleRelease(deps, body())]);
  const elapsed = performance.now() - t0;
  assert.deepEqual(
    [first, second].map((r) => ({ status: r.status, body: JSON.parse(r.body) })),
    [
      { status: 502, body: { code: 'PROVIDER_UNREACHABLE' } },
      { status: 503, body: { code: 'ACK_LOOKUP_FAILED' } },
    ],
  );
  assert.ok(elapsed < 10_000, `the two releases took ${elapsed} ms`);
  assert.deepEqual(calls, [`POST /deliver`, `GET /deliveries/${readReservation(w.vaultDb, o.orderId)!.deliveryId}/ack`], 'the overlapping release sent while the first was in flight');
  assert.equal(readReservation(w.vaultDb, o.orderId)?.state, 'RESERVED');

  stall = false;
  const third = await handleRelease(answering, body());
  assert.equal(third.status, 200, third.body);
  assert.equal(readReservation(w.vaultDb, o.orderId)?.state, 'DELIVERED');
});
