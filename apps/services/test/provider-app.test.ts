// The provider's HTTP surface: /health, the JSON content type on every answer, and the stored
// acknowledgement lookup for a delivery that exists and one that does not.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ALLOWED, startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
before(async () => {
  w = await startWorld();
});
after(() => w?.close());

test('/health names the provider', async () => {
  for (const name of ['alpha', 'beta'] as const) {
    const res = await fetch(`${w.urls[name]}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { service: `provider-${name}`, ok: true });
  }
});

test('/quote, /deliver and /verify answer with a JSON content type, refusals included', async () => {
  for (const path of ['/quote', '/deliver', '/verify']) {
    const res = await fetch(`${w.urls.beta}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.match(res.headers.get('content-type') ?? '', /^application\/json/, path);
    await res.text();
  }
});

test('the stored acknowledgement is returned byte for byte as JSON; an unknown delivery is 404 NO_DELIVERY', async () => {
  const o = await w.freshOrder();
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  const body = w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt });
  const rel = await w.call(`${w.urls.vault}/release`, 'POST', body);
  assert.equal(rel.status, 200, rel.text);
  const { ack } = JSON.parse(rel.text) as { ack: unknown };
  const row = w.providerDb.beta.prepare('SELECT delivery_id, ack_json FROM deliveries').all().at(-1) as { delivery_id: string; ack_json: string };

  const hit = await fetch(`${w.urls.beta}/deliveries/${row.delivery_id.toUpperCase().replace('0X', '0x')}/ack`);
  assert.equal(hit.status, 200);
  assert.match(hit.headers.get('content-type') ?? '', /^application\/json/);
  const text = await hit.text();
  assert.equal(text, row.ack_json);
  assert.deepEqual(JSON.parse(text), ack);

  const miss = await fetch(`${w.urls.beta}/deliveries/0x${'00'.repeat(32)}/ack`);
  assert.equal(miss.status, 404);
  assert.deepEqual(await miss.json(), { code: 'NO_DELIVERY' });
});
