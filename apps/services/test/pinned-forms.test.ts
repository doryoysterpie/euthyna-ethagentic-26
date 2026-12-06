// Every comparison of a signed address with a pinned one reads both with the one strict reader and
// compares the checksummed forms. Each entry point is called with one pinned address rewritten: in a
// single case it is the same address, so the order goes through; with a bad mixed-case checksum it is
// refused by the binding it belongs to, whatever its letters.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { deliveryId as deliveryIdOf, invoiceFields } from '@euthyna/shared';
import { getAddress, type Address, type Hex } from 'viem';
import { eligible } from '../src/buyer/checks.ts';
import { runOrder } from '../src/buyer/flow.ts';
import { migrateBuyerStore } from '../src/buyer/release-store.ts';
import type { Pinned } from '../src/config.ts';
import { handleDeliver, handleQuote, setQuotePolicy, type ProviderServiceDeps } from '../src/provider/service.ts';
import { allLeaves } from '../src/records/leaves.ts';
import { digestOf, signedToWire } from '../src/records/wire.ts';
import { openStore } from '../src/store.ts';
import { readOrder } from '../src/vault/orders.ts';
import { checkRelease } from '../src/vault/release-checks.ts';
import { recordedRelease } from './recorded-release.ts';
import { ALLOWED, startWorld } from './world.ts';

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
before(async () => {
  w = await startWorld();
});
after(() => w?.close());

const upper = (a: string) => `0x${a.slice(2).toUpperCase()}` as Address;
const lower = (a: string) => a.toLowerCase() as Address;
/** The checksummed form with the case of its first letter flipped: a mixed case that is not its checksum. */
function flip(a: string): Address {
  const c = getAddress(a);
  const i = [...c].findIndex((ch, k) => k > 1 && /[a-f]/i.test(ch));
  return (c.slice(0, i) + (c[i] === c[i]!.toLowerCase() ? c[i]!.toUpperCase() : c[i]!.toLowerCase()) + c.slice(i + 1)) as Address;
}

type Slot = readonly [string, (p: Pinned, form: (a: string) => Address) => Pinned];
const BUYER: Slot = ['buyerAgent', (p, form) => ({ ...p, buyerAgent: form(p.buyerAgent) })];
const provider = (name: 'alpha' | 'beta', field: 'signer' | 'payout'): Slot => [
  `${name}.${field}`,
  (p, form) => ({ ...p, providers: { ...p.providers, [name]: { ...p.providers[name], [field]: form(p.providers[name][field]) } } }),
];

test('the release service checks the mandate buyer and the quote signers against the pins in checksummed form', (t) => {
  for (const [slot, edit] of [BUYER, provider('alpha', 'signer'), provider('beta', 'signer')]) {
    const { ctx, body } = recordedRelease('order1.json');
    t.after(() => ctx.db.close());
    for (const form of [upper, lower]) {
      const r = checkRelease({ ...ctx, pinned: edit(ctx.pinned, form) }, body);
      assert.ok(r.ok, `${slot} in one case was refused: ${r.ok ? '' : r.code}`);
    }
    const r = checkRelease({ ...ctx, pinned: edit(ctx.pinned, flip) }, body);
    assert.ok(!r.ok && r.status === 403 && r.code === 'BINDING_MISMATCH', `${slot} with a bad checksum: ${r.ok ? 'accepted' : `${r.status} ${r.code}`}`);
  }
});

const deps = (pinned: Pinned): ProviderServiceDeps => ({
  db: w.providerDb.beta, clock: w.clock, domain: w.domain, pinned, identity: pinned.providers.beta, signerKey: w.keys.beta,
});
const answer = (r: { status: number; body: string }) => `${r.status} ${(JSON.parse(r.body) as { code?: string }).code ?? 'accepted'}`;

test('the provider checks the mandate buyer against the pin in checksummed form, for a quote and for a delivery', async () => {
  const [, edit] = BUYER;
  const quote = async () => ({ mandate: signedToWire('Mandate', (await w.freshOrder()).mandate) });
  for (const form of [upper, lower]) assert.equal(answer(handleQuote(deps(edit(w.pinned, form)), await quote())), '200 accepted');
  assert.equal(answer(handleQuote(deps(edit(w.pinned, flip)), await quote())), '403 BINDING_MISMATCH');
  for (const form of [upper, lower]) assert.equal(answer(handleDeliver(deps(edit(w.pinned, form)), await delivery())), '200 accepted');
  assert.equal(answer(handleDeliver(deps(edit(w.pinned, flip)), await delivery())), '403 BINDING_MISMATCH');
});

