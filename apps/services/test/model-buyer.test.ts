// The model step in front of the rule-based buyer, with the stubs, on a local Anvil chain: the
// proposal schema; quotes changed at runtime still give beta, NO_ELIGIBLE_PROVIDER or alpha; a
// proposal for a quote the rule rejects is never signed; a timeout and malformed output each fall
// back to the rule within the limit and print the fallback badge once for the order.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { invoiceFields } from '@euthyna/shared';
import type { Hex } from 'viem';
import { runOrder, type BuyerDeps, type BuyerOutcome } from '../src/buyer/flow.ts';
import { migrateBuyerStore } from '../src/buyer/release-store.ts';
import {
  decideWithModel, deterministicProposer, faultyProposer, MODEL_TIMEOUT_MS, parseProposal, type QuoteProposer,
} from '../src/buyer/model.ts';
import { localDevAccount } from '../src/chain/contracts.ts';
import { readBack, settle } from '../src/chain/settle.ts';
import { setQuotePolicy } from '../src/provider/service.ts';
import { openStore } from '../src/store.ts';
import { digestOf, parseSigned } from '../src/records/wire.ts';
import { startAnvil, vaultAbi, type Chain } from './anvil.ts';
import { ALLOWED, startWorld } from './world.ts';

const buyerStore = openStore(':memory:');
migrateBuyerStore(buyerStore);

type World = Awaited<ReturnType<typeof startWorld>>;
let w: World;
let chain: Chain;
before(async () => {
  chain = await startAnvil();
  w = await startWorld({ deployVault: chain.deployVault });
});
after(() => {
  w?.close();
  chain?.stop();
});

const B32 = `0x${'ab'.repeat(32)}`;
const policy = (fee: string, requiredFields: readonly string[]) => ({ fee, requiredFields, quoteTtlSeconds: 600 });
const ORDER1 = () => { setQuotePolicy(w.providerDb.alpha, policy('2000000', [...invoiceFields])); setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED)); };
const ORDER3 = () => { setQuotePolicy(w.providerDb.alpha, policy('2000000', [...invoiceFields])); setQuotePolicy(w.providerDb.beta, policy('6500000', ALLOWED)); };
const ORDER4 = () => { setQuotePolicy(w.providerDb.alpha, policy('3000000', ALLOWED)); setQuotePolicy(w.providerDb.beta, policy('4000000', ALLOWED)); };

async function order(proposer: QuoteProposer, modelTimeoutMs?: number) {
  const log: string[] = [];
  const deps: BuyerDeps = {
    domain: w.domain, clock: w.clock, pinned: w.pinned, buyerKey: w.keys.buyer, vaultUrl: w.urls.vault,
    providerUrls: { alpha: w.urls.alpha, beta: w.urls.beta }, store: buyerStore, proposer, log: (line) => log.push(line),
    ...(modelTimeoutMs === undefined ? {} : { modelTimeoutMs }),
  };
  const { orderId } = w.newOrder();
  const started = performance.now();
  const out = await runOrder(deps, orderId as Hex);
  return { out, log, ms: performance.now() - started };
}

const settled = (out: BuyerOutcome) => {
  assert.equal(out.outcome, 'SETTLEABLE');
  return out as Extract<BuyerOutcome, { outcome: 'SETTLEABLE' }>;
};
const quoteHashOf = (out: Extract<BuyerOutcome, { outcome: 'SETTLEABLE' }>, p: 'alpha' | 'beta') =>
  digestOf(w.domain, 'QuoteEnvelope', parseSigned('QuoteEnvelope', out.bundle.records[p]).message);

test('the proposal schema: exactly a 32-byte quote hash and a non-empty rationale of at most 280 characters', () => {
  assert.deepEqual(parseProposal({ selectedQuoteHash: B32.toUpperCase().replace('0X', '0x'), rationale: 'r' }), { selectedQuoteHash: B32, rationale: 'r' });
  for (const raw of [
    null, 'text', [B32], {},
    { selectedQuoteHash: B32 },
    { rationale: 'r' },
    { selectedQuoteHash: B32, rationale: 'r', extra: 1 },
    { selectedQuoteHash: B32.slice(0, 64), rationale: 'r' },
    { selectedQuoteHash: B32, rationale: '' },
    { selectedQuoteHash: B32, rationale: '   ' },
    { selectedQuoteHash: B32, rationale: 'x'.repeat(281) },
    { selectedQuoteHash: B32, rationale: 7 },
  ]) assert.throws(() => parseProposal(raw), 'invalid proposal accepted');
  assert.equal(parseProposal({ selectedQuoteHash: B32, rationale: 'x'.repeat(280) }).rationale.length, 280);
});

