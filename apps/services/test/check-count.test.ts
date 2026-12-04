// The provider's directory check runs once per delivery, and only once its clock is in range.
// Through the real HTTP routes, two orders are released to beta; each is verified first with the
// clock out of range (503 CLOCK_OUT_OF_RANGE), then in range, then again. The matcher's own
// invocation count and the stored check counter each rise by exactly one per delivery, two in all,
// and each retry returns the stored bytes.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { MAX_SECONDS } from '../src/clock.ts';
import { matcherInvocations } from '../src/provider/directory.ts';
import { checkCount } from '../src/provider/store.ts';
import { ALLOWED, startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
before(async () => {
  w = await startWorld();
});
after(() => w.close());

async function releasedToBeta() {
  const o = await w.freshOrder();
  const quotes = [o.qa.quote, o.qb.quote];
  const acceptance = w.accept(o.mandate, o.qb.quote, quotes);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  const r = await w.call(`${w.urls.vault}/release`, 'POST', w.releaseBody({ mandate: o.mandate, quotes, acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }));
  assert.equal(r.status, 200, r.text);
  return JSON.parse(r.text).receipt as unknown;
}

test('two deliveries, each verified with the clock out of range, then in range, then again: the matcher runs once per delivery and the check counter rises by one per delivery', async () => {
  const receipts = [await releasedToBeta(), await releasedToBeta()];
  const before = { matcher: matcherInvocations(), checks: checkCount(w.providerDb.beta) };
  for (const [i, receipt] of receipts.entries()) {
    const saved = w.clock.nowSeconds();
    w.clock.advance(MAX_SECONDS + 1n - saved);
    let refused;
    try {
      refused = await w.call(`${w.urls.beta}/verify`, 'POST', { receipt });
    } finally {
      w.clock.advance(saved - w.clock.nowSeconds());
    }
    assert.deepEqual({ status: refused.status, body: JSON.parse(refused.text) }, { status: 503, body: { code: 'CLOCK_OUT_OF_RANGE' } }, `delivery ${i}`);
    assert.deepEqual([matcherInvocations() - before.matcher, checkCount(w.providerDb.beta) - before.checks], [BigInt(i), BigInt(i)], `delivery ${i}: after the refusal`);

    const first = await w.call(`${w.urls.beta}/verify`, 'POST', { receipt });
    assert.equal(first.status, 200, first.text);
    const again = await w.call(`${w.urls.beta}/verify`, 'POST', { receipt });
    assert.equal(again.text, first.text, `delivery ${i}: the retry returned other bytes`);
    assert.deepEqual([matcherInvocations() - before.matcher, checkCount(w.providerDb.beta) - before.checks], [BigInt(i + 1), BigInt(i + 1)], `delivery ${i}: after the check and its retry`);
  }
});
