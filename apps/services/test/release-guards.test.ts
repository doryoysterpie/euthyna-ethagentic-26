import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { serve, type ServerType } from '@hono/node-server';
import type { DeliveryAck } from '@euthyna/shared';
import { Hono } from 'hono';
import type { Hex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { digestOf, parseSigned, signedToWire, signRecord } from '../src/records/wire.ts';
import { readReservation } from '../src/vault/reservations.ts';
import { seedRoutes } from '../src/vault/routes.ts';
import { ALLOWED, startWorld, storeChange } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
before(async () => {
  w = await startWorld();
});
after(() => w.close());

const release = (body: unknown) => w.call(`${w.urls.vault}/release`, 'POST', body);

async function assertRefusedWithoutEffect(body: unknown, status: number, code: string) {
  const before = w.snapshot();
  const sent = w.transported.length;
  const res = await release(body);
  assert.equal(res.status, status, res.text);
  assert.deepEqual(JSON.parse(res.text), { code });
  assert.deepEqual(storeChange(before, w.snapshot()), {}, 'a refusal changed a stored row');
  assert.equal(w.transported.length, sent, 'a refusal sent a request');
}

// ---------------------------------------------------------------------------------------------
// A dishonest provider: beta's route points at a stand-in that returns a bad acknowledgement.

type AckTamper = { signingKey?: Hex; change?: Partial<DeliveryAck> };

async function withDishonestBeta<T>(tamper: AckTamper, run: () => Promise<T>): Promise<T> {
  const app = new Hono();
  app.get('/deliveries/:id/ack', (c) => c.json({ code: 'NO_DELIVERY' }, 404));
  app.post('/deliver', async (c) => {
    const p = (await c.req.json()) as { mandate: unknown; releaseRequest: unknown; deliveryId: Hex };
    const mandate = parseSigned('Mandate', p.mandate).message;
    const request = parseSigned('ReleaseRequest', p.releaseRequest).message;
    const honest: DeliveryAck = {
      orderId: mandate.orderId,
      deliveryId: p.deliveryId,
      releaseRequestHash: digestOf(w.domain, 'ReleaseRequest', request),
      releasedFieldsCommit: request.requestedFieldsCommit,
      recordCommitment: mandate.recordCommitment,
      ackedAt: w.clock.nowSeconds(),
    };
    const ack = signRecord(w.domain, 'DeliveryAck', { ...honest, ...tamper.change }, tamper.signingKey ?? w.keys.beta);
    return c.json(signedToWire('DeliveryAck', ack));
  });
  const { server, url } = await new Promise<{ server: ServerType; url: string }>((resolve) => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info: AddressInfo) =>
      resolve({ server: s, url: `http://127.0.0.1:${info.port}` }),
    );
  });
  const routes = (betaUrl: string) => [
    { providerSigner: w.pinned.providers.alpha.signer, baseUrl: w.urls.alpha, payoutAddress: w.pinned.providers.alpha.payout },
    { providerSigner: w.pinned.providers.beta.signer, baseUrl: betaUrl, payoutAddress: w.pinned.providers.beta.payout },
  ];
  seedRoutes(w.vaultDb, routes(url));
  try {
    return await run();
  } finally {
    seedRoutes(w.vaultDb, routes(w.urls.beta));
    server.close();
  }
}

const OTHER = `0x${'ab'.repeat(32)}` as Hex;
const DISHONEST: Array<[string, AckTamper]> = [
  ['signed by a key other than the provider\'s', { signingKey: generatePrivateKey() }],
  ['a different releasedFieldsCommit', { change: { releasedFieldsCommit: OTHER } }],
  ['a different recordCommitment', { change: { recordCommitment: OTHER } }],
  ['a deliveryId that does not match', { change: { deliveryId: OTHER } }],
  ['ackedAt before authorizedAt', { change: { ackedAt: 1_000n } }],
];

for (const [label, tamper] of DISHONEST) {
  test(`a dishonest acknowledgement (${label}) is refused: no receipt, the reservation stays RESERVED`, async () => {
    const o = await w.freshOrder();
    const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
    const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
    const body = w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt });
    await withDishonestBeta(tamper, async () => {
      const first = await release(body);
      assert.equal(first.status, 502, first.text);
      assert.equal(JSON.parse(first.text).code, 'BAD_ACK');
      assert.ok(!first.text.includes('receipt'));
      const row = readReservation(w.vaultDb, o.orderId);
      assert.equal(row?.state, 'RESERVED');
      assert.equal(row?.receiptJson, null);
      assert.equal(row?.ackJson, null);

      // An identical retry meets the same provider: still refused, row unchanged.
      const retry = await release(body);
      assert.equal(JSON.parse(retry.text).code, 'BAD_ACK');
      assert.deepEqual(readReservation(w.vaultDb, o.orderId), row);
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Signed-time order before a first reservation: issuedAt <= quotedAt <= acceptedAt <= requestedAt <= now.

test('TIMESTAMP_ORDER: a quote signed before the mandate was issued', async () => {
  const o = await w.freshOrder();
  const quote = w.forgeQuote({ ...o.qb.quote.message, quotedAt: o.mandate.message.issuedAt - 1n }, w.keys.beta);
  const acceptance = w.accept(o.mandate, quote, [o.qa.quote, quote]);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  await assertRefusedWithoutEffect(
    w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }),
    403,
    'TIMESTAMP_ORDER',
  );
});

test('TIMESTAMP_ORDER: an acceptance signed before the quote', async () => {
  const o = await w.freshOrder();
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote], { acceptedAt: o.qb.quote.message.quotedAt - 1n });
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  await assertRefusedWithoutEffect(
    w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }),
    403,
    'TIMESTAMP_ORDER',
  );
});

test('TIMESTAMP_ORDER: a release request signed before the acceptance', async () => {
  const o = await w.freshOrder();
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt, { requestedAt: acceptance.message.acceptedAt - 1n });
  await assertRefusedWithoutEffect(
    w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }),
    403,
    'TIMESTAMP_ORDER',
  );
});

test('TIMESTAMP_ORDER: a release request signed later than the service clock', async () => {
  const o = await w.freshOrder();
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt, { requestedAt: w.clock.nowSeconds() + 1n });
  await assertRefusedWithoutEffect(
    w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }),
    403,
    'TIMESTAMP_ORDER',
  );
});

// ---------------------------------------------------------------------------------------------
// Fees: the agreed fee must equal the quoted fee, and the quoted fee must not exceed the mandate cap.
// The service reports both as FEE_MISMATCH.

test('FEE_MISMATCH: an agreed fee that differs from the quoted fee, within the cap', async () => {
  const o = await w.freshOrder();
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote], { agreedFee: o.qb.quote.message.fee + 500_000n });
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  assert.ok(acceptance.message.agreedFee <= o.mandate.message.maxFee);
  await assertRefusedWithoutEffect(
    w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }),
    403,
    'FEE_MISMATCH',
  );
});

test('FEE_MISMATCH: a quoted and agreed fee above the mandate cap', async () => {
  const o = await w.freshOrder();
  const quote = w.forgeQuote({ ...o.qb.quote.message, fee: o.mandate.message.maxFee + 1n }, w.keys.beta);
  const acceptance = w.accept(o.mandate, quote, [o.qa.quote, quote]);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  assert.equal(acceptance.message.agreedFee, quote.message.fee);
  await assertRefusedWithoutEffect(
    w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }),
    403,
    'FEE_MISMATCH',
  );
});