test('quotes changed at runtime with the lowest-fee stub still give beta, NO_ELIGIBLE_PROVIDER, then alpha; the model rationale is carried only when its proposal is used, and the order settles', async () => {
  const proposer = deterministicProposer('lowest-fee');

  ORDER1();
  const o1 = settled((await order(proposer)).out);
  assert.equal(o1.winner, 'beta');
  assert.equal(o1.decision.source, 'rule');
  assert.equal(o1.decision.model, 'rejected');
  assert.match(o1.bundle.decisionRationale, /selected beta, lowest compliant fee 4000000/);

  ORDER3();
  const o3 = (await order(proposer)).out;
  assert.equal(o3.outcome, 'NO_ELIGIBLE_PROVIDER');
  assert.equal(o3.decision.model, 'rejected');

  ORDER4();
  const o4 = settled((await order(proposer)).out);
  assert.equal(o4.winner, 'alpha');
  assert.equal(o4.decision.source, 'model');
  assert.equal(o4.decision.model, 'used');
  assert.equal(o4.bundle.decisionRationale, 'model: stub: lowest fee, alpha at 3000000');
  assert.equal(o4.bundle.records.acceptance.message.selectedQuoteHash, quoteHashOf(o4, 'alpha'));

  // The rationale is unsigned: settlement and its anchor read only the signed records.
  await chain.alignBlockTime(w.clock);
  const s = await settle({ rpcUrl: chain.rpcUrl, manifest: chain.manifest!, vaultAbi, account: localDevAccount(31337), bundle: o4.bundle });
  const facts = await readBack({ rpcUrl: chain.rpcUrl, manifest: chain.manifest!, vaultAbi, bundle: { ...o4.bundle, decisionRationale: 'changed' }, txHash: s.txHash });
  assert.equal(facts.anchoredEvidence, facts.recomputedEvidence);
});

test('a proposal for a quote the rule rejects is never signed: the acceptance selects the rule\'s quote and nothing reaches alpha', async () => {
  ORDER1();
  const before = w.counts();
  const { out, log } = await order(deterministicProposer('alpha'));
  const o = settled(out);
  assert.equal(o.winner, 'beta');
  assert.equal(o.decision.model, 'rejected');
  assert.match(o.decision.detail ?? '', /the rule rejects the proposed quote/);
  assert.equal(o.bundle.records.acceptance.message.selectedQuoteHash, quoteHashOf(o, 'beta'));
  assert.notEqual(o.bundle.records.acceptance.message.selectedQuoteHash, quoteHashOf(o, 'alpha'));
  const after = w.counts();
  assert.equal(after.alphaDeliveries, before.alphaDeliveries);
  assert.equal(after.betaDeliveries - before.betaDeliveries, 1);
  assert.equal(after.reservations - before.reservations, 1);
  assert.match(log.join('\n'), /^DETERMINISTIC EVALUATOR FALLBACK: rejected proposal\./);
});

test('a proposal naming no presented quote is rejected and the rule decides', async () => {
  ORDER4();
  const odd: QuoteProposer = { propose: async () => ({ selectedQuoteHash: B32, rationale: 'not a presented quote' }) };
  const o = settled((await order(odd)).out);
  assert.equal(o.winner, 'alpha');
  assert.equal(o.decision.source, 'rule');
  assert.equal(o.decision.detail, 'the proposal names no presented quote');
});

