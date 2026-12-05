// checkRelease on each binding and lookup the HTTP-level tests do not isolate: a request that does
// not parse, an acceptance that selects no presented quote, a Mandate for an order the vault never
// created, each orderId and mandateHash binding broken on its own, and an unknown field name.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { commitFieldSet, type FieldName } from '@euthyna/shared';
import type { Hex } from 'viem';
import { checkRelease, parseReleaseBody } from '../src/vault/release-checks.ts';
import { digestOf, WireError } from '../src/records/wire.ts';
import { ALLOWED, startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
before(async () => {
  w = await startWorld();
});
after(() => w?.close());

const OTHER = `0x${'77'.repeat(32)}` as Hex;
const check = (raw: unknown) => checkRelease({ db: w.vaultDb, domain: w.domain, pinned: w.pinned }, raw);
const code = (raw: unknown) => {
  const r = check(raw);
  return r.ok ? 'OK' : `${r.status} ${r.code}`;
};

async function betaParts() {
  const o = await w.freshOrder();
  const salt = o.qb.opening.quoteFieldsSalt;
  const body = (acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]), request = w.requestFor(acceptance, ALLOWED, salt), quotes = [o.qa.quote, o.qb.quote], mandate = o.mandate, names: string[] = ALLOWED) =>
    w.releaseBody({ mandate, quotes, acceptance, request, names, quoteFieldsSalt: salt });
  return { ...o, salt, body };
}

test('the baseline body passes every check', async () => {
  const o = await betaParts();
  assert.equal(code(o.body()), 'OK');
});

test('a body that does not parse is refused 400 MALFORMED_REQUEST', () => {
  assert.equal(code({}), '400 MALFORMED_REQUEST');
  assert.equal(code(null), '400 MALFORMED_REQUEST');
});

test('an acceptance that selects a quote not presented is refused 403 BINDING_MISMATCH', async () => {
  const o = await betaParts();
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  assert.equal(code(o.body(acceptance, undefined, [o.qa.quote])), '403 BINDING_MISMATCH');
});

test('a bank-signed Mandate for an order the vault never created is refused 403 UNKNOWN_MANDATE', async () => {
  const o = await betaParts();
  const mandate = w.signMandate({ ...o.mandate.message, orderId: OTHER });
  const acceptance = w.accept(mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  assert.equal(code(o.body(acceptance, w.requestFor(acceptance, ALLOWED, o.salt), undefined, mandate)), '403 UNKNOWN_MANDATE');
});

test('each orderId and mandateHash binding broken on its own is refused 403 BINDING_MISMATCH', async () => {
  const o = await betaParts();
  const cases: Record<string, () => unknown> = {
    'quote orderId': () => {
      const q = w.forgeQuote({ ...o.qb.quote.message, orderId: OTHER }, w.keys.beta);
      const a = w.accept(o.mandate, q, [o.qa.quote, q]);
      return o.body(a, undefined, [o.qa.quote, q]);
    },
    'quote mandateHash': () => {
      const q = w.forgeQuote({ ...o.qb.quote.message, mandateHash: OTHER }, w.keys.beta);
      const a = w.accept(o.mandate, q, [o.qa.quote, q]);
      return o.body(a, undefined, [o.qa.quote, q]);
    },
    'acceptance orderId': () => o.body(w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote], { orderId: OTHER })),
    'acceptance mandateHash': () => o.body(w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote], { mandateHash: OTHER })),
    'request orderId': () => {
      const a = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
      return o.body(a, w.requestFor(a, ALLOWED, o.salt, { orderId: OTHER }));
    },
    'request acceptanceHash': () => {
      const a = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
      return o.body(a, w.requestFor(a, ALLOWED, o.salt, { acceptanceHash: OTHER }));
    },
  };
  for (const [name, make] of Object.entries(cases)) assert.equal(code(make()), '403 BINDING_MISMATCH', name);
  assert.notEqual(digestOf(w.domain, 'Mandate', o.mandate.message), OTHER);
});

test('a requested name that is not an invoice field is refused 403 OPENING_MISMATCH, even when the commitment opens to it', async () => {
  const o = await betaParts();
  const a = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  const names = [ALLOWED[0]!, 'not_a_field'];
  assert.equal(code(o.body(a, w.requestFor(a, ALLOWED, o.salt, { requestedFieldsCommit: commitFieldSet(o.salt, names as FieldName[]) }), undefined, undefined, names)), '403 OPENING_MISMATCH');
});

test('release accepts equal signed times, a quote at expiry and a fee at the mandate cap', async () => {
  const { mandate, qa, qb } = await w.freshOrder();
  const at = mandate.message.issuedAt;
  const quote = w.forgeQuote({ ...qb.quote.message, fee: mandate.message.maxFee, quotedAt: at, quoteExpiry: at }, w.keys.beta);
  const quotes = [qa.quote, quote];
  const acceptance = w.accept(mandate, quote, quotes, { acceptedAt: at });
  const quoteFieldsSalt = qb.opening.quoteFieldsSalt;
  const request = w.requestFor(acceptance, ALLOWED, quoteFieldsSalt, { requestedAt: at });
  const result = check(w.releaseBody({ mandate, quotes, acceptance, request, names: ALLOWED, quoteFieldsSalt }));
  assert.ok(result.ok, 'equal signed limits were refused');
  assert.ok(result.winning.message.fee === mandate.message.maxFee, 'wrong quote was selected at the cap');
});

test('the selected hash must name one of the two correctly bound quotes', async () => {
  const o = await betaParts();
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote], { selectedQuoteHash: OTHER });
  assert.equal(code(o.body(acceptance)), '403 BINDING_MISMATCH', 'missing winner was accepted');
});

test('the signed considered root must match both correctly bound quotes', async () => {
  const o = await betaParts();
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qb.quote]);
  assert.equal(code(o.body(acceptance)), '403 BINDING_MISMATCH', 'wrong considered root was accepted');
});

test('the selected quote count must match its otherwise valid field opening', async () => {
  const o = await betaParts();
  const quote = w.forgeQuote({ ...o.qb.quote.message, requiredFieldCount: o.qb.quote.message.requiredFieldCount + 1 }, w.keys.beta);
  const quotes = [o.qa.quote, quote];
  const acceptance = w.accept(o.mandate, quote, quotes);
  assert.equal(code(o.body(acceptance, undefined, quotes)), '403 FIELD_SET_MISMATCH', 'wrong field count was accepted');
});

test('release parsing refuses non-string and padded quote salts with the wire error', async () => {
  const { body } = await betaParts();
  const valid = body();
  const salt = valid.quoteFieldsSalt;
  for (const malformed of [[salt], 'x' + salt, salt + 'x']) {
    let error: unknown;
    try {
      parseReleaseBody({ ...valid, quoteFieldsSalt: malformed });
    } catch (caught) {
      error = caught;
    }
    assert.ok(error instanceof WireError && error.message === 'quoteFieldsSalt must be bytes32',
      'invalid salt missed its wire error');
  }
});
