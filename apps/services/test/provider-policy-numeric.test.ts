// Every numeric field of a quote policy is checked at save time against the signed type it is
// written into: fee is the QuoteEnvelope's uint256, and quoteTtlSeconds is a positive safe integer
// whose quoteExpiry = now + quoteTtlSeconds fits the QuoteEnvelope's uint64. The save time and the
// quote time must lie in 0..2^63 - 1. A refused update throws and keeps the previous policy; every
// accepted policy yields a signed quote from /quote.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { handleQuote, setQuotePolicy, type ProviderServiceDeps } from '../src/provider/service.ts';
import { readQuotePolicy } from '../src/provider/store.ts';
import { MAX_SECONDS } from '../src/clock.ts';
import { parseSigned } from '../src/records/wire.ts';
import { startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
let directMandate: unknown;
before(async () => {
  w = await startWorld();
  directMandate = (await w.fetchMandate(w.newOrder().orderId)).wire;
});
after(() => w.close());

const MAX_UINT256 = (1n << 256n) - 1n;
const FIELDS = ['vendor_id', 'payee_account_ref'];
const policy = (fee: string, quoteTtlSeconds: unknown) => ({ fee, requiredFields: FIELDS, quoteTtlSeconds });
const db = () => w.providerDb.alpha;

async function quote() {
  const { orderId } = w.newOrder();
  const { wire } = await w.fetchMandate(orderId);
  const r = await w.call(`${w.urls.alpha}/quote`, 'POST', { mandate: wire });
  return { status: r.status, text: r.text };
}

test('a refused numeric policy throws, keeps the previous policy, and /quote still answers with the previous fee', async () => {
  const previous = policy('2000000', 600);
  setQuotePolicy(db(), previous, w.clock.nowSeconds());
  const now = w.clock.nowSeconds();
  const refused: Array<[string, unknown, bigint?]> = [
    ['fee 2^256', policy((MAX_UINT256 + 1n).toString(), 600)],
    ['fee 2^256 + 5', policy((MAX_UINT256 + 6n).toString(), 600)],
    ['fee negative', policy('-1', 600)],
    ['fee in exponent form', policy('1e3', 600)],
    ['fee as a number', { fee: 1000, requiredFields: FIELDS, quoteTtlSeconds: 600 }],
    ['TTL 2^64', policy('1', 2 ** 64)],
    ['TTL 2^53, not a safe integer', policy('1', 2 ** 53)],
    ['TTL 0', policy('1', 0)],
    ['TTL negative', policy('1', -1)],
    ['TTL fractional', policy('1', 1.5)],
    ['TTL as a string', policy('1', '600')],
    ['save time -10 with TTL 1, an expiry of -9', policy('1', 1), -10n],
    ['save time -1', policy('1', 600), -1n],
    ['save time 2^63', policy('1', 600), MAX_SECONDS + 1n],
    ['save time 2^63 - 1 with TTL 1, an expiry of 2^63', policy('1', 1), MAX_SECONDS],
    ['policy not an object', null],
  ];
  for (const [name, raw, at] of refused) {
    assert.throws(() => setQuotePolicy(db(), raw, at ?? now), Error, name);
    assert.deepEqual(readQuotePolicy(db()), previous, `${name}: the stored policy changed`);
  }
  const r = await quote();
  assert.equal(r.status, 200, r.text);
  assert.equal(parseSigned('QuoteEnvelope', JSON.parse(r.text).quote).message.fee, 2000000n);
});

test('each boundary policy that is accepted yields a signed quote with its fee and expiry', async () => {
  const accepted: Array<[string, string, number]> = [
    ['fee 0', '0', 600],
    ['fee 2^256 - 1', MAX_UINT256.toString(), 600],
    ['TTL 1', '5', 1],
    ['TTL 2^53 - 1', '5', Number.MAX_SAFE_INTEGER],
  ];
  for (const [name, fee, ttl] of accepted) {
    setQuotePolicy(db(), policy(fee, ttl), w.clock.nowSeconds());
    const r = await quote();
    assert.equal(r.status, 200, `${name}: ${r.text}`);
    const q = parseSigned('QuoteEnvelope', JSON.parse(r.text).quote).message;
    assert.equal(q.fee, BigInt(fee), name);
    assert.equal(q.quoteExpiry, q.quotedAt + BigInt(ttl), name);
  }
});

test('of 400 generated policies, every one accepted at save time yields a quote and every one refused leaves the previous policy', () => {
  // A fixed linear congruential generator, so a failure names a reproducible case.
  let seed = 20261204n;
  const next = (n: bigint) => (seed = (seed * 6364136223846793005n + 1442695040888963407n) % (1n << 64n)) % n;
  const deps: ProviderServiceDeps = {
    db: db(), clock: w.clock, domain: w.domain, pinned: w.pinned, identity: w.pinned.providers.alpha, signerKey: w.keys.alpha,
  };
  let acceptedCount = 0;
  for (let i = 0; i < 400; i++) {
    const fee = (next(2n) === 0n ? MAX_UINT256 - next(1000n) + next(2000n) : next(1n << next(260n))).toString();
    const ttlChoices: unknown[] = [Number(next(1000n)), Number.MAX_SAFE_INTEGER - Number(next(3n)) + 1, 2 ** 53 + Number(next(4n)), -Number(next(5n)), 2 ** 64];
    const ttl = ttlChoices[Number(next(BigInt(ttlChoices.length)))];
    const raw = policy(fee, ttl);
    const previous = readQuotePolicy(db());
    let ok = true;
    try {
      setQuotePolicy(db(), raw, w.clock.nowSeconds());
    } catch {
      ok = false;
    }
    if (!ok) {
      assert.deepEqual(readQuotePolicy(db()), previous, `case ${i}: a refused policy changed the store: ${JSON.stringify(raw)}`);
      continue;
    }
    acceptedCount++;
    assert.ok(BigInt(fee) <= MAX_UINT256 && typeof ttl === 'number' && Number.isSafeInteger(ttl) && ttl > 0, `case ${i}: accepted ${JSON.stringify(raw)}`);
    const quoted = quoteDirect(deps);
    assert.equal(quoted.status, 200, `case ${i}: ${JSON.stringify(raw)} -> ${quoted.body}`);
  }
  assert.ok(acceptedCount > 50 && acceptedCount < 350, `accepted ${acceptedCount} of 400; the generator does not cover both sides`);
});

function quoteDirect(deps: ProviderServiceDeps) {
  return handleQuote(deps, { mandate: directMandate });
}

test('a save at time 0 and at 2^63 - 1 less the TTL is accepted', () => {
  for (const at of [0n, MAX_SECONDS - BigInt(Number.MAX_SAFE_INTEGER)]) {
    setQuotePolicy(db(), policy('3', Number.MAX_SAFE_INTEGER), at);
    assert.deepEqual(readQuotePolicy(db()), policy('3', Number.MAX_SAFE_INTEGER), `save at ${at}`);
  }
});

test('/quote with the clock at -1 or 2^63 answers 503 CLOCK_OUT_OF_RANGE and saves no quote; at 0, before the mandate was issued, 403 TIMESTAMP_ORDER and no quote; at the mandate time and at 2^63 - 1 less the TTL it signs a quote', () => {
  setQuotePolicy(db(), policy('7', Number.MAX_SAFE_INTEGER), w.clock.nowSeconds());
  const quotes = () => Number((db().prepare('SELECT COUNT(*) AS n FROM quotes').get() as { n: number }).n);
  const at = (t: bigint): ProviderServiceDeps => ({
    db: db(), clock: { nowSeconds: () => t }, domain: w.domain, pinned: w.pinned, identity: w.pinned.providers.alpha, signerKey: w.keys.alpha,
  });
  for (const t of [-10n, -1n, MAX_SECONDS + 1n]) {
    const before = quotes();
    const r = quoteDirect(at(t));
    assert.deepEqual({ status: r.status, body: JSON.parse(r.body) }, { status: 503, body: { code: 'CLOCK_OUT_OF_RANGE' } }, `clock ${t}`);
    assert.equal(quotes(), before, `clock ${t}: a quote was saved`);
  }
  const issuedAt = parseSigned('Mandate', directMandate).message.issuedAt;
  assert.ok(issuedAt > 0n, `mandate issued at ${issuedAt}`);
  const beforeZero = quotes();
  const early = quoteDirect(at(0n));
  assert.deepEqual({ status: early.status, body: JSON.parse(early.body) }, { status: 403, body: { code: 'TIMESTAMP_ORDER' } }, 'clock 0');
  assert.equal(quotes(), beforeZero, 'clock 0: a quote was saved');
  for (const t of [issuedAt, MAX_SECONDS - BigInt(Number.MAX_SAFE_INTEGER)]) {
    const r = quoteDirect(at(t));
    assert.equal(r.status, 200, `clock ${t}: ${r.body}`);
    const q = parseSigned('QuoteEnvelope', JSON.parse(r.body).quote).message;
    assert.deepEqual([q.quotedAt, q.quoteExpiry], [t, t + BigInt(Number.MAX_SAFE_INTEGER)], `clock ${t}`);
  }
});

test('an unexpected provider clock error propagates before saving a quote', () => {
  setQuotePolicy(db(), policy('3', 60), w.clock.nowSeconds());
  const fault = new Error('clock unavailable');
  let reads = 0;
  const count = () => db().prepare('SELECT COUNT(*) AS n FROM quotes').get()?.n;
  const before = count();
  const deps: ProviderServiceDeps = {
    db: db(), domain: w.domain, pinned: w.pinned, identity: w.pinned.providers.alpha, signerKey: w.keys.alpha,
    clock: { nowSeconds() { reads++; throw fault; } },
  };
  assert.throws(() => quoteDirect(deps), error => error === fault, 'unexpected clock error was replaced');
  assert.equal(reads, 1, 'provider clock read count differs');
  assert.equal(count(), before, 'clock fault stored a quote');
});
