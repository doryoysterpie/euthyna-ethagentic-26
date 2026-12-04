import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { commitFieldSet, type FieldName } from '@euthyna/shared';
import { generatePrivateKey } from 'viem/accounts';
import { setQuotePolicy } from '../src/provider/service.ts';
import { signRecord } from '../src/records/wire.ts';
import { createOutboundClient } from '../src/vault/outbound.ts';
import { handleRelease } from '../src/vault/release.ts';
import { readReservation } from '../src/vault/reservations.ts';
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
// Check f: an acceptance signed after the quote expired is refused before any reservation step.

test('QUOTE_EXPIRED: acceptedAt after quoteExpiry on a fresh request, while the service clock is before quoteExpiry', async () => {
  const o = await w.freshOrder();
  const late = o.qb.quote.message.quoteExpiry + 1n;
  assert.ok(w.clock.nowSeconds() <= o.qb.quote.message.quoteExpiry);
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote], { acceptedAt: late });
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt, { requestedAt: late });
  await assertRefusedWithoutEffect(
    w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }),
    403,
    'QUOTE_EXPIRED',
  );
});

test('QUOTE_EXPIRED: acceptedAt after quoteExpiry on a fresh request whose requestedAt is later than the service clock', async () => {
  const o = await w.freshOrder();
  const acceptedAt = o.qb.quote.message.quoteExpiry + 1n;
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote], { acceptedAt });
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt, { requestedAt: acceptedAt + 100n });
  assert.ok(request.message.requestedAt > w.clock.nowSeconds());
  await assertRefusedWithoutEffect(
    w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }),
    403,
    'QUOTE_EXPIRED',
  );
});

test('QUOTE_EXPIRED: acceptedAt after quoteExpiry while the first delivery for the order is held short of acknowledgement', async () => {
  const o = await w.freshOrder();
  const quotes = [o.qa.quote, o.qb.quote];
  const first = w.accept(o.mandate, o.qb.quote, quotes);
  const firstRequest = w.requestFor(first, ALLOWED, o.qb.opening.quoteFieldsSalt);

  // The first release goes out through a transport that holds /deliver until `let go` is called.
  let letGo!: () => void;
  const gate = new Promise<void>((ok) => (letGo = ok));
  let held = 0;
  let reachedTransport!: () => void;
  const atTransport = new Promise<void>((ok) => (reachedTransport = ok));
  const holding = (async (url: URL | string, init?: RequestInit) => {
    held++;
    reachedTransport();
    await gate;
    return fetch(url, init);
  }) as typeof fetch;
  const pending = handleRelease(
    { db: w.vaultDb, clock: w.clock, domain: w.domain, pinned: w.pinned, outbound: createOutboundClient(w.vaultDb, w.clock, holding), releaseKey: w.keys.release },
    JSON.parse(JSON.stringify(w.releaseBody({ mandate: o.mandate, quotes, acceptance: first, request: firstRequest, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }))),
  );
  await atTransport;
  const row = () => ({ ...(w.vaultDb.prepare('SELECT * FROM reservations WHERE order_id = ?').get(o.orderId) as object) });
  assert.equal(readReservation(w.vaultDb, o.orderId)?.state, 'RESERVED');
  const rowBefore = row();
  const countsBefore = w.counts();

  const late = o.qb.quote.message.quoteExpiry + 1n;
  assert.ok(w.clock.nowSeconds() <= o.qb.quote.message.quoteExpiry);
  const acceptance = w.accept(o.mandate, o.qb.quote, quotes, { acceptedAt: late });
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt, { requestedAt: late });
  const res = await release(w.releaseBody({ mandate: o.mandate, quotes, acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }));
  assert.deepEqual({ status: res.status, body: JSON.parse(res.text) }, { status: 403, body: { code: 'QUOTE_EXPIRED' } });
  assert.deepEqual(row(), rowBefore, 'the late acceptance changed the reservation row');
  assert.deepEqual(w.counts(), countsBefore, 'the late acceptance reached a provider or the outbound log');
  assert.equal(held, 1, 'the late acceptance reached the held transport');

  letGo();
  const done = await pending;
  assert.equal(done.status, 200, done.body);
  assert.equal(readReservation(w.vaultDb, o.orderId)?.state, 'DELIVERED');
});

// ---------------------------------------------------------------------------------------------
// Check d: the requested field set must be the winning quote's own field set.

async function withNames(names: FieldName[]) {
  const o = await w.freshOrder();
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  const request = w.requestFor(acceptance, names, o.qb.opening.quoteFieldsSalt);
  return w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt });
}

test('FIELD_SET_MISMATCH on /release: a permitted field set of the same size that is not the quote\'s field set', async () => {
  // A quote policy must name both check inputs, and the bank permits only those two, so no honest
  // quote can differ from a permitted set of its size. Beta signs a quote for vendor_id and
  // vendor_name instead; the request names the two permitted fields under the same salt.
  const o = await w.freshOrder();
  const salt = o.qb.opening.quoteFieldsSalt;
  const quote = signRecord(w.domain, 'QuoteEnvelope', { ...o.qb.quote.message, requiredFieldsCommit: commitFieldSet(salt, ['vendor_id', 'vendor_name']), requiredFieldCount: 2 }, w.keys.beta);
  const acceptance = w.accept(o.mandate, quote, [o.qa.quote, quote]);
  const request = w.requestFor(acceptance, ALLOWED, salt);
  await assertRefusedWithoutEffect(w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: salt }), 403, 'FIELD_SET_MISMATCH');
});

test('OPENING_MISMATCH on /release: duplicate names whose commitment matches the quote', async () => {
  await assertRefusedWithoutEffect(await withNames(['vendor_id', 'payee_account_ref', 'vendor_id']), 403, 'OPENING_MISMATCH');
});

// ---------------------------------------------------------------------------------------------
// Check a: forged signatures on the mandate, the acceptance and the winning quote.

test('BAD_SIGNATURE: a mandate signed by a key other than the bank\'s', async () => {
  const o = await w.freshOrder();
  const forged = signRecord(w.domain, 'Mandate', o.mandate.message, generatePrivateKey());
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  await assertRefusedWithoutEffect(
    w.releaseBody({ mandate: forged, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }),
    401,
    'BAD_SIGNATURE',
  );
});

test('BAD_SIGNATURE: an acceptance signed by a key other than the mandate\'s buyer', async () => {
  const o = await w.freshOrder();
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote], {}, generatePrivateKey());
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  await assertRefusedWithoutEffect(
    w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }),
    401,
    'BAD_SIGNATURE',
  );
});

test('BAD_SIGNATURE: a winning quote signed by a key other than its providerSigner', async () => {
  const o = await w.freshOrder();
  const forged = w.forgeQuote(o.qb.quote.message, generatePrivateKey());
  const acceptance = w.accept(o.mandate, forged, [o.qa.quote, forged]);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  await assertRefusedWithoutEffect(
    w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, forged], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }),
    401,
    'BAD_SIGNATURE',
  );
});
