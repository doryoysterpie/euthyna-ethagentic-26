import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { commitFieldSet, type FieldName } from '@euthyna/shared';
import { generatePrivateKey } from 'viem/accounts';
import { setQuotePolicy } from '../src/provider/service.ts';
import { signRecord } from '../src/records/wire.ts';
import { readReservation } from '../src/vault/reservations.ts';
import { ALLOWED, startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
before(async () => {
  w = await startWorld();
});
after(() => w.close());

const release = (body: unknown) => w.call(`${w.urls.vault}/release`, 'POST', body);

async function assertRefusedWithoutEffect(body: unknown, status: number, code: string) {
  const before = w.counts();
  const res = await release(body);
  assert.equal(res.status, status, res.text);
  assert.equal(JSON.parse(res.text).code, code);
  assert.deepEqual(w.counts(), before, 'a refusal changed reservations, deliveries or the outbound counter');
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

test('QUOTE_EXPIRED: acceptedAt after quoteExpiry on an order that is already reserved', async () => {
  const o = await w.freshOrder();
  const first = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  const firstRequest = w.requestFor(first, ALLOWED, o.qb.opening.quoteFieldsSalt);
  const reserved = await release(
    w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance: first, request: firstRequest, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }),
  );
  assert.equal(reserved.status, 200, reserved.text);
  // Starting state DELIVERED; the competing acceptance against a RESERVED row is in retry-states.test.ts.
  assert.equal(readReservation(w.vaultDb, o.orderId)?.state, 'DELIVERED');

  const late = o.qb.quote.message.quoteExpiry + 1n;
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote], { acceptedAt: late });
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt, { requestedAt: late });
  await assertRefusedWithoutEffect(
    w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }),
    403,
    'QUOTE_EXPIRED',
  );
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

test('FIELD_SET_MISMATCH on /release: duplicate names whose commitment matches the quote but whose count differs', async () => {
  await assertRefusedWithoutEffect(await withNames(['vendor_id', 'payee_account_ref', 'vendor_id']), 403, 'FIELD_SET_MISMATCH');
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