/** A beta-won order's /deliver body, as the release service sends it. */
async function delivery() {
  const o = await w.freshOrder();
  const acceptance = w.accept(o.mandate, o.qb.quote, [o.qa.quote, o.qb.quote]);
  const request = w.requestFor(acceptance, ALLOWED, o.qb.opening.quoteFieldsSalt);
  const order = readOrder(w.vaultDb, o.orderId)!;
  return {
    mandate: signedToWire('Mandate', o.mandate),
    acceptance: signedToWire('OrderAcceptance', acceptance),
    releaseRequest: signedToWire('ReleaseRequest', request),
    deliveryId: deliveryIdOf(o.orderId, digestOf(w.domain, 'ReleaseRequest', request.message)) as string,
    leaves: allLeaves(o.orderId, order.invoice, order.salts),
    fields: ALLOWED.map((name) => ({ index: (invoiceFields as readonly string[]).indexOf(name), name, value: order.invoice[name], fieldValueSalt: order.salts[name] })),
  };
}

test('the provider checks the payout it is paid at against its identity in checksummed form', async () => {
  const [, edit] = provider('beta', 'payout');
  for (const form of [upper, lower]) assert.equal(answer(handleDeliver(deps(edit(w.pinned, form)), await delivery())), '200 accepted');
  assert.equal(answer(handleDeliver(deps(edit(w.pinned, flip)), await delivery())), '403 RECIPIENT_MISMATCH');
});

test('the buyer checks every pinned address in checksummed form: an order with any one pin in a single case settles', async () => {
  const policy = { fee: '4000000', requiredFields: ALLOWED, quoteTtlSeconds: 600 };
  setQuotePolicy(w.providerDb.alpha, { ...policy, fee: '2000000', requiredFields: [...invoiceFields] });
  setQuotePolicy(w.providerDb.beta, policy);
  for (const [slot, edit] of [BUYER, provider('beta', 'signer'), provider('beta', 'payout'), provider('alpha', 'signer'), provider('alpha', 'payout')]) {
    for (const form of [upper, lower]) {
      const store = openStore(':memory:');
      migrateBuyerStore(store);
      const { orderId } = w.newOrder();
      const out = await runOrder({ domain: w.domain, clock: w.clock, pinned: edit(w.pinned, form), buyerKey: w.keys.buyer, vaultUrl: w.urls.vault, providerUrls: { alpha: w.urls.alpha, beta: w.urls.beta }, store }, orderId as Hex);
      assert.equal(out.outcome === 'SETTLEABLE' && out.winner, 'beta', `${slot} as ${form === upper ? 'upper' : 'lower'} case`);
      assert.ok(!JSON.stringify(out).includes('payout address is not the pinned one'), `${slot}: a quote was set aside for its payout`);
    }
  }
});

// runOrder compares the payout again when eligible refuses a quote, so a whole order does not show
// what eligible itself decides; scripts/smoke-release.ts relies on eligible alone.
test('eligible compares the quote payout with the pinned one in checksummed form', async () => {
  const o = await w.freshOrder();
  const m = { wire: undefined, mandate: o.mandate, allowedFields: ALLOWED, digest: digestOf(w.domain, 'Mandate', o.mandate.message) };
  const q = { name: 'beta' as const, quote: o.qb.quote, requiredFields: ALLOWED, quoteFieldsSalt: o.qb.opening.quoteFieldsSalt };
  const [, edit] = provider('beta', 'payout');
  const decide = (pinned: Pinned) => eligible(pinned, m, q, o.qb.quote.message.quotedAt);
  assert.equal(decide(w.pinned), true, 'the pinned payout as it is');
  for (const form of [upper, lower]) assert.equal(decide(edit(w.pinned, form)), true, `the pinned payout in ${form === upper ? 'upper' : 'lower'} case`);
  assert.equal(decide(edit(w.pinned, flip)), false, 'the pinned payout with a bad checksum');
  assert.equal(decide(edit(w.pinned, () => w.pinned.buyerAgent)), false, 'another address');
});
