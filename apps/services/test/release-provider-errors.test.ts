// The release service's answer when the provider refuses /deliver or answers with something that is
// not a signed acknowledgement: 502 with a code that says which, no receipt, the row stays RESERVED.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { readReservation } from '../src/vault/reservations.ts';
import { seedRoutes } from '../src/vault/routes.ts';
import { ALLOWED, startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
before(async () => {
  w = await startWorld();
});
after(() => w?.close());

/** Points beta's route at a stand-in whose /deliver answers `status` with `body`. */
async function withBetaAnswering(status: number, body: string, run: () => Promise<void>) {
  const server = createServer((req, res) => {
    if (req.method === 'GET') return void res.writeHead(404, { 'content-type': 'application/json' }).end('{"code":"NO_DELIVERY"}');
    req.resume();
    req.on('end', () => res.writeHead(status, { 'content-type': 'application/json' }).end(body));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const routes = (betaUrl: string) => [
    { providerSigner: w.pinned.providers.alpha.signer, baseUrl: w.urls.alpha, payoutAddress: w.pinned.providers.alpha.payout },
    { providerSigner: w.pinned.providers.beta.signer, baseUrl: betaUrl, payoutAddress: w.pinned.providers.beta.payout },
  ];
  seedRoutes(w.vaultDb, routes(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
  try {
    await run();
  } finally {
    seedRoutes(w.vaultDb, routes(w.urls.beta));
    server.close();
  }
}

async function betaRelease() {
  const o = await w.freshOrder();
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  const body = w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt });
  return { orderId: o.orderId, send: () => w.call(`${w.urls.vault}/release`, 'POST', body) };
}

const unchanged = (orderId: `0x${string}`) => {
  const row = readReservation(w.vaultDb, orderId);
  assert.equal(row?.state, 'RESERVED');
  assert.equal(row?.receiptJson, null);
};

test('a provider that refuses /deliver: 502 PROVIDER_REFUSED with its status, no receipt', async () => {
  const o = await betaRelease();
  await withBetaAnswering(500, '{"code":"INTERNAL"}', async () => {
    const res = await o.send();
    assert.equal(res.status, 502, res.text);
    assert.deepEqual(JSON.parse(res.text), { code: 'PROVIDER_REFUSED', providerStatus: 500 });
  });
  unchanged(o.orderId);
});

test('a provider whose 200 answer is not a signed acknowledgement: 502 BAD_ACK, no receipt', async () => {
  for (const answer of ['not json', '{}', '{"message":{},"signature":"0x00"}']) {
    const o = await betaRelease();
    await withBetaAnswering(200, answer, async () => {
      const res = await o.send();
      assert.equal(res.status, 502, res.text);
      assert.deepEqual(JSON.parse(res.text), { code: 'BAD_ACK' }, answer);
    });
    unchanged(o.orderId);
  }
});
