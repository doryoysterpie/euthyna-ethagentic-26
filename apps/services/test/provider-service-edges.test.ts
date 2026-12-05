// The provider service on the inputs the flow tests do not isolate: quote policy validation,
// /quote with no policy, each malformed part of a /deliver body, a quote of this provider's for
// another order, a field name that does not match its index, a request whose field commitment
// differs, a store failure, and the exact refusal bodies of /verify.

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { deliveryId as deliveryIdOf, invoiceFields } from '@euthyna/shared';
import type { Hex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { allLeaves } from '../src/records/leaves.ts';
import { digestOf, parseSigned, signedToWire, signRecord } from '../src/records/wire.ts';
import { handleDeliver, handleQuote, handleVerify, parseQuotePolicy, setQuotePolicy, type ProviderServiceDeps } from '../src/provider/service.ts';
import { migrateProviderStore } from '../src/provider/store.ts';
import { openStore } from '../src/store.ts';
import { readOrder } from '../src/vault/orders.ts';
import { ALLOWED, startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
before(async () => {
  w = await startWorld();
});
after(() => w?.close());

const OTHER = `0x${'77'.repeat(32)}` as Hex;
const betaDeps = (db = w.providerDb.beta): ProviderServiceDeps => ({
  db, clock: w.clock, domain: w.domain, pinned: w.pinned, identity: w.pinned.providers.beta, signerKey: w.keys.beta,
});
const emptyStore = () => {
  const db = openStore(join(mkdtempSync(join(tmpdir(), 'provider-edges-')), 'p.sqlite'));
  migrateProviderStore(db);
  return db;
};
const res = (r: { status: number; body: string }) => ({ status: r.status, body: JSON.parse(r.body) as unknown });
const MALFORMED = { status: 400, body: { code: 'MALFORMED_REQUEST' } };

// ---------------------------------------------------------------------------------------------
// Quote policy

const refuses = (fn: () => unknown, message: string) => assert.throws(fn, (e: unknown) => e instanceof Error && e.message === message, message);
const POLICY = { fee: '4000000', requiredFields: ALLOWED, quoteTtlSeconds: 600 };

test('a quote policy fee that is a number, or has text before or after its digits, is refused with its message', () => {
  for (const fee of [7, 'a12', '12a', '']) refuses(() => parseQuotePolicy({ ...POLICY, fee }), 'policy.fee must be a decimal string');
});

test('required fields that are empty, not a list, or hold a non-field name are refused with their message', () => {
  for (const requiredFields of [[], 'vendor_id', ['vendor_id', 'nope'], ['nope']]) {
    refuses(() => parseQuotePolicy({ ...POLICY, requiredFields }), 'policy.requiredFields must be a non-empty list of invoice field names');
  }
});

test('a quote lifetime that is a string, fractional, zero or negative is refused with its message', () => {
  for (const quoteTtlSeconds of ['600', 1.5, 0, -1]) {
    refuses(() => parseQuotePolicy({ ...POLICY, quoteTtlSeconds }), 'policy.quoteTtlSeconds must be a positive safe integer');
  }
  assert.equal(parseQuotePolicy({ ...POLICY, quoteTtlSeconds: 1 }).quoteTtlSeconds, 1n);
});

test('setQuotePolicy validates before it stores: a bad policy is refused and the stored one is unchanged', () => {
  const db = emptyStore();
  setQuotePolicy(db, POLICY);
  refuses(() => setQuotePolicy(db, { ...POLICY, fee: 'x' }), 'policy.fee must be a decimal string');
  const stored = db.prepare('SELECT policy_json FROM quote_policy').get() as { policy_json: string };
  assert.equal(parseQuotePolicy(JSON.parse(stored.policy_json)).fee, 4000000n);
});

// ---------------------------------------------------------------------------------------------
// /quote

test('/quote with a malformed body is 400 MALFORMED_REQUEST; with no stored policy it is 503 NO_QUOTE_POLICY', async () => {
  assert.deepEqual(res(handleQuote(betaDeps(), {})), MALFORMED);
  const o = await w.freshOrder();
  assert.deepEqual(res(handleQuote(betaDeps(emptyStore()), { mandate: signedToWire('Mandate', o.mandate) })), { status: 503, body: { code: 'NO_QUOTE_POLICY' } });
});

// ---------------------------------------------------------------------------------------------
// /deliver

/** A beta-won order and the /deliver payload the release service would send for it. */
async function deliverCase(opts: { requestCommit?: Hex } = {}) {
  const o = await w.freshOrder();
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt, opts.requestCommit ? { requestedFieldsCommit: opts.requestCommit } : {});
  const order = readOrder(w.vaultDb, o.orderId)!;
  const fields = ALLOWED.map((name) => {
    const index = (invoiceFields as readonly string[]).indexOf(name);
    return { index, name: name as string, value: order.invoice[name] as unknown, fieldValueSalt: order.salts[name] as string };
  });
  const payload = {
    mandate: signedToWire('Mandate', o.mandate),
    acceptance: signedToWire('OrderAcceptance', acceptance),
    releaseRequest: signedToWire('ReleaseRequest', request),
    deliveryId: deliveryIdOf(o.orderId, digestOf(w.domain, 'ReleaseRequest', request.message)) as string,
    leaves: allLeaves(o.orderId, order.invoice, order.salts) as unknown[],
    fields: fields as unknown[],
  };
  return { o, acceptance, payload };
}

test('the baseline /deliver payload is accepted', async () => {
  const { payload } = await deliverCase();
  assert.equal(handleDeliver(betaDeps(), payload).status, 200);
});

test('each malformed part of a /deliver body is refused 400 MALFORMED_REQUEST', async () => {
  const { payload } = await deliverCase();
  const f0 = payload.fields[0] as Record<string, unknown>;
  const leaves = payload.leaves as string[];
  const variants: Record<string, unknown> = {
    'fields empty': { ...payload, fields: [] },
    'fields not a list': { ...payload, fields: 'x' },
    'a field index as a string': { ...payload, fields: [{ ...f0, index: String(f0.index) }, ...payload.fields.slice(1)] },
    'a field name that is not an invoice field': { ...payload, fields: [{ ...f0, name: 'nope' }, ...payload.fields.slice(1)] },
    'a short salt': { ...payload, fields: [{ ...f0, fieldValueSalt: '0x12' }, ...payload.fields.slice(1)] },
    'leaves not a list': { ...payload, leaves: 'x' },
    'eight leaves': { ...payload, leaves: leaves.slice(1) },
    'one leaf not hex': { ...payload, leaves: [`0x${'zz'.repeat(32)}`, ...leaves.slice(1)] },
  };
  for (const [name, body] of Object.entries(variants)) assert.deepEqual(res(handleDeliver(betaDeps(), body)), MALFORMED, name);
});

test('an acceptance selecting a quote this provider signed for another order is refused 403 NOT_OUR_QUOTE', async () => {
  const a = await deliverCase();
  const b = await deliverCase();
  // Order B's acceptance selects beta's quote from order A.
  const acceptance = w.accept(b.o.mandate, a.o.qb.quote, [b.o.qa.quote, a.o.qb.quote], { orderId: b.o.orderId, mandateHash: digestOf(w.domain, 'Mandate', b.o.mandate.message) });
  const request = w.requestFor(acceptance, ALLOWED, a.o.qb.opening.quoteFieldsSalt);
  const payload = {
    ...b.payload,
    acceptance: signedToWire('OrderAcceptance', acceptance),
    releaseRequest: signedToWire('ReleaseRequest', request),
    deliveryId: deliveryIdOf(b.o.orderId, digestOf(w.domain, 'ReleaseRequest', request.message)),
  };
  assert.deepEqual(res(handleDeliver(betaDeps(), payload)), { status: 403, body: { code: 'NOT_OUR_QUOTE' } });
});

test('a field index outside the invoice, or a name that is not its index\'s field, is refused 403 LEAF_MISMATCH', async () => {
  const { payload } = await deliverCase();
  const [f0, f1] = payload.fields as Array<Record<string, unknown>>;
  for (const fields of [[{ ...f0, index: 99 }, f1], [{ ...f0, name: f1!.name }, f1]]) {
    assert.deepEqual(res(handleDeliver(betaDeps(), { ...payload, fields })), { status: 403, body: { code: 'LEAF_MISMATCH' } });
  }
});

test('a signed request whose field commitment differs from the released names is refused 403 FIELD_SET_MISMATCH', async () => {
  const { payload } = await deliverCase({ requestCommit: OTHER });
  assert.deepEqual(res(handleDeliver(betaDeps(), payload)), { status: 403, body: { code: 'FIELD_SET_MISMATCH' } });
});

test('a store failure during /deliver is thrown, not answered as a refusal', async () => {
  const { payload } = await deliverCase();
  const db = emptyStore();
  db.close();
  assert.throws(() => handleDeliver(betaDeps(db), payload));
});

// ---------------------------------------------------------------------------------------------
// /verify

test('/verify with a malformed body is 400 MALFORMED_REQUEST; a receipt signed by another key is 401 BAD_SIGNATURE', async () => {
  assert.deepEqual(res(handleVerify(betaDeps(), {})), MALFORMED);
  const o = await w.freshOrder();
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  const ok = await w.call(`${w.urls.vault}/release`, 'POST', w.releaseBody({ mandate: o.mandate, quotes: [o.qa.quote, o.qb.quote], acceptance, request, names: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt }));
  assert.equal(ok.status, 200, ok.text);
  const receipt = parseSigned('ReleaseReceipt', (JSON.parse(ok.text) as { receipt: unknown }).receipt);
  const forged = signedToWire('ReleaseReceipt', signRecord(w.domain, 'ReleaseReceipt', receipt.message, generatePrivateKey()));
  assert.deepEqual(res(handleVerify(betaDeps(), { receipt: forged })), { status: 401, body: { code: 'BAD_SIGNATURE' } });
});

test('a quote policy must be a JSON object and never echoes a rejected input', () => {
  for (const value of [null, false, 'rejected-policy-marker', [], [POLICY]]) {
    refuses(() => parseQuotePolicy(value), 'policy must be an object');
  }
});

test('quote policy parsing preserves the first occurrence of each field and the exact fee', () => {
  const fee = (1n << 200n) + 1n;
  const names = ['payee_account_ref', 'vendor_id', 'payee_account_ref', 'vendor_id'];
  const policy = parseQuotePolicy({ ...POLICY, fee: fee.toString(), requiredFields: names, quoteTtlSeconds: 1 }, 0n);
  assert.ok(policy.fee === fee, 'quote policy fee lost precision');
  assert.deepEqual(policy.requiredFields, ['payee_account_ref', 'vendor_id'], 'field order or duplicates changed');
  assert.equal(policy.quoteTtlSeconds, 1n);
  assert.equal(names.length, 4, 'parsing changed the supplied fields');
});

test('quote policy range refusals keep the stored policy and return only the fault', t => {
  const db = emptyStore();
  t.after(() => db.close());
  setQuotePolicy(db, POLICY, 0n);
  const prior = db.prepare('SELECT policy_json FROM quote_policy').get()?.policy_json;
  assert.ok(typeof prior === 'string', 'initial policy missing');
  refuses(() => setQuotePolicy(db, { ...POLICY, fee: (1n << 256n).toString() }, 0n), 'policy.fee must fit uint256');
  for (const now of [-1n, 1n << 63n]) {
    refuses(() => setQuotePolicy(db, { ...POLICY, fee: '17' }, now), 'policy clock must be within the supported range');
  }
  assert.ok(db.prepare('SELECT policy_json FROM quote_policy').get()?.policy_json === prior, 'range refusal stored a policy');
});