test(`a proposer that does not answer falls back to the rule at the ${MODEL_TIMEOUT_MS} ms limit and prints the badge once`, { timeout: 30000 }, async (t) => {
  ORDER4();
  const input = { orderId: B32 as Hex, maxFee: 5000000n, allowedFields: ALLOWED, quotes: [{ provider: 'alpha', quoteHash: B32 as Hex, fee: 3000000n, requiredFields: ALLOWED }] };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let decided = false;
  const pending = decideWithModel(faultyProposer({ kind: 'timeout' }), input).then(d => { decided = true; return d; });
  t.mock.timers.tick(MODEL_TIMEOUT_MS - 1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(decided, false, 'fell back before the deadline');
  t.mock.timers.tick(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(decided, true, 'deadline did not trigger fallback');
  assert.equal((await pending).model, 'timeout');
  t.mock.timers.reset();

  const { out, log } = await order(faultyProposer({ kind: 'timeout' }));
  const o = settled(out);
  assert.equal(o.winner, 'alpha');
  assert.equal(o.decision.model, 'timeout');
  assert.equal(log.length, 1);
  assert.match(log[0]!, /^DETERMINISTIC EVALUATOR FALLBACK: timeout\./);
  assert.match(o.bundle.decisionRationale, /selected alpha, lowest compliant fee 3000000/);
});

test('malformed output, or a proposer that throws, falls back to the rule at once and prints the badge once per order', async () => {
  ORDER1();
  const bad: unknown[] = [undefined, 'beta', { selectedQuoteHash: 'beta', rationale: 'r' }, { selectedQuoteHash: B32, rationale: 'r', fee: '1' }];
  const cases: [QuoteProposer, string, string][] = [
    ...bad.map((output): [QuoteProposer, string, string] => [faultyProposer({ kind: 'malformed', output }), 'malformed', 'malformed answer']),
    [{ async propose() { throw new Error('private-marker'); } }, 'proposer-error', 'proposer error'],
    [{ async propose() { throw Object.assign(new Error('private-marker'), { code: 'ECONNREFUSED' }); } }, 'unreachable', 'unreachable'],
  ];
  for (const [p, outcome, cause] of cases) {
    const { out, log } = await order(p);
    const o = settled(out);
    assert.equal(o.winner, 'beta');
    assert.equal(o.decision.model, outcome, 'recorded fallback cause');
    assert.ok(o.bundle.decisionRationale.includes('fallback: ' + cause), 'bundle fallback cause');
    assert.equal(log.length, 1);
    assert.equal(log[0], `DETERMINISTIC EVALUATOR FALLBACK: ${cause}. Isolation, reservation, delivery and signatures are live.`);
  }
});

test('the bundle records the stub selecting beta and the rule selecting alpha after a failed stub, and both payments settle', async () => {
  ORDER4();
  for (const [proposer, source, winner, fee] of [
    [deterministicProposer('beta'), 'model', 'beta', 4_000_000n],
    [faultyProposer({ kind: 'malformed', output: null }), 'rule', 'alpha', 3_000_000n],
  ] as const) {
    const out = settled((await order(proposer)).out);
    assert.deepEqual(Object.keys(out.bundle).sort(), ['decisionRationale', 'domain', 'openings', 'records'], 'verifier bundle keys');
    assert.ok(out.bundle.decisionRationale.startsWith(source + ': '), 'bundle chooser');
    assert.equal(out.decision.source, source);
    assert.equal(out.winner, winner);
    const payout = w.pinned.providers[winner].payout;
    const before = await chain.balanceOf(payout);
    await chain.alignBlockTime(w.clock);
    const tx = await settle({ rpcUrl: chain.rpcUrl, manifest: chain.manifest!, vaultAbi, account: localDevAccount(31337), bundle: out.bundle });
    const facts = await readBack({ rpcUrl: chain.rpcUrl, manifest: chain.manifest!, vaultAbi, bundle: out.bundle, txHash: tx.txHash });
    assert.equal(facts.anchoredEvidence, facts.recomputedEvidence);
    assert.equal(await chain.balanceOf(payout) - before, fee);
  }
});

test('the model cannot select a fee above the cap', async () => {
  ORDER4();
  setQuotePolicy(w.providerDb.beta, policy('6000000', ALLOWED));
  const o = settled((await order(deterministicProposer('beta'))).out);
  assert.equal(o.decision.model, 'rejected', 'over-cap proposal');
  assert.equal(o.winner, 'alpha');
});

test('a quote expiring while the proposer runs falls back to the open quote', async () => {
  ORDER4();
  setQuotePolicy(w.providerDb.beta, { ...policy('4000000', ALLOWED), quoteTtlSeconds: 1 });
  const p: QuoteProposer = { async propose(input, signal) {
    w.clock.advance(2n);
    return deterministicProposer('beta').propose(input, signal);
  } };
  const o = settled((await order(p)).out);
  assert.equal(o.winner, 'alpha');
  assert.equal(o.decision.model, 'rejected');
});

test('an exception and malformed property names produce fixed messages', async () => {
  const marker = 'private-input-marker';
  const p: QuoteProposer = { async propose() { throw new Error(marker); } };
  ORDER4();
  const o = settled((await order(p)).out);
  assert.equal(o.decision.detail, 'proposer failed');
  assert.throws(() => parseProposal({ [marker]: 1 }), {message: 'unexpected proposal fields'});
});

test('a result returned after the deadline falls back even before the timer callback runs', async () => {
  ORDER4();
  const p: QuoteProposer = { async propose(input, signal) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
    return deterministicProposer('beta').propose(input, signal);
  } };
  const o = settled((await order(p, 5)).out);
  assert.equal(o.decision.model, 'timeout', 'late result');
  assert.equal(o.winner, 'alpha');
});

test('a proposed rationale containing a bare or prefixed digest falls back without echoing it', async () => {
  ORDER4();
  for (const prefixed of [false, true]) {
    const o = settled((await order({ async propose(input) {
      const q = input.quotes.find(q => q.provider === 'beta')!;
      return { selectedQuoteHash: q.quoteHash, rationale: prefixed ? q.quoteHash : q.quoteHash.slice(2) };
    } })).out);
    assert.equal(o.decision.source, 'rule', 'unsafe rationale was accepted');
    assert.ok(!/[0-9a-f]{64}/i.test(o.bundle.decisionRationale), 'unsafe rationale recorded');
  }
});

test('a valid proposal arriving exactly at the deadline selects the timeout fallback', async t => {
  const input = { orderId: B32 as Hex, maxFee: 5000000n, allowedFields: ALLOWED,
    quotes: [{ provider: 'alpha', quoteHash: B32 as Hex, fee: 3000000n, requiredFields: ALLOWED }] };
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  const proposer: QuoteProposer = { async propose() {
    now += MODEL_TIMEOUT_MS;
    return { selectedQuoteHash: B32, rationale: 'selected quote' };
  } };
  const decision = await decideWithModel(proposer, input);
  assert.equal(decision.model, 'timeout', 'answer at deadline accepted');
  assert.equal(decision.source, 'rule');
});
